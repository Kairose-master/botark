/**
 * Seen ids, outbox, transcripts, and accept flags.
 * Every file is under the PeerSync directory and is written with mode 0600.
 * This is not `botark-collaboration-rooms` and not `mobile-sync-devices.json`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { quarantineCorruptFile } from './quarantine'
import { ROSTER_OUTBOX_PER_PEER } from './limits'
import type { PeerTranscriptEntry } from '@shared/peerSync'

export interface OutboxItem {
  id: string
  peerId: string
  body: string
  createdAt: number
  /** Absent on a human DM. Roster frames use their own outbox quota. */
  channel?: 'room' | 'room-roster'
}

interface SessionNote {
  sas?: string
  remoteAccepted: boolean
  caps?: string[]
}

const SEEN_PER_PEER = 4096
const TRANSCRIPT_MAX = 2000
const VIEW_MAX = 200
const TRANSCRIPT_FLUSH_MS = 50

export type DmDurability = 'absent' | 'pending' | 'durable'

export interface PeerFilesOptions {
  /** Called after a flush has written the transcript and `seen.json`. */
  onDurable?: () => void
  /** Debounce for the shared transcript and seen-id write. */
  flushDelayMs?: number
}

export class PeerFiles {
  private readonly seenPath: string
  private readonly outboxPath: string
  private readonly sessionPath: string
  private readonly transcriptDir: string
  private readonly onDurable?: () => void
  private readonly flushDelayMs: number
  /** Inbound ids remembered after they age out of the transcript. Outbound ids are not stored here. */
  private seenByPeer = new Map<string, string[]>()
  /** Legacy v1 file: ids that were not stored per peer. */
  private legacySeen: string[] = []
  private outbox: OutboxItem[] = []
  private readonly inflight = new Set<string>()
  /** Sent once without an ack. Skipped until everything sendable behind it has had a turn. */
  private readonly deferred = new Set<string>()
  private sessions: Record<string, SessionNote> = {}
  private readonly transcripts = new Map<string, PeerTranscriptEntry[]>()
  private readonly dirtyTranscripts = new Set<string>()
  /** Inbound ids accepted in memory and not yet written with their transcript row. */
  private readonly pendingIds = new Set<string>()
  private seenDirty = false
  private transcriptTimer: ReturnType<typeof setTimeout> | null = null

  constructor(directory: string, options?: PeerFilesOptions) {
    this.onDurable = options?.onDurable
    this.flushDelayMs = options?.flushDelayMs ?? TRANSCRIPT_FLUSH_MS
    this.seenPath = join(directory, 'seen.json')
    this.outboxPath = join(directory, 'outbox.json')
    this.sessionPath = join(directory, 'sessions.json')
    this.transcriptDir = join(directory, 'transcripts')
    this.loadSeen()
    this.outbox = readOutbox(this.outboxPath)
    this.sessions = readSessions(this.sessionPath)
    this.loadTranscripts()
  }

  hasSeen(peerId: string, id: string): boolean {
    if (this.legacySeen.includes(id)) return true
    if ((this.seenByPeer.get(peerId) ?? []).includes(id)) return true
    return (this.transcripts.get(peerId) ?? []).some((message) => message.id === id)
  }

  /**
   * Insert a transcript row. Returns true only when the id was new.
   * Inbound ids join the replay FIFO in memory. The transcript file and `seen.json`
   * are written together by the next `flush`, transcript first, so a crash cannot
   * leave an id marked seen without its message.
   */
  appendTranscript(peerId: string, entry: PeerTranscriptEntry): boolean {
    const safe = safePeerId(peerId)
    const messages = this.transcripts.get(safe) ?? []
    if (messages.some((message) => message.id === entry.id)) return false
    if (entry.direction === 'in' && this.inboundSeen(safe, entry.id)) return false
    if (entry.direction === 'in') {
      this.rememberInbound(safe, entry.id)
      this.pendingIds.add(this.pendingKey(safe, entry.id))
    }
    messages.push(entry)
    if (messages.length > TRANSCRIPT_MAX) messages.splice(0, messages.length - TRANSCRIPT_MAX)
    this.transcripts.set(safe, messages)
    this.dirtyTranscripts.add(safe)
    this.scheduleTranscriptFlush()
    return true
  }

