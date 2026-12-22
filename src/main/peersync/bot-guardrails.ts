/**
 * Per-room, per-certificate limits for bot replies.
 * The window is a rolling hour of timestamped replies, not a wall-clock bucket.
 * `lastSeenAt` only moves forward, so a clock rollback cannot reopen a spent budget.
 * A corrupt file loses the spent counts, so bot replies stay blocked for one full
 * window (`blockedUntil`, kept on disk) instead of starting with a fresh budget.
 * Writes are debounced to one atomic file, same pattern as room transcripts.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { quarantineCorruptFile } from './quarantine'

export const BOT_HOP_LIMIT = 3
export const BOT_REPLIES_PER_HOUR = 10
export const BOT_REPLY_BYTES = 4 * 1024
export const BOT_HOURLY_BYTES = 32 * 1024
const HOUR_MS = 60 * 60 * 1000
const FILE_NAME = 'bot-guardrails.json'

interface ReplyMark {
  at: number
  bytes: number
}

interface Bucket {
  roomId: string
  certId: string
  replies: ReplyMark[]
}

export interface BotGuardrailOptions {
  flushDelayMs?: number
  now?: () => number
  hopLimit?: number
  repliesPerHour?: number
  replyBytes?: number
  hourlyBytes?: number
}

export class BotGuardrails {
  private readonly path: string
  private readonly flushDelayMs: number
  private readonly now: () => number
  private readonly hopLimit: number
  private readonly repliesPerHour: number
  private readonly replyBytes: number
  private readonly hourlyBytes: number
  private buckets: Bucket[] = []
  private lastSeenAt = 0
  private blockedUntil = 0
  private dirty = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(directory: string, options?: BotGuardrailOptions) {
    this.path = join(directory, FILE_NAME)
    this.flushDelayMs = options?.flushDelayMs ?? 50
    this.now = options?.now ?? Date.now
    this.hopLimit = options?.hopLimit ?? BOT_HOP_LIMIT
    this.repliesPerHour = options?.repliesPerHour ?? BOT_REPLIES_PER_HOUR
    this.replyBytes = options?.replyBytes ?? BOT_REPLY_BYTES
    this.hourlyBytes = options?.hourlyBytes ?? BOT_HOURLY_BYTES
    this.load()
  }

  /** Refuse when hop, rate, or byte budget would be exceeded. Does not count the reply. */
  assert(roomId: string, certId: string, hop: number, bytes: number): void {
    if (!Number.isSafeInteger(hop) || hop < 1 || hop > this.hopLimit) {
      throw new PeerSyncError('room-forbidden', 'Bot hop is over the limit')
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new PeerSyncError('room-forbidden', 'Bot reply size is invalid')
    }
    if (bytes > this.replyBytes) throw new PeerSyncError('room-forbidden', 'Bot reply is over the byte budget')
    if (this.observe() < this.blockedUntil) {
      throw new PeerSyncError('room-forbidden', 'Bot reply limits were damaged and reset. Bots can reply again within an hour')
    }
    const replies = this.active(roomId, certId)
    if (replies.length >= this.repliesPerHour) {
      throw new PeerSyncError('room-forbidden', 'Bot reply rate is over the limit')
    }
    const spent = replies.reduce((sum, item) => sum + item.bytes, 0)
    if (spent + bytes > this.hourlyBytes) {
      throw new PeerSyncError('room-forbidden', 'Bot hourly byte budget is spent')
    }
  }

  /** Count one reply that passed `assert`. The file write is debounced. */
  commit(roomId: string, certId: string, bytes: number): void {
    this.assert(roomId, certId, 1, bytes)
    const at = this.observe()
    const bucket = this.bucket(roomId, certId)
    bucket.replies.push({ at, bytes })
    this.dirty = true
    if (this.flushDelayMs === 0) this.flush()
    else this.schedule()
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return
    this.prune()
    const entries = this.buckets.flatMap((bucket) => bucket.replies.map((reply) => ({
      roomId: bucket.roomId,
      certId: bucket.certId,
      at: reply.at,
      bytes: reply.bytes
    })))
    writeJsonAtomic(this.path, {
      version: 2,
      lastSeenAt: this.lastSeenAt,
      ...(this.blockedUntil > this.lastSeenAt ? { blockedUntil: this.blockedUntil } : {}),
      entries
    }, 0o600)
    this.dirty = false
  }

  private active(roomId: string, certId: string): ReplyMark[] {
    this.observe()
    this.prune()
    return this.bucket(roomId, certId).replies
  }

  private bucket(roomId: string, certId: string): Bucket {
    const found = this.buckets.find((bucket) => bucket.roomId === roomId && bucket.certId === certId)
    if (found) return found
    const created: Bucket = { roomId, certId, replies: [] }
    this.buckets.push(created)
    return created
  }

  /** Fail closed after corruption. Written at once so a restart cannot skip the wait. */
  private blockOneWindow(): void {
    this.blockedUntil = this.observe() + HOUR_MS
    this.dirty = true
    this.flush()
  }

  /** Advance the monotonic clock. A rolled-back `now` does not move `lastSeenAt` backward. */
  private observe(): number {
    const now = this.now()
    if (Number.isSafeInteger(now) && now > this.lastSeenAt) this.lastSeenAt = now
    return this.lastSeenAt
  }

  private prune(): void {
    const now = this.now()
    const horizon = Math.max(now, this.lastSeenAt)
    for (const bucket of this.buckets) {
      bucket.replies = bucket.replies.filter((reply) => reply.at > horizon - HOUR_MS || reply.at > now)
    }
    this.buckets = this.buckets.filter((bucket) => bucket.replies.length > 0)
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.flushDelayMs)
    this.timer.unref?.()
  }

  private load(): void {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      quarantineCorruptFile(this.path, error)
      this.blockOneWindow()
      return
    }
    try {
      if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
      if (raw.version === 2) {
        if (typeof raw.lastSeenAt !== 'number' || !Array.isArray(raw.entries)) {
          throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
        }
        if (raw.blockedUntil !== undefined && !Number.isSafeInteger(raw.blockedUntil)) {
          throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
        }
        this.lastSeenAt = raw.lastSeenAt
        this.blockedUntil = typeof raw.blockedUntil === 'number'
          ? Math.min(raw.blockedUntil, raw.lastSeenAt + HOUR_MS)
          : 0
        for (const item of raw.entries) this.remember(parseEntry(item))
        return
      }
      if (raw.version !== 1 || !Array.isArray(raw.buckets)) {
        throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
      }
      for (const item of raw.buckets) {
        const bucket = parseLegacy(item)
        const at = bucket.hour * HOUR_MS
        for (let index = 0; index < bucket.replies; index += 1) {
          this.remember({ roomId: bucket.roomId, certId: bucket.certId, at, bytes: index === 0 ? bucket.bytes : 0 })
        }
        if (at > this.lastSeenAt) this.lastSeenAt = at
      }
    } catch (error) {
      this.buckets = []
      this.lastSeenAt = 0
      quarantineCorruptFile(this.path, error)
      this.blockOneWindow()
    }
  }

  private remember(entry: { roomId: string; certId: string; at: number; bytes: number }): void {
    this.bucket(entry.roomId, entry.certId).replies.push({ at: entry.at, bytes: entry.bytes })
  }
}

function parseEntry(raw: unknown): { roomId: string; certId: string; at: number; bytes: number } {
  if (!isRecord(raw) || typeof raw.roomId !== 'string' || typeof raw.certId !== 'string' || typeof raw.at !== 'number' || typeof raw.bytes !== 'number') {
    throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
  }
  return { roomId: raw.roomId, certId: raw.certId, at: raw.at, bytes: raw.bytes }
}

function parseLegacy(raw: unknown): { roomId: string; certId: string; hour: number; replies: number; bytes: number } {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
  if (
    typeof raw.roomId !== 'string'
    || typeof raw.certId !== 'string'
    || typeof raw.hour !== 'number'
    || typeof raw.replies !== 'number'
    || typeof raw.bytes !== 'number'
  ) {
    throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
  }
  return { roomId: raw.roomId, certId: raw.certId, hour: raw.hour, replies: raw.replies, bytes: raw.bytes }
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
