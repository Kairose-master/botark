/**
 * Per-peer human DM log. Inbound rows are forced to origin `remote_peer`
 * and `tainted: true`. The sender cannot clear that flag.
 */
import { join } from 'node:path'
import type { DmDirection, DmOrigin, DmStatus, PeerDmView } from '@shared/peerSync'
import { SealedLog } from './sealedLog'
import { advanceStatus } from './outbox'

const PEER_ID = /^[A-Z2-7]{26}$/

export interface DmRecord {
  id: string
  peerId: string
  direction: DmDirection
  origin: DmOrigin
  tainted: boolean
  text: string
  ts: number
  receivedAt: number
  status: DmStatus
}

function isRecord(value: unknown): value is DmRecord {
  if (!value || typeof value !== 'object') return false
  const rec = value as DmRecord
  return typeof rec.id === 'string'
    && typeof rec.peerId === 'string'
    && (rec.direction === 'in' || rec.direction === 'out')
    && (rec.origin === 'local_user' || rec.origin === 'remote_peer')
    && typeof rec.tainted === 'boolean'
    && typeof rec.text === 'string'
    && typeof rec.ts === 'number'
    && typeof rec.receivedAt === 'number'
    && (rec.status === 'queued' || rec.status === 'sent' || rec.status === 'delivered' || rec.status === 'read' || rec.status === 'failed')
}

export function inboundRecord(peerId: string, id: string, text: string, ts: number, receivedAt: number): DmRecord {
  return {
    id,
    peerId,
    direction: 'in',
    origin: 'remote_peer',
    tainted: true,
    text,
    ts,
    receivedAt,
    status: 'delivered'
  }
}

export function toDmView(record: DmRecord): PeerDmView {
  return {
    id: record.id,
    peerId: record.peerId,
    direction: record.direction,
    origin: record.origin,
    tainted: record.tainted,
    text: record.text,
    ts: record.ts,
    receivedAt: record.receivedAt,
    status: record.status
  }
}

export class DmStore {
  private readonly cache = new Map<string, DmRecord[]>()

  constructor(
    private readonly directory: string,
    private readonly key: Uint8Array
  ) {}

  list(peerId: string): DmRecord[] {
    return this.load(peerId).map((row) => ({ ...row }))
  }

  get(id: string): DmRecord | null {
    for (const rows of this.cache.values()) {
      const found = rows.find((row) => row.id === id)
      if (found) return { ...found }
    }
    return null
  }

  append(record: DmRecord): DmRecord {
    const stored = record.direction === 'in'
      ? inboundRecord(record.peerId, record.id, record.text, record.ts, record.receivedAt)
      : { ...record, origin: 'local_user' as const, tainted: false }
    const rows = this.load(stored.peerId)
    if (rows.some((row) => row.id === stored.id)) return { ...rows.find((row) => row.id === stored.id)! }
    rows.push(stored)
    this.write(stored.peerId, rows)
    return { ...stored }
  }

  /** Apply a forward status transition. Inbound tainted/origin stay fixed. */
  update(peerId: string, id: string, status: DmStatus): DmRecord | null {
    const rows = this.load(peerId)
    const row = rows.find((item) => item.id === id)
    if (!row) return null
    const next = status === 'queued' && row.status === 'failed' ? 'queued' : advanceStatus(row.status, status)
    if (next !== row.status) {
      row.status = next
      if (row.direction === 'in') {
        row.origin = 'remote_peer'
        row.tainted = true
      }
      this.write(peerId, rows)
    }
    return { ...row }
  }

  unreadInbound(peerId: string): string[] {
    return this.load(peerId)
      .filter((row) => row.direction === 'in' && row.status !== 'read' && row.status !== 'failed')
      .map((row) => row.id)
  }

  private load(peerId: string): DmRecord[] {
    const cached = this.cache.get(peerId)
    if (cached) return cached
    if (!PEER_ID.test(peerId)) throw new Error('peerId is invalid')
    const rows: DmRecord[] = []
    for (const line of new SealedLog(this.path(peerId), this.key).read()) {
      try {
        const parsed = JSON.parse(line) as unknown
        if (isRecord(parsed) && parsed.peerId === peerId) {
          if (parsed.direction === 'in') {
            parsed.origin = 'remote_peer'
            parsed.tainted = true
          }
          rows.push(parsed)
        }
      } catch {
        /* skip a damaged line */
      }
    }
    this.cache.set(peerId, rows)
    return rows
  }

  private write(peerId: string, rows: DmRecord[]): void {
    new SealedLog(this.path(peerId), this.key).write(rows.map((row) => JSON.stringify(row)))
  }

  private path(peerId: string): string {
    return join(this.directory, 'dm', `${peerId}.jsonl`)
  }
}
