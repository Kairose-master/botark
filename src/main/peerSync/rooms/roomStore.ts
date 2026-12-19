/**
 * Encrypted room state under userData/peer-sync/rooms/<roomId>/.
 * The roster chain is one atomic AES-GCM file. Messages are a line-level
 * AES-GCM jsonl. Both are mode 0600. Nothing here is a collaboration room.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PeerRoomBotMode, PeerTrust } from '@shared/peerSync'
import { SealedLog } from '../sealedLog'
import { readBotWire, type RoomBotWire } from './roomBots'
import { readRoster, type RoomRoster } from './roster'

const IV_BYTES = 12
const TAG_BYTES = 16

export interface RoomForwardRecord {
  origin: 'local_user' | 'remote_peer'
  tainted: true
  from: string
  id: string
  text: string
}

export interface RoomBotRecord extends RoomBotWire {
  lamport: number
}

export interface RoomMessageRecord {
  id: string
  epoch: number
  lamport: number
  from: string
  text: string
  ts: number
  receivedAt: number
  replyTo?: string
  forwardedFrom?: RoomForwardRecord
  origin: 'local_user' | 'remote_peer'
  tainted: boolean
  trust: PeerTrust
  status: 'sent' | 'read' | 'failed'
  kind?: 'human' | 'bot'
  botId?: string
  botName?: string
  botPlatform?: string
  ownerName?: string
}

export interface RoomProposal {
  id: string
  from: string
  peerId: string
  ts: number
}

export interface RoomMeta {
  lamport: number
  muted: boolean
  archived: boolean
  left: boolean
  joinedEpoch: number
  equivocation: { epoch: number; kept: string; rejected: string } | null
  seen: string[]
  proposals: RoomProposal[]
}

export interface RoomDisk {
  rosters: RoomRoster[]
  messages: RoomMessageRecord[]
  bots: RoomBotRecord[]
  meta: RoomMeta
}

function emptyMeta(): RoomMeta {
  return {
    lamport: 0,
    muted: false,
    archived: false,
    left: false,
    joinedEpoch: 1,
    equivocation: null,
    seen: [],
    proposals: []
  }
}

function sealJson(key: Uint8Array, value: unknown): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, body, tag]).toString('base64url')
}

function openJson(key: Uint8Array, payload: string): unknown {
  const raw = Buffer.from(payload.trim(), 'base64url')
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('PeerSync room file is unreadable')
  const iv = raw.subarray(0, IV_BYTES)
  const tag = raw.subarray(raw.length - TAG_BYTES)
  const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  return JSON.parse(plain) as unknown
}

function writeAtomic(path: string, payload: string): void {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      /* Windows or a filesystem without mode bits. */
    }
    renameSync(tmp, path)
    try {
      chmodSync(path, 0o600)
    } catch {
      /* best effort */
    }
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
}

function isForward(value: unknown): value is RoomForwardRecord {
  if (!value || typeof value !== 'object') return false
  const rec = value as RoomForwardRecord
  return (rec.origin === 'local_user' || rec.origin === 'remote_peer')
    && rec.tainted === true
    && typeof rec.from === 'string'
    && typeof rec.id === 'string'
    && typeof rec.text === 'string'
}

function isMessage(value: unknown): value is RoomMessageRecord {
  if (!value || typeof value !== 'object') return false
  const rec = value as RoomMessageRecord
  if (typeof rec.id !== 'string' || typeof rec.epoch !== 'number' || typeof rec.lamport !== 'number') return false
  if (typeof rec.from !== 'string' || typeof rec.text !== 'string' || typeof rec.ts !== 'number') return false
  if (typeof rec.receivedAt !== 'number') return false
  if (rec.origin !== 'local_user' && rec.origin !== 'remote_peer') return false
  if (typeof rec.tainted !== 'boolean') return false
  if (rec.trust !== 'direct' && rec.trust !== 'via_admin') return false
  if (rec.status !== 'sent' && rec.status !== 'read' && rec.status !== 'failed') return false
  if (rec.forwardedFrom !== undefined && !isForward(rec.forwardedFrom)) return false
  if (rec.kind !== undefined && rec.kind !== 'human' && rec.kind !== 'bot') return false
  return true
}

function isBotRecord(value: unknown): value is RoomBotRecord {
  if (!value || typeof value !== 'object') return false
  const rec = value as RoomBotRecord
  if (typeof rec.lamport !== 'number' || !Number.isSafeInteger(rec.lamport) || rec.lamport < 0) return false
  const wire = readBotWire(value)
  if (!wire) return false
  const mode: PeerRoomBotMode = wire.mode
  return mode === 'mention' || mode === 'all'
}