  /**
   * `pending` until the shared flush writes the transcript and `seen.json`.
   * A caller can ack a `durable` copy immediately. A `pending` copy is acked once.
   */
  durability(peerId: string, id: string): DmDurability {
    const safe = safePeerId(peerId)
    if (this.pendingIds.has(this.pendingKey(safe, id))) return 'pending'
    if ((this.transcripts.get(safe) ?? []).some((message) => message.id === id)) return 'durable'
    if (this.inboundSeen(safe, id)) return 'durable'
    return 'absent'
  }

  /** Visible tail. Served from memory; `publish()` does not reread the file. */
  transcript(peerId: string): PeerTranscriptEntry[] {
    const safe = safePeerId(peerId)
    return (this.transcripts.get(safe) ?? []).slice(-VIEW_MAX)
  }

  /**
   * Write dirty transcripts, then `seen.json`, and only then report durability.
   * `stop()` calls this so a clean exit loses nothing.
   */
  flush(): void {
    if (this.transcriptTimer) {
      clearTimeout(this.transcriptTimer)
      this.transcriptTimer = null
    }
    const writeSeen = this.seenDirty
    const peers = [...this.dirtyTranscripts]
    if (peers.length === 0 && !writeSeen) {
      this.onDurable?.()
      return
    }
    for (const peerId of peers) this.writeTranscript(peerId)
    this.dirtyTranscripts.clear()
    if (writeSeen) {
      this.persistSeen()
      this.seenDirty = false
    }
    this.pendingIds.clear()
    this.onDurable?.()
  }

  /** Drop the deferred write. Models a crash before `flush()`. */
  discardUnflushed(): void {
    if (this.transcriptTimer) {
      clearTimeout(this.transcriptTimer)
      this.transcriptTimer = null
    }
  }

  enqueue(item: OutboxItem, perPeer = 32): void {
    if (this.outbox.some((entry) => entry.peerId === item.peerId && entry.id === item.id)) return
    const roster = item.channel === 'room-roster'
    const cap = roster ? ROSTER_OUTBOX_PER_PEER : perPeer
    const count = this.outbox.filter((entry) => entry.peerId === item.peerId && (entry.channel === 'room-roster') === roster).length
    if (count >= cap) throw new PeerSyncError('outbox-full', 'PeerSync outbox is full')
    this.outbox.push(item)
    this.persistOutbox()
  }

  /**
   * The next frame to send. A frame that timed out is skipped so it cannot hold
   * up unrelated traffic, but it still blocks later frames that depend on it:
   * DMs stay in order, and so do rosters and human messages of one room.
   */
  nextOutbox(peerId: string): OutboxItem | null {
    const queued = this.outbox.filter((item) => item.peerId === peerId)
    const next = this.pickOutbox(queued)
    if (next) return next
    // Everything left has already timed out once. Start over from the oldest.
    if (queued.some((item) => this.inflight.has(this.inflightKey(peerId, item.id)))) return null
    this.clearDeferred(peerId)
    return this.pickOutbox(queued)
  }

  private pickOutbox(queued: readonly OutboxItem[]): OutboxItem | null {
    const blocked = new Set<string>()
    for (const item of queued) {
      const key = this.inflightKey(item.peerId, item.id)
      if (this.inflight.has(key)) continue
      if (this.deferred.has(key)) {
        const lane = laneOf(item)
        if (lane.ordered) blocked.add(lane.name)
        continue
      }
      if (blocked.size > 0 && blocked.has(laneOf(item).name)) continue
      return item
    }
    return null
  }

  /** A sent frame got no ack in time. It stays queued and lets other lanes go first. */
  deferInflight(peerId: string, id: string): void {
    const key = this.inflightKey(peerId, id)
    this.inflight.delete(key)
    this.deferred.add(key)
  }

  private clearDeferred(peerId: string): void {
    const prefix = `${peerId}\0`
    for (const key of this.deferred) {
      if (key.startsWith(prefix)) this.deferred.delete(key)
    }
  }

