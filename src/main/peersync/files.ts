/**
 * Seen ids, outbox, transcripts, and accept flags.
 * Every file is under the PeerSync directory and is written with mode 0600.
 * This is not `botark-collaboration-rooms` and not `mobile-sync-devices.json`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { quarantineCorruptFile } from './quarantine'
import { OUTBOX_PER_PEER, ROSTER_OUTBOX_PER_PEER } from './limits'
import type { PeerDmOutbox, PeerTranscriptEntry } from '@shared/peerSync'

export interface OutboxItem {
  id: string
  peerId: string
  body: string
  createdAt: number
  /** Absent on a human DM. Roster frames use their own outbox quota. */
  channel?: 'room' | 'room-roster'
  /** Persisted before a DM is handed to the socket. Cancelling after that can only stop retries. */
  attempted?: boolean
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
  private readonly outboxByPeer = new Map<string, OutboxItem[]>()
  private outboxRemoved = 0
  private outboxBodyCache: { removed: number; length: number; body: string } | null = null
  private readonly inflight = new Map<string, Set<string>>()
  /** Sent once without an ack. Skipped until everything sendable behind it has had a turn. */
  private readonly deferred = new Map<string, Set<string>>()
  private sessions: Record<string, SessionNote> = {}
  private readonly transcripts = new Map<string, PeerTranscriptEntry[]>()
  private readonly dirtyTranscripts = new Set<string>()
  /** Inbound ids accepted in memory and not yet written with their transcript row. */
  private readonly pendingIds = new Set<string>()
  private seenDirty = false
  private transcriptTimer: ReturnType<typeof setTimeout> | null = null
  private sessionRevisionCounter = 0

  /** Increments when session acceptance or negotiated capabilities change. */
  get sessionRevision(): number {
    return this.sessionRevisionCounter
  }

  constructor(directory: string, options?: PeerFilesOptions) {
    this.onDurable = options?.onDurable
    this.flushDelayMs = options?.flushDelayMs ?? TRANSCRIPT_FLUSH_MS
    this.seenPath = join(directory, 'seen.json')
    this.outboxPath = join(directory, 'outbox.json')
    this.sessionPath = join(directory, 'sessions.json')
    this.transcriptDir = join(directory, 'transcripts')
    this.loadSeen()
    this.outbox = readOutbox(this.outboxPath)
    for (const item of this.outbox) this.pushPeerOutbox(item)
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

  private quotaUsed(peerId: string, roster: boolean): number {
    let count = 0
    for (const item of this.outboxByPeer.get(peerId) ?? []) {
      if ((item.channel === 'room-roster') === roster) count += 1
    }
    return count
  }

  dmOutbox(peerId: string): PeerDmOutbox {
    const sent = this.inflight.get(peerId)
    const pending = (this.outboxByPeer.get(peerId) ?? [])
      .filter((item) => item.channel === undefined && !sent?.has(item.id))
      .map((item) => ({ id: item.id, preview: previewOf(item.body), retry: item.attempted === true }))
    return { remaining: Math.max(0, OUTBOX_PER_PEER - this.quotaUsed(peerId, false)), limit: OUTBOX_PER_PEER, pending }
  }

  /**
   * Claim a DM for the socket. The attempt is durable before any byte is
   * written, so a cancellation can never report an attempted DM as unsent.
   */
  beginDm(item: OutboxItem): boolean {
    const { peerId, id } = item
    if (item.channel !== undefined || !this.outboxByPeer.get(peerId)?.includes(item) || this.inflight.get(peerId)?.has(id)) return false
    if (!item.attempted) {
      item.attempted = true
      this.outboxBodyCache = null
      try {
        this.persistOutbox()
      } catch (error) {
        delete item.attempted
        this.outboxBodyCache = null
        throw error
      }
    }
    this.markInflight(peerId, id)
    return true
  }

  /**
   * Remove a queued DM and its transcript row. `retry` is what the owner saw;
   * a mismatch means the DM was attempted or acked meanwhile, and nothing changes.
   */
  cancelDm(peerId: string, id: string, retry: boolean): boolean {
    const queued = this.outboxByPeer.get(peerId)
    const item = queued?.find((entry) => entry.id === id)
    if (!queued || !item || item.channel !== undefined || this.inflight.get(peerId)?.has(id) || (item.attempted === true) !== retry) return false
    // Commit the queue first. A failed write leaves the queue and the transcript intact.
    const remaining = this.outbox.filter((entry) => entry !== item)
    writeJsonAtomic(this.outboxPath, { version: 1, items: remaining }, 0o600)
    this.outbox = remaining
    this.outboxRemoved += 1
    this.outboxBodyCache = null
    queued.splice(queued.indexOf(item), 1)
    if (queued.length === 0) this.outboxByPeer.delete(peerId)
    this.deferred.get(peerId)?.delete(id)
    const messages = this.transcripts.get(peerId)
    const index = messages?.findIndex((message) => message.direction === 'out' && message.id === id) ?? -1
    if (messages && index >= 0) {
      messages.splice(index, 1)
      try {
        this.writeTranscript(peerId)
      } catch {
        // Delivery is already cancelled. Only the local transcript needs another write.
        this.dirtyTranscripts.add(peerId)
        this.scheduleTranscriptFlush()
      }
    }
    return true
  }

  enqueue(item: OutboxItem, perPeer = OUTBOX_PER_PEER): void {
    const queued = this.outboxByPeer.get(item.peerId)
    if (queued?.some((entry) => entry.id === item.id)) return
    const roster = item.channel === 'room-roster'
    const cap = roster ? ROSTER_OUTBOX_PER_PEER : perPeer
    if (this.quotaUsed(item.peerId, roster) >= cap) throw new PeerSyncError('outbox-full', 'PeerSync outbox is full')
    this.outbox.push(item)
    this.pushPeerOutbox(item)
    this.persistOutbox()
  }

  /**
   * The next frame to send. A frame that timed out is skipped so it cannot hold
   * up unrelated traffic, but it still blocks later frames that depend on it:
   * DMs stay in order, and so do rosters and human messages of one room.
   */
  nextOutbox(peerId: string): OutboxItem | null {
    const queued = this.outboxByPeer.get(peerId)
    if (!queued || queued.length === 0) return null
    const sent = this.inflight.get(peerId)
    const next = this.pickOutbox(queued, sent, this.deferred.get(peerId))
    if (next) return next
    // Everything left has already timed out once. Start over from the oldest.
    if (sent && queued.some((item) => sent.has(item.id))) return null
    this.clearDeferred(peerId)
    return this.pickOutbox(queued, sent, undefined)
  }

  private pickOutbox(queued: readonly OutboxItem[], sent: ReadonlySet<string> | undefined, deferred: ReadonlySet<string> | undefined): OutboxItem | null {
    let blocked: Set<string> | null = null
    for (const item of queued) {
      if (sent?.has(item.id)) continue
      const meta = deferred?.has(item.id) || blocked !== null ? outboxMeta(item) : null
      if (deferred?.has(item.id)) {
        if (meta!.ordered) (blocked ??= new Set()).add(meta!.laneName)
        continue
      }
      if (blocked !== null && blocked.has(meta!.laneName)) continue
      return item
    }
    return null
  }

  /** A sent frame got no ack in time. It stays queued and lets other lanes go first. */
  deferInflight(peerId: string, id: string): void {
    this.inflight.get(peerId)?.delete(id)
    let set = this.deferred.get(peerId)
    if (!set) {
      set = new Set()
      this.deferred.set(peerId, set)
    }
    set.add(id)
  }

  private clearDeferred(peerId: string): void {
    this.deferred.delete(peerId)
  }

  markInflight(peerId: string, id: string): void {
    let set = this.inflight.get(peerId)
    if (!set) {
      set = new Set()
      this.inflight.set(peerId, set)
    }
    set.add(id)
  }

  clearInflight(peerId?: string): void {
    if (!peerId) {
      this.inflight.clear()
      this.deferred.clear()
      return
    }
    this.deferred.delete(peerId)
    this.inflight.delete(peerId)
  }

  /** Remove one queued frame only when both the peer and the id match. */
  acknowledge(peerId: string, id: string): OutboxItem | null {
    this.inflight.get(peerId)?.delete(id)
    this.deferred.get(peerId)?.delete(id)
    const queued = this.outboxByPeer.get(peerId)
    const peerIndex = queued ? queued.findIndex((item) => item.id === id) : -1
    if (peerIndex < 0 || !queued) return null
    const found = queued[peerIndex]!
    queued.splice(peerIndex, 1)
    if (queued.length === 0) this.outboxByPeer.delete(peerId)
    const index = this.outbox.indexOf(found)
    if (index >= 0) this.outbox.splice(index, 1)
    this.outboxRemoved += 1
    this.persistOutbox()
    return found
  }

  /** O(peer queue) check used by retry timers without cloning the whole outbox. */
  hasQueued(peerId: string, id: string): boolean {
    return this.outboxByPeer.get(peerId)?.some((item) => item.id === id) === true
  }

  /** Roster epochs for one room still queued for a peer. */
  queuedRosterEpochs(peerId: string, roomId: string): Set<number> {
    const epochs = new Set<number>()
    const queued = this.outboxByPeer.get(peerId)
    if (!queued) return epochs
    for (const item of queued) {
      if (item.channel !== 'room-roster') continue
      const ref = outboxMeta(item).roomRef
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
    const ref = outboxMeta(item).roomRef
    if (!ref) throw new PeerSyncError('store-corrupt', 'Roster frame has no room reference')
    const queued = this.outboxByPeer.get(item.peerId)
    if (queued?.some((entry) => entry.id === item.id)) return
    const precedes = (entry: OutboxItem): boolean => {
      if (entry.channel !== 'room' && entry.channel !== 'room-roster') return false
      const other = outboxMeta(entry).roomRef
      if (!other || other.roomId !== ref.roomId) return false
      return entry.channel === 'room-roster' ? other.epoch > ref.epoch : other.epoch >= ref.epoch
    }
    let count = 0
    if (queued) {
      for (const entry of queued) {
        if (entry.channel === 'room-roster') count += 1
      }
    }
    if (count >= ROSTER_OUTBOX_PER_PEER) throw new PeerSyncError('outbox-full', 'PeerSync outbox is full')
    if (!queued) {
      this.outbox.push(item)
      this.pushPeerOutbox(item)
    } else {
      const target = queued.find(precedes)
      if (!target) {
        this.outbox.push(item)
        queued.push(item)
      } else {
        this.outbox.splice(this.outbox.indexOf(target), 0, item)
        queued.splice(queued.indexOf(target), 0, item)
        this.outboxRemoved += 1
      }
    }
    this.persistOutbox()
  }

  /** Drop every queued DM for a revoked or declined peer. */
  dropPeer(peerId: string): void {
    this.clearInflight(peerId)
    if (!this.outboxByPeer.delete(peerId)) return
    this.outbox = this.outbox.filter((item) => item.peerId !== peerId)
    this.outboxRemoved += 1
    this.persistOutbox()
  }

  listOutbox(): readonly OutboxItem[] {
    return this.outbox.map((item) => ({ ...item }))
  }

  hasInflight(peerId: string): boolean {
    return (this.inflight.get(peerId)?.size ?? 0) > 0
  }

  private pushPeerOutbox(item: OutboxItem): void {
    let queued = this.outboxByPeer.get(item.peerId)
    if (!queued) {
      queued = []
      this.outboxByPeer.set(item.peerId, queued)
    }
    queued.push(item)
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
    const length = this.outbox.length
    const cached = this.outboxBodyCache
    let body: string
    if (cached && cached.removed === this.outboxRemoved && length >= cached.length) {
      const tail: string[] = []
      for (let index = cached.length; index < length; index += 1) {
        tail.push(outboxMeta(this.outbox[index]!).json)
      }
      body = cached.body + (cached.length > 0 && tail.length > 0 ? ',\n    ' : '') + tail.join(',\n    ')
    } else {
      const fragments = new Array<string>(length)
      for (let index = 0; index < length; index += 1) {
        fragments[index] = outboxMeta(this.outbox[index]!).json
      }
      body = fragments.join(',\n    ')
    }
    this.outboxBodyCache = { removed: this.outboxRemoved, length, body }
    const payload = length === 0
      ? '{\n  "version": 1,\n  "items": []\n}'
      : '{\n  "version": 1,\n  "items": [\n    ' + body + '\n  ]\n}'
    writeTextAtomic(this.outboxPath, payload, 0o600)
  }

  private persistSessions(): void {
    writeJsonAtomic(this.sessionPath, { version: 1, peers: this.sessions }, 0o600)
    this.sessionRevisionCounter += 1
  }
}

const PREVIEW_CHARS = 100

/** Cut on whole characters so an emoji is never split. */
function previewOf(body: string): string {
  return Array.from(body.slice(0, PREVIEW_CHARS * 2)).slice(0, PREVIEW_CHARS).join('')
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
        ...(item.attempted === true ? { attempted: true } : {}),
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

interface OutboxMeta {
  id: string
  peerId: string
  body: string
  createdAt: number
  attempted: OutboxItem['attempted']
  channel: OutboxItem['channel']
  laneName: string
  ordered: boolean
  roomRef: { roomId: string; epoch: number } | null
  json: string
}

const outboxMetaCache = new WeakMap<OutboxItem, OutboxMeta>()

/**
 * Memoized lane ordering, room reference, and pretty-printed JSON fragment for
 * an outbox row. Field checks guard against a caller mutating a row in place.
 */
function outboxMeta(item: OutboxItem): OutboxMeta {
  const proto: unknown = Object.getPrototypeOf(item)
  if (proto === Object.prototype || proto === null) {
    const cached = outboxMetaCache.get(item)
    if (
      cached
      && cached.id === item.id
      && cached.peerId === item.peerId
      && cached.body === item.body
      && cached.createdAt === item.createdAt
      && cached.attempted === item.attempted
      && cached.channel === item.channel
    ) {
      return cached
    }
  }
  let laneName = 'dm'
  let ordered = true
  let ref: { roomId: string; epoch: number } | null = null
  if (item.channel !== undefined) {
    type ParsedFrame = { type?: unknown; roomId?: unknown; epoch?: unknown; certId?: unknown }
    let parsed: ParsedFrame | null = null
    let failed = false
    try {
      parsed = JSON.parse(item.body) as ParsedFrame | null
    } catch {
      failed = true
    }
    if (failed || parsed === null) {
      laneName = 'room:'
      ordered = false
    } else {
      laneName = `room:${String(parsed.roomId)}`
      ordered = parsed.type !== 'bot.cert' && parsed.certId === undefined
      if (typeof parsed.roomId === 'string' && typeof parsed.epoch === 'number') {
        ref = { roomId: parsed.roomId, epoch: parsed.epoch }
      }
    }
  }
  const meta: OutboxMeta = {
    id: item.id,
    peerId: item.peerId,
    body: item.body,
    createdAt: item.createdAt,
    attempted: item.attempted,
    channel: item.channel,
    laneName,
    ordered,
    roomRef: ref,
    json: JSON.stringify(item, null, 2).replace(/\n/g, '\n    ')
  }
  if (proto === Object.prototype || proto === null) outboxMetaCache.set(item, meta)
  return meta
}
