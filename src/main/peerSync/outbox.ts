/**
 * Unacked human envelopes. Retries reuse the same envelope id. Entries older
 * than 7 days become `failed` until someone retries them by hand.
 */
import type { DmStatus, PeerEnvelope } from '@shared/peerSync'
import { SealedLog } from './sealedLog'

export interface OutboxItem {
  id: string
  peerId: string
  envelope: PeerEnvelope
  status: DmStatus
  queuedAt: number
  sentAt?: number
}

const STATUSES = new Set<DmStatus>(['queued', 'sent', 'delivered', 'read', 'failed'])

export function advanceStatus(current: DmStatus, next: DmStatus): DmStatus {
  if (current === next) return current
  if (next === 'failed') {
    if (current === 'delivered' || current === 'read') return current
    return 'failed'
  }
  if (current === 'failed') return current
  const rank: Record<Exclude<DmStatus, 'failed'>, number> = {
    queued: 0,
    sent: 1,
    delivered: 2,
    read: 3
  }
  return rank[next] > rank[current] ? next : current
}

function isItem(value: unknown): value is OutboxItem {
  if (!value || typeof value !== 'object') return false
  const rec = value as OutboxItem
  return typeof rec.id === 'string'
    && typeof rec.peerId === 'string'
    && STATUSES.has(rec.status)
    && typeof rec.queuedAt === 'number'
    && !!rec.envelope
    && rec.envelope.v === 1
    && rec.envelope.id === rec.id
}

export class Outbox {
  items: OutboxItem[] = []

  constructor(private readonly file: SealedLog) {}

  load(): void {
    const items: OutboxItem[] = []
    for (const line of this.file.read()) {
      try {
        const parsed = JSON.parse(line) as unknown
        if (isItem(parsed)) items.push(parsed)
      } catch {
        /* skip */
      }
    }
    this.items = items
  }

  enqueue(item: OutboxItem): OutboxItem {
    const existing = this.items.find((row) => row.id === item.id)
    if (existing) return existing
    this.items.push(item)
    this.flush()
    return item
  }

  get(id: string): OutboxItem | undefined {
    return this.items.find((row) => row.id === id)
  }

  mark(id: string, status: DmStatus, now?: number): OutboxItem | undefined {
    const item = this.get(id)
    if (!item) return undefined
    const next = status === 'queued' && item.status === 'failed' ? 'queued' : advanceStatus(item.status, status)
    if (next === item.status && status !== 'sent') return item
    item.status = next
    if (next === 'sent' && now !== undefined) item.sentAt = now
    if (next === 'queued') item.sentAt = undefined
    this.flush()
    return item
  }

  /** Queued messages, and sent messages whose ack is older than `ackAfterMs`. */
  due(now: number, ackAfterMs: number): OutboxItem[] {
    return this.items.filter((item) => {
      if (item.status === 'queued') return true
      if (item.status !== 'sent') return false
      const sentAt = item.sentAt ?? item.queuedAt
      return now - sentAt >= ackAfterMs
    })
  }

  /** Move unacked entries older than `ttlMs` to `failed`. Returns those ids. */
  expire(now: number, ttlMs: number): string[] {
    const failed: string[] = []
    for (const item of this.items) {
      if (item.status !== 'queued' && item.status !== 'sent') continue
      if (now - item.queuedAt < ttlMs) continue
      item.status = 'failed'
      failed.push(item.id)
    }
    if (failed.length) this.flush()
    return failed
  }

  /** Manual retry. The envelope id does not change. The 7-day clock restarts. */
  retry(id: string, now: number): OutboxItem | null {
    const item = this.get(id)
    if (!item) return null
    if (item.status === 'delivered' || item.status === 'read') return item
    item.status = 'queued'
    item.queuedAt = now
    item.sentAt = undefined
    this.flush()
    return item
  }

  private flush(): void {
    this.file.write(this.items.map((item) => JSON.stringify(item)))
  }
}