  markInflight(peerId: string, id: string): void {
    this.inflight.add(this.inflightKey(peerId, id))
  }

  clearInflight(peerId?: string): void {
    if (!peerId) {
      this.inflight.clear()
      this.deferred.clear()
      return
    }
    this.clearDeferred(peerId)
    const prefix = `${peerId}\0`
    for (const key of this.inflight) {
      if (key.startsWith(prefix)) this.inflight.delete(key)
    }
  }

  /** Remove one queued frame only when both the peer and the id match. */
  acknowledge(peerId: string, id: string): OutboxItem | null {
    this.inflight.delete(this.inflightKey(peerId, id))
    this.deferred.delete(this.inflightKey(peerId, id))
    const found = this.outbox.find((item) => item.peerId === peerId && item.id === id) ?? null
    if (!found) return null
    this.outbox = this.outbox.filter((item) => item !== found)
    this.persistOutbox()
    return found
  }

  /** Roster epochs for one room still queued for a peer. */
  queuedRosterEpochs(peerId: string, roomId: string): Set<number> {
    const epochs = new Set<number>()
    for (const item of this.outbox) {
      if (item.peerId !== peerId || item.channel !== 'room-roster') continue
      const ref = roomRef(item.body)
      if (ref && ref.roomId === roomId) epochs.add(ref.epoch)
    }
    return epochs
  }

  /**
   * Queue a roster frame ahead of the first queued frame for the same room
   * that needs it: a roster at a later epoch, or a room message at this epoch
   * or later. Everything else keeps its place.
   */
  enqueueRosterInOrder(item: OutboxItem): void {
    if (item.channel !== 'room-roster') throw new PeerSyncError('store-corrupt', 'Only roster frames can be slotted')
    const ref = roomRef(item.body)
    if (!ref) throw new PeerSyncError('store-corrupt', 'Roster frame has no room reference')
    if (this.outbox.some((entry) => entry.peerId === item.peerId && entry.id === item.id)) return
    const count = this.outbox.filter((entry) => entry.peerId === item.peerId && entry.channel === 'room-roster').length
    if (count >= ROSTER_OUTBOX_PER_PEER) throw new PeerSyncError('outbox-full', 'PeerSync outbox is full')
    const index = this.outbox.findIndex((entry) => {
      if (entry.peerId !== item.peerId || (entry.channel !== 'room' && entry.channel !== 'room-roster')) return false
      const other = roomRef(entry.body)
      if (!other || other.roomId !== ref.roomId) return false
      return entry.channel === 'room-roster' ? other.epoch > ref.epoch : other.epoch >= ref.epoch
    })
    if (index < 0) this.outbox.push(item)
    else this.outbox.splice(index, 0, item)
    this.persistOutbox()
  }

  /** Drop every queued DM for a revoked or declined peer. */
  dropPeer(peerId: string): void {
    this.clearInflight(peerId)
    const next = this.outbox.filter((item) => item.peerId !== peerId)
    if (next.length === this.outbox.length) return
    this.outbox = next
    this.persistOutbox()
  }

  listOutbox(): readonly OutboxItem[] {
    return this.outbox.map((item) => ({ ...item }))
  }

  hasInflight(peerId: string): boolean {
    const prefix = `${peerId}\0`
    for (const key of this.inflight) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }

  setSas(peerId: string, sas: string): void {
    const note = this.sessions[peerId] ?? { remoteAccepted: false }
    note.sas = sas
    this.sessions[peerId] = note
    this.persistSessions()
  }

  sas(peerId: string): string | null {
    return this.sessions[peerId]?.sas ?? null
  }

  setRemoteAccepted(peerId: string, accepted: boolean): void {
    const note = this.sessions[peerId] ?? { remoteAccepted: false }
    note.remoteAccepted = accepted
    this.sessions[peerId] = note
    this.persistSessions()
  }

  remoteAccepted(peerId: string): boolean {
    return this.sessions[peerId]?.remoteAccepted === true
  }

  /** Capabilities negotiated on the last handshake. Null until a session completes. */
  setCaps(peerId: string, caps: readonly string[]): void {
    const note = this.sessions[peerId] ?? { remoteAccepted: false }
    note.caps = [...caps]
    this.sessions[peerId] = note
    this.persistSessions()
  }

