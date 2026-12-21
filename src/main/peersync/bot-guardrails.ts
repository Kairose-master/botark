/**
 * Per-room, per-certificate limits for bot replies.
 * Counters are debounced to one atomic file write, same pattern as room transcripts.
 * A failed read refuses new replies.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'

export const BOT_HOP_LIMIT = 3
export const BOT_REPLIES_PER_HOUR = 10
export const BOT_REPLY_BYTES = 4 * 1024
export const BOT_HOURLY_BYTES = 32 * 1024
const HOUR_MS = 60 * 60 * 1000
const FILE_NAME = 'bot-guardrails.json'

interface Bucket {
  roomId: string
  certId: string
  hour: number
  replies: number
  bytes: number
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
    const bucket = this.bucket(roomId, certId, this.hour(this.now()))
    if (bucket.replies >= this.repliesPerHour) {
      throw new PeerSyncError('room-forbidden', 'Bot reply rate is over the limit')
    }
    if (bucket.bytes + bytes > this.hourlyBytes) {
      throw new PeerSyncError('room-forbidden', 'Bot hourly byte budget is spent')
    }
  }

  /** Count one reply that passed `assert`. The file write is debounced. */
  commit(roomId: string, certId: string, bytes: number): void {
    this.assert(roomId, certId, 1, bytes)
    const bucket = this.bucket(roomId, certId, this.hour(this.now()))
    bucket.replies += 1
    bucket.bytes += bytes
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
    const hour = this.hour(this.now())
    this.buckets = this.buckets.filter((bucket) => bucket.hour === hour && (bucket.replies > 0 || bucket.bytes > 0))
    writeJsonAtomic(this.path, { version: 1, buckets: this.buckets }, 0o600)
    this.dirty = false
  }

  private bucket(roomId: string, certId: string, hour: number): Bucket {
    const found = this.buckets.find((bucket) => bucket.roomId === roomId && bucket.certId === certId && bucket.hour === hour)
    if (found) return found
    const created: Bucket = { roomId, certId, hour, replies: 0, bytes: 0 }
    this.buckets.push(created)
    return created
  }

  private hour(now: number): number {
    return Math.floor(now / HOUR_MS)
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
      throw new PeerSyncError('store-corrupt', 'Bot guardrail store is unreadable', { cause: error })
    }
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.buckets)) {
      throw new PeerSyncError('store-corrupt', 'Bot guardrail store is invalid')
    }
    this.buckets = raw.buckets.map((item) => parseBucket(item))
  }
}

function parseBucket(raw: unknown): Bucket {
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
