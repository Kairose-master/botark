/**
 * Seen ids, outbox, transcripts, and accept flags.
 * Every file is under the PeerSync directory and is written with mode 0600.
 * This is not `botark-collaboration-rooms` and not `mobile-sync-devices.json`.
 */
import { readFileSync } from 'node:fs'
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

const SEEN_MAX = 4096
const TRANSCRIPT_MAX = 2000
const VIEW_MAX = 200

export class PeerFiles {
  private readonly seenPath: string
  private readonly outboxPath: string
  private readonly sessionPath: string
  private readonly transcriptDir: string
  private seen: string[] = []
  private outbox: OutboxItem[] = []
  private readonly inflight = new Set<string>()
  private sessions: Record<string, SessionNote> = {}

  constructor(directory: string) {
    this.seenPath = join(directory, 'seen.json')
    this.outboxPath = join(directory, 'outbox.json')
    this.sessionPath = join(directory, 'sessions.json')
    this.transcriptDir = join(directory, 'transcripts')
    this.seen = readStringList(this.seenPath, 'ids')
    this.outbox = readOutbox(this.outboxPath)
    this.sessions = readSessions(this.sessionPath)
  }

  hasSeen(id: string): boolean {
    return this.seen.includes(id)
  }

  addSeen(id: string): void {
    if (this.seen.includes(id)) return
    this.seen.push(id)
    if (this.seen.length > SEEN_MAX) this.seen.splice(0, this.seen.length - SEEN_MAX)
    writeJsonAtomic(this.seenPath, { version: 1, ids: this.seen }, 0o600)
  }

  enqueue(item: OutboxItem, max: number): void {
    if (this.outbox.some((entry) => entry.id === item.id)) return
    if (this.outbox.length >= max) throw new PeerSyncError('outbox-full', 'PeerSync outbox is full')
    this.outbox.push(item)
    this.persistOutbox()
  }

  nextOutbox(peerId: string): OutboxItem | null {
    return this.outbox.find((item) => item.peerId === peerId && !this.inflight.has(item.id)) ?? null
  }

  markInflight(id: string): void {
    this.inflight.add(id)
  }

  clearInflight(peerId?: string): void {
    if (!peerId) {
      this.inflight.clear()
      return
    }
    for (const item of this.outbox) {
      if (item.peerId === peerId) this.inflight.delete(item.id)
    }
  }

  acknowledge(id: string): void {
    this.inflight.delete(id)
    const next = this.outbox.filter((item) => item.id !== id)
    if (next.length === this.outbox.length) return
    this.outbox = next
    this.persistOutbox()
  }

  listOutbox(): readonly OutboxItem[] {
    return this.outbox.map((item) => ({ ...item }))
  }

  appendTranscript(peerId: string, entry: PeerTranscriptEntry): void {
    const safe = safePeerId(peerId)
    const path = join(this.transcriptDir, `${safe}.json`)
    const messages = readTranscript(path, safe)
    if (messages.some((message) => message.id === entry.id)) return
    messages.push(entry)
    if (messages.length > TRANSCRIPT_MAX) messages.splice(0, messages.length - TRANSCRIPT_MAX)
    writeJsonAtomic(path, { version: 1, peerId: safe, messages }, 0o600)
  }

  transcript(peerId: string): PeerTranscriptEntry[] {
    const safe = safePeerId(peerId)
    return readTranscript(join(this.transcriptDir, `${safe}.json`), safe).slice(-VIEW_MAX)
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

function readStringList(path: string, field: string): string[] {
  const raw = readJson(path)
  if (raw === null) return []
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw[field])) {
    throw new PeerSyncError('store-corrupt', 'PeerSync seen-id file is invalid')
  }
  if (!raw[field].every((item) => typeof item === 'string')) {
    throw new PeerSyncError('store-corrupt', 'PeerSync seen-id file is invalid')
  }
  return [...raw[field]]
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
