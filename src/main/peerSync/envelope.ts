/**
 * Hand-written PeerEnvelope parser. It never throws on attacker-controlled JSON.
 * Unknown fields are dropped. Unknown future types become `unsupported`.
 */
import { randomBytes } from 'node:crypto'
import {
  PEER_DM_TEXT_MAX,
  PEER_ENVELOPE_MAX_BYTES,
  PEER_ERROR_CODES,
  type PeerEnvelope,
  type PeerErrorCode
} from '@shared/peerSync'
import { base32, normalizeDisplayName } from './identity'
import { cleanRoomBody } from './rooms/body'
import { SealedLog } from './sealedLog'
import { SEEN_CAP, SEEN_TTL_MS, featureForType } from './session'

const ID_RE = /^[A-Z2-7]{26}$/
const ROOM_MAX = 128

export function newEnvelopeId(): string {
  return base32(randomBytes(16))
}

export type EnvelopeIssue = 'schema' | 'too_large' | 'unsupported'

export interface EnvelopeOk {
  ok: true
  envelope: PeerEnvelope
}

export interface EnvelopeBad {
  ok: false
  error: EnvelopeIssue
  id?: string
  from?: string
}

export type EnvelopeParse = EnvelopeOk | EnvelopeBad

export interface ParseOptions {
  /** Negotiated features. When set, types outside them are `unsupported`. */
  features?: readonly string[]
  rawBytes?: number
}

function byteLength(input: unknown): number | null {
  if (typeof input === 'string') return Buffer.byteLength(input)
  if (input instanceof Uint8Array) return input.byteLength
  try {
    const encoded = JSON.stringify(input)
    if (typeof encoded !== 'string') return null
    return Buffer.byteLength(encoded)
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function optionalId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !ID_RE.test(value)) return null
  return value
}

function optionalInt(value: unknown, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

function cleanBody(type: string, body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body)
  if (!rec) return null
  if (type === 'dm.msg') {
    if (typeof rec.text !== 'string' || rec.text.length > PEER_DM_TEXT_MAX) return null
    return { text: rec.text }
  }
  if (type === 'ack') {
    if (!Array.isArray(rec.ids) || rec.ids.length < 1 || rec.ids.length > 64) return null
    if (!rec.ids.every((id) => typeof id === 'string' && ID_RE.test(id))) return null
    if (rec.status !== 'delivered' && rec.status !== 'read') return null
    return { ids: [...rec.ids], status: rec.status }
  }
  if (type === 'presence') {
    if (!Array.isArray(rec.addrs) || rec.addrs.length > 8) return null
    if (!rec.addrs.every((addr) => typeof addr === 'string' && addr.length > 0 && addr.length <= 200)) return null
    if (typeof rec.displayName !== 'string') return null
    try {
      return { addrs: [...rec.addrs], displayName: normalizeDisplayName(rec.displayName) }
    } catch {
      return null
    }
  }
  if (type === 'error') {
    if (typeof rec.code !== 'string' || !(PEER_ERROR_CODES as readonly string[]).includes(rec.code)) return null
    if (rec.detail !== undefined && (typeof rec.detail !== 'string' || rec.detail.length > 300)) return null
    const cleaned: Record<string, unknown> = { code: rec.code }
    if (typeof rec.detail === 'string') cleaned.detail = rec.detail
    return cleaned
  }
  if (type.startsWith('room.')) return cleanRoomBody(type, rec)
  return null
}

/**
 * Strict parse. `rawBytes`, a string, or a Uint8Array over 48 KiB is `too_large`
 * before field checks. Random JSON returns a result and does not throw.
 */
export function parseEnvelope(input: unknown, options: ParseOptions = {}): EnvelopeParse {
  try {
    const measured = options.rawBytes ?? byteLength(input)
    if (measured !== null && measured > PEER_ENVELOPE_MAX_BYTES) return { ok: false, error: 'too_large' }
    let value = input
    if (typeof input === 'string') {
      try {
        value = JSON.parse(input) as unknown
      } catch {
        return { ok: false, error: 'schema' }
      }
    } else if (input instanceof Uint8Array) {
      try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input)) as unknown
      } catch {
        return { ok: false, error: 'schema' }
      }
    }
    const rec = asRecord(value)
    if (!rec) return { ok: false, error: 'schema' }
    const hintedId = typeof rec.id === 'string' && ID_RE.test(rec.id) ? rec.id : undefined
    const hintedFrom = typeof rec.from === 'string' && ID_RE.test(rec.from) ? rec.from : undefined
    if (rec.v !== 1) return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    if (!hintedId || !hintedFrom) return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    if (typeof rec.type !== 'string' || rec.type.length < 1 || rec.type.length > 64) {
      return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    }
    if (typeof rec.sender !== 'string' || !ID_RE.test(rec.sender)) {
      return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    }
    if (typeof rec.ts !== 'number' || !Number.isSafeInteger(rec.ts)) {
      return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    }
    const room = optionalIdish(rec.room)
    const epoch = optionalInt(rec.epoch, 0, Number.MAX_SAFE_INTEGER)
    const lamport = optionalInt(rec.lamport, 0, Number.MAX_SAFE_INTEGER)
    const causedBy = optionalId(rec.causedBy)
    const hop = optionalInt(rec.hop, 0, 32)
    const replyTo = optionalId(rec.replyTo)
    if (room === null || epoch === null || lamport === null || causedBy === null || hop === null || replyTo === null) {
      return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    }
    if (rec.pad !== undefined && (typeof rec.pad !== 'string' || rec.pad.length > 8192)) {
      return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    }
    if (rec.sig !== undefined && (typeof rec.sig !== 'string' || rec.sig.length < 1 || rec.sig.length > 512)) {
      return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    }
    const known = featureForType(rec.type)
    if (!known) return { ok: false, error: 'unsupported', id: hintedId, from: hintedFrom }
    if (options.features && rec.type !== 'error' && !options.features.includes(known)) {
      return { ok: false, error: 'unsupported', id: hintedId, from: hintedFrom }
    }
    const body = cleanBody(rec.type, rec.body)
    if (!body) return { ok: false, error: 'schema', id: hintedId, from: hintedFrom }
    const envelope: PeerEnvelope = {
      v: 1,
      id: hintedId,
      type: rec.type,
      from: hintedFrom,
      sender: rec.sender,
      ts: rec.ts,
      body
    }
    if (room !== undefined) envelope.room = room
    if (epoch !== undefined) envelope.epoch = epoch
    if (lamport !== undefined) envelope.lamport = lamport
    if (causedBy !== undefined) envelope.causedBy = causedBy
    if (hop !== undefined) envelope.hop = hop
    if (replyTo !== undefined) envelope.replyTo = replyTo
    if (typeof rec.pad === 'string') envelope.pad = rec.pad
    if (typeof rec.sig === 'string') envelope.sig = rec.sig
    return { ok: true, envelope }
  } catch {
    return { ok: false, error: 'schema' }
  }
}