  caps(peerId: string): readonly string[] | null {
    const caps = this.sessions[peerId]?.caps
    return caps ? [...caps] : null
  }

  private inflightKey(peerId: string, id: string): string {
    return `${peerId}\0${id}`
  }

  private pendingKey(peerId: string, id: string): string {
    return `${peerId}\0${id}`
  }

  private inboundSeen(peerId: string, id: string): boolean {
    if (this.legacySeen.includes(id)) return true
    return (this.seenByPeer.get(peerId) ?? []).includes(id)
  }

  private rememberInbound(peerId: string, id: string): void {
    const list = this.seenByPeer.get(peerId) ?? []
    if (!list.includes(id)) {
      list.push(id)
      if (list.length > SEEN_PER_PEER) list.splice(0, list.length - SEEN_PER_PEER)
      this.seenByPeer.set(peerId, list)
    }
    this.seenDirty = true
  }

  private persistSeen(): void {
    const peers: Record<string, string[]> = {}
    for (const [peerId, ids] of this.seenByPeer) peers[peerId] = [...ids]
    writeJsonAtomic(this.seenPath, { version: 2, peers }, 0o600)
  }

  private loadSeen(): void {
    let raw: unknown
    try {
      raw = readJson(this.seenPath)
    } catch (error) {
      quarantineCorruptFile(this.seenPath, error)
      return
    }
    if (raw === null) return
    try {
      if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync seen-id file is invalid')
      if (raw.version === 1 && Array.isArray(raw.ids) && raw.ids.every((item) => typeof item === 'string')) {
        this.legacySeen = [...raw.ids]
        return
      }
      if (raw.version !== 2 || !isRecord(raw.peers)) {
        throw new PeerSyncError('store-corrupt', 'PeerSync seen-id file is invalid')
      }
      for (const [peerId, ids] of Object.entries(raw.peers)) {
        if (!Array.isArray(ids) || ids.some((item) => typeof item !== 'string')) {
          throw new PeerSyncError('store-corrupt', 'PeerSync seen-id file is invalid')
        }
        this.seenByPeer.set(peerId, [...ids])
      }
    } catch (error) {
      this.seenByPeer = new Map()
      this.legacySeen = []
      quarantineCorruptFile(this.seenPath, error)
    }
  }

  private loadTranscripts(): void {
    let names: string[] = []
    try {
      names = readdirSync(this.transcriptDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new PeerSyncError('store-corrupt', 'PeerSync transcripts are unreadable', { cause: error })
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const peerId = name.slice(0, -'.json'.length)
      if (!/^[A-Za-z0-9_-]{43}$/.test(peerId)) continue
      const path = join(this.transcriptDir, name)
      let messages: PeerTranscriptEntry[]
      try {
        messages = readTranscript(path, peerId)
      } catch (error) {
        quarantineCorruptFile(path, error)
        continue
      }
      this.transcripts.set(peerId, messages)
      for (const message of messages) {
        if (message.direction !== 'in') continue
        const list = this.seenByPeer.get(peerId) ?? []
        if (!list.includes(message.id)) list.push(message.id)
        this.seenByPeer.set(peerId, list)
      }
    }
  }

  private scheduleTranscriptFlush(): void {
    if (this.transcriptTimer) return
    this.transcriptTimer = setTimeout(() => {
      this.transcriptTimer = null
      this.flush()
    }, this.flushDelayMs)
    this.transcriptTimer.unref?.()
  }

  private writeTranscript(peerId: string): void {
    const messages = this.transcripts.get(peerId) ?? []
    writeJsonAtomic(join(this.transcriptDir, `${peerId}.json`), { version: 1, peerId, messages }, 0o600)
  }

  private persistOutbox(): void {
    writeJsonAtomic(this.outboxPath, { version: 1, items: this.outbox }, 0o600)
  }

  private persistSessions(): void {
    writeJsonAtomic(this.sessionPath, { version: 1, peers: this.sessions }, 0o600)
  }
}

function safePeerId(peerId: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(peerId)) {
    throw new PeerSyncError('peer-invalid', 'Peer id is not canonical')
  }
  return peerId
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new PeerSyncError('store-corrupt', 'PeerSync state file is unreadable', { cause: error })
  }
}

