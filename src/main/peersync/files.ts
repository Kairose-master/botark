/**
 * Seen ids, outbox, transcripts, and accept flags.
 * Every file is under the PeerSync directory and is written with mode 0600.
 * This is not `botark-collaboration-rooms` and not `mobile-sync-devices.json`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import type { PeerTranscriptEntry } from '@shared/peerSync'

export interface OutboxItem {
  id: string
  peerId: string
  body: string
  createdAt: number
}

interface SessionNote {
  sas?: string
  remoteAccepted: boolean
}

const SEEN_PER_PEER = 4096
const TRANSCRIPT_MAX = 2000
const VIEW_MAX = 200
const TRANSCRIPT_FLUSH_MS = 50

export class PeerFiles {
  private readonly seenPath: string
  private readonly outboxPath: string
  private readonly sessionPath: string
  private readonly transcriptDir: string
  /** Ids remembered even after they age out of the visible transcript. Per peer, not one global FIFO. */
  private seenByPeer = new Map<string, string[]>()
  /** Legacy v1 file: ids that were not stored per peer. */
  private legacySeen: string[] = []
  private outbox: OutboxItem[] = []
  private readonly inflight = new Set<string>()
  private sessions: Record<string, SessionNote> = {}
  private readonly transcripts = new Map<string, PeerTranscriptEntry[]>()
  private readonly dirtyTranscripts = new Set<string>()
  private transcriptTimer: ReturnType<typeof setTimeout> | null = null

  constructor(directory: string) {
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
   * The seen id is persisted before the transcript is marked dirty, so a crash
   * cannot replay `onInbound` or insert a second row.
   */
  appendTranscript(peerId: string, entry: PeerTranscriptEntry): boolean {
    const safe = safePeerId(peerId)
    const messages = this.transcripts.get(safe) ?? []
    if (messages.some((message) => message.id === entry.id) || this.hasSeen(safe, entry.id)) return false
    this.rememberSeen(safe, entry.id)
    messages.push(entry)
    if (messages.length > TRANSCRIPT_MAX) messages.splice(0, messages.length - TRANSCRIPT_MAX)
    this.transcripts.set(safe, messages)
    this.dirtyTranscripts.add(safe)
    this.scheduleTranscriptFlush()
    return true
  }

  /** Visible tail. Served from memory; `publish()` does not reread the file. */
  transcript(peerId: string): PeerTranscriptEntry[] {
    const safe = safePeerId(peerId)
    return (this.transcripts.get(safe) ?? []).slice(-VIEW_MAX)
  }

  /** Write dirty transcripts now. `stop()` calls this so a clean exit loses nothing. */
  flush(): void {
    if (this.transcriptTimer) {
      clearTimeout(this.transcriptTimer)
      this.transcriptTimer = null
    }
    for (const peerId of this.dirtyTranscripts) this.writeTranscript(peerId)
    this.dirtyTranscripts.clear()
  }

  enqueue(item: OutboxItem, perPeer = 32): void {
    if (this.outbox.some((entry) => entry.peerId === item.peerId && entry.id === item.id)) return
    const count = this.outbox.filter((entry) => entry.peerId === item.peerId).length
    if (count >= perPeer) throw new PeerSyncError('outbox-full', 'PeerSync outbox is full')
    this.outbox.push(item)
    this.persistOutbox()
  }

  nextOutbox(peerId: string): OutboxItem | null {
    return this.outbox.find((item) => item.peerId === peerId && !this.inflight.has(this.inflightKey(peerId, item.id))) ?? null
  }

  markInflight(peerId: string, id: string): void {
    this.inflight.add(this.inflightKey(peerId, id))
  }

  clearInflight(peerId?: string): void {
    if (!peerId) {
      this.inflight.clear()
      return
    }
    const prefix = `${peerId}\0`
    for (const key of this.inflight) {
      if (key.startsWith(prefix)) this.inflight.delete(key)
    }
  }

  /** Remove one queued DM only when both the peer and the id match. */
  acknowledge(peerId: string, id: string): void {
    this.inflight.delete(this.inflightKey(peerId, id))
    const next = this.outbox.filter((item) => !(item.peerId === peerId && item.id === id))
    if (next.length === this.outbox.length) return
    this.outbox = next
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

  private inflightKey(peerId: string, id: string): string {
    return `${peerId}\0${id}`
  }

  private rememberSeen(peerId: string, id: string): void {
    const list = this.seenByPeer.get(peerId) ?? []
    if (!list.includes(id)) {
      list.push(id)
      if (list.length > SEEN_PER_PEER) list.splice(0, list.length - SEEN_PER_PEER)
      this.seenByPeer.set(peerId, list)
    }
    this.persistSeen()
  }

  private persistSeen(): void {
    const peers: Record<string, string[]> = {}
    for (const [peerId, ids] of this.seenByPeer) peers[peerId] = [...ids]
    writeJsonAtomic(this.seenPath, { version: 2, peers }, 0o600)
  }

  private loadSeen(): void {
    const raw = readJson(this.seenPath)
    if (raw === null) return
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
      const messages = readTranscript(join(this.transcriptDir, name), peerId)
      this.transcripts.set(peerId, messages)
      for (const message of messages) {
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
    }, TRANSCRIPT_FLUSH_MS)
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
  const raw = readJson(path)
  if (raw === null) return []
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.items)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync outbox file is invalid')
  }
  return raw.items.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.peerId !== 'string' || typeof item.body !== 'string' || typeof item.createdAt !== 'number') {
      throw new PeerSyncError('store-corrupt', 'PeerSync outbox file is invalid')
    }
    return { id: item.id, peerId: item.peerId, body: item.body, createdAt: item.createdAt }
  })
}

function readSessions(path: string): Record<string, SessionNote> {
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
    peers[peerId] = {
      remoteAccepted: note.remoteAccepted,
      ...(typeof note.sas === 'string' ? { sas: note.sas } : {})
    }
  }
  return peers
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