function optionalIdish(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length < 1 || value.length > ROOM_MAX) return null
  if (/[\u0000-\u001f\u007f]/.test(value)) return null
  return value
}

export function buildEnvelope(fields: {
  type: string
  from: string
  body: Record<string, unknown>
  ts: number
  id?: string
  causedBy?: string
}): PeerEnvelope {
  const envelope: PeerEnvelope = {
    v: 1,
    id: fields.id ?? newEnvelopeId(),
    type: fields.type,
    from: fields.from,
    sender: fields.from,
    ts: fields.ts,
    body: fields.body
  }
  if (fields.causedBy) envelope.causedBy = fields.causedBy
  return envelope
}

export function errorBody(code: PeerErrorCode, detail?: string): Record<string, unknown> {
  return detail ? { code, detail } : { code }
}

interface SeenRow {
  peerId: string
  id: string
  at: number
}

/**
 * Per-peer LRU of the last 10,000 envelope ids, mirrored to an encrypted
 * 7-day `seen.jsonl`. `remember` is false when the id was already seen.
 */
export class SeenLog {
  private readonly byPeer = new Map<string, Map<string, number>>()
  private rows: SeenRow[] = []

  constructor(
    private readonly file: SealedLog,
    private readonly now: () => number,
    private readonly ttlMs = SEEN_TTL_MS,
    private readonly cap = SEEN_CAP
  ) {}

  load(): void {
    const now = this.now()
    this.rows = []
    this.byPeer.clear()
    for (const line of this.file.read()) {
      const row = readRow(line)
      if (!row || now - row.at > this.ttlMs) continue
      this.note(row, false)
    }
    this.trim()
    this.flush()
  }

  has(peerId: string, id: string): boolean {
    return this.byPeer.get(peerId)?.has(id) ?? false
  }

  /** Returns true when this id is new and was recorded. */
  remember(peerId: string, id: string, at = this.now()): boolean {
    const bucket = this.byPeer.get(peerId)
    if (bucket?.has(id)) {
      bucket.delete(id)
      bucket.set(id, at)
      return false
    }
    this.note({ peerId, id, at }, true)
    this.trim()
    this.flush()
    return true
  }

  private note(row: SeenRow, push: boolean): void {
    let bucket = this.byPeer.get(row.peerId)
    if (!bucket) {
      bucket = new Map()
      this.byPeer.set(row.peerId, bucket)
    }
    if (bucket.has(row.id)) bucket.delete(row.id)
    bucket.set(row.id, row.at)
    if (push) this.rows.push(row)
  }

  private trim(): void {
    const now = this.now()
    this.rows = this.rows.filter((row) => now - row.at <= this.ttlMs)
    this.byPeer.clear()
    for (const row of this.rows) this.note(row, false)
    let changed = false
    for (const [peerId, bucket] of this.byPeer) {
      while (bucket.size > this.cap) {
        const oldest = bucket.keys().next().value
        if (!oldest) break
        bucket.delete(oldest)
        changed = true
      }
      if (bucket.size === 0) this.byPeer.delete(peerId)
    }
    if (changed) {
      const keep = new Set<string>()
      for (const [peerId, bucket] of this.byPeer) {
        for (const id of bucket.keys()) keep.add(`${peerId}\n${id}`)
      }
      this.rows = this.rows.filter((row) => keep.has(`${row.peerId}\n${row.id}`))
    }
  }

  private flush(): void {
    this.file.write(this.rows.map((row) => JSON.stringify({ peerId: row.peerId, id: row.id, at: row.at })))
  }
}

function readRow(line: string): SeenRow | null {
  try {
    const value = JSON.parse(line) as unknown
    if (!value || typeof value !== 'object') return null
    const rec = value as SeenRow
    if (!ID_RE.test(rec.peerId) || !ID_RE.test(rec.id) || typeof rec.at !== 'number' || !Number.isFinite(rec.at)) {
      return null
    }
    return { peerId: rec.peerId, id: rec.id, at: rec.at }
  } catch {
    return null
  }
}