function readMeta(value: unknown): RoomMeta {
  const meta = emptyMeta()
  if (!value || typeof value !== 'object') return meta
  const rec = value as Partial<RoomMeta>
  if (typeof rec.lamport === 'number' && Number.isSafeInteger(rec.lamport) && rec.lamport >= 0) meta.lamport = rec.lamport
  meta.muted = rec.muted === true
  meta.archived = rec.archived === true
  meta.left = rec.left === true
  if (typeof rec.joinedEpoch === 'number' && Number.isSafeInteger(rec.joinedEpoch) && rec.joinedEpoch >= 1) {
    meta.joinedEpoch = rec.joinedEpoch
  }
  if (rec.equivocation && typeof rec.equivocation === 'object') {
    const eq = rec.equivocation
    if (typeof eq.epoch === 'number' && typeof eq.kept === 'string' && typeof eq.rejected === 'string') {
      meta.equivocation = { epoch: eq.epoch, kept: eq.kept, rejected: eq.rejected }
    }
  }
  if (Array.isArray(rec.seen)) meta.seen = rec.seen.filter((id): id is string => typeof id === 'string').slice(-10_000)
  if (Array.isArray(rec.proposals)) {
    meta.proposals = rec.proposals.filter((item): item is RoomProposal => {
      if (!item || typeof item !== 'object') return false
      const row = item as RoomProposal
      return typeof row.id === 'string' && typeof row.from === 'string' && typeof row.peerId === 'string' && typeof row.ts === 'number'
    }).slice(-64)
  }
  return meta
}

export class RoomStore {
  constructor(
    private readonly root: string,
    private readonly key: Uint8Array
  ) {
    if (key.length !== 32) throw new Error('PeerSync room key must be 32 bytes')
  }

  listIds(): string[] {
    try {
      return readdirSync(this.root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[A-Z2-7]{26}$/.test(entry.name))
        .map((entry) => entry.name)
        .sort()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  load(roomId: string): RoomDisk {
    const dir = this.dir(roomId)
    return {
      rosters: this.readRosters(join(dir, 'rosters.json')),
      messages: this.readMessages(join(dir, 'messages.jsonl')),
      bots: this.readBots(join(dir, 'bots.json')),
      meta: this.readMetaFile(join(dir, 'meta.json'))
    }
  }

  save(roomId: string, disk: RoomDisk): void {
    const dir = this.dir(roomId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeAtomic(join(dir, 'rosters.json'), sealJson(this.key, disk.rosters))
    writeAtomic(join(dir, 'meta.json'), sealJson(this.key, disk.meta))
    writeAtomic(join(dir, 'bots.json'), sealJson(this.key, disk.bots))
    const log = new SealedLog(join(dir, 'messages.jsonl'), this.key)
    log.write(disk.messages.map((message) => JSON.stringify(message)))
  }

  private dir(roomId: string): string {
    if (!/^[A-Z2-7]{26}$/.test(roomId)) throw new Error('Room id is invalid')
    return join(this.root, roomId)
  }

  private readRosters(path: string): RoomRoster[] {
    let payload = ''
    try {
      payload = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    if (!payload.trim()) return []
    const parsed = openJson(this.key, payload)
    if (!Array.isArray(parsed)) return []
    const out: RoomRoster[] = []
    for (const item of parsed) {
      const roster = readRoster(item)
      if (roster) out.push(roster)
    }
    return out
  }

  private readMetaFile(path: string): RoomMeta {
    try {
      const payload = readFileSync(path, 'utf8')
      if (!payload.trim()) return emptyMeta()
      return readMeta(openJson(this.key, payload))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyMeta()
      throw error
    }
  }

  private readBots(path: string): RoomBotRecord[] {
    try {
      const payload = readFileSync(path, 'utf8')
      if (!payload.trim()) return []
      const parsed = openJson(this.key, payload)
      if (!Array.isArray(parsed)) return []
      return parsed.filter(isBotRecord)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private readMessages(path: string): RoomMessageRecord[] {
    const log = new SealedLog(path, this.key)
    const out: RoomMessageRecord[] = []
    for (const line of log.read()) {
      try {
        const parsed = JSON.parse(line) as unknown
        if (isMessage(parsed)) out.push(parsed)
      } catch {
        /* Skip a corrupt line. The rest of the log still opens. */
      }
    }
    return out
  }
}