function readOutbox(path: string): OutboxItem[] {
  try {
    const raw = readJson(path)
    if (raw === null) return []
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.items)) {
      throw new PeerSyncError('store-corrupt', 'PeerSync outbox file is invalid')
    }
    return raw.items.map((item) => {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.peerId !== 'string' || typeof item.body !== 'string' || typeof item.createdAt !== 'number') {
        throw new PeerSyncError('store-corrupt', 'PeerSync outbox file is invalid')
      }
      const channel = item.channel === 'room' || item.channel === 'room-roster' ? item.channel : undefined
      if (item.channel !== undefined && channel === undefined) {
        throw new PeerSyncError('store-corrupt', 'PeerSync outbox file is invalid')
      }
      return {
        id: item.id,
        peerId: item.peerId,
        body: item.body,
        createdAt: item.createdAt,
        ...(channel ? { channel } : {})
      }
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    quarantineCorruptFile(path, error)
    return []
  }
}

function readSessions(path: string): Record<string, SessionNote> {
  try {
    const raw = readJson(path)
    if (raw === null) return {}
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.peers)) {
      throw new PeerSyncError('store-corrupt', 'PeerSync session file is invalid')
    }
    const peers: Record<string, SessionNote> = {}
    for (const [peerId, note] of Object.entries(raw.peers)) {
      if (!isRecord(note) || typeof note.remoteAccepted !== 'boolean') {
        throw new PeerSyncError('store-corrupt', 'PeerSync session file is invalid')
      }
      const caps = Array.isArray(note.caps) && note.caps.every((cap) => typeof cap === 'string' && cap.length > 0 && cap.length <= 32)
        ? [...note.caps]
        : undefined
      if (note.caps !== undefined && !caps) {
        throw new PeerSyncError('store-corrupt', 'PeerSync session file is invalid')
      }
      peers[peerId] = {
        remoteAccepted: note.remoteAccepted,
        ...(typeof note.sas === 'string' ? { sas: note.sas } : {}),
        ...(caps ? { caps } : {})
      }
    }
    return peers
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    quarantineCorruptFile(path, error)
    return {}
  }
}

function readTranscript(path: string, peerId: string): PeerTranscriptEntry[] {
  const raw = readJson(path)
  if (raw === null) return []
  if (!isRecord(raw) || raw.version !== 1 || raw.peerId !== peerId || !Array.isArray(raw.messages)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync transcript is invalid')
  }
  return raw.messages.map((message) => {
    if (
      !isRecord(message)
      || typeof message.id !== 'string'
      || typeof message.from !== 'string'
      || typeof message.body !== 'string'
      || typeof message.at !== 'number'
      || (message.direction !== 'in' && message.direction !== 'out')
    ) {
      throw new PeerSyncError('store-corrupt', 'PeerSync transcript is invalid')
    }
    return {
      id: message.id,
      from: message.from,
      body: message.body,
      at: message.at,
      direction: message.direction
    }
  })
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

/** Room id and epoch of a queued room frame, or null for anything else. */
function roomRef(body: string): { roomId: string; epoch: number } | null {
  try {
    const parsed = JSON.parse(body) as { roomId?: unknown; epoch?: unknown }
    if (typeof parsed.roomId !== 'string' || typeof parsed.epoch !== 'number') return null
    return { roomId: parsed.roomId, epoch: parsed.epoch }
  } catch {
    return null
  }
}

/**
 * Frames in one lane are sent in order. Bot frames belong to their room but
 * nothing depends on them, so an unacked one does not block the lane.
 */
function laneOf(item: OutboxItem): { name: string; ordered: boolean } {
  if (item.channel === undefined) return { name: 'dm', ordered: true }
  try {
    const parsed = JSON.parse(item.body) as { type?: unknown; roomId?: unknown; certId?: unknown }
    return { name: `room:${String(parsed.roomId)}`, ordered: parsed.type !== 'bot.cert' && parsed.certId === undefined }
  } catch {
    return { name: 'room:', ordered: false }
  }
}
