/**
 * Room rosters and transcripts under `userData/peer-sync/rooms/`.
 * Writes are atomic and mode 0600. This directory is not collaboration
 * rooms and not mobile sync.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { quarantineCorruptFile } from './quarantine'
import {
  hashRoster,
  verifyRosterSignature,
  type RoomBot,
  type RoomMember,
  type RoomRoster
} from './room'

const SEEN_MAX = 8192
const MESSAGE_MAX = 2000
/** IPC tail. Matches the DM transcript window. */
export const VIEW_MAX = 200
const FLUSH_MS = 50

export interface StoredEpoch {
  epoch: number
  prevHash: string
  hash: string
  sig: string
  signerPeerId: string
  signerSignPub: string
  roster: RoomRoster
}

export interface StoredRoomMessage {
  id: string
  roomId: string
  epoch: number
  lamport: number
  from: string
  body: string
  at: number
  direction: 'in' | 'out'
  certId?: string
  hop?: number
  botName?: string
}

export interface StoredConflict {
  epoch: number
  keptHash: string
  otherHash: string
  at: number
}

export interface StoredRoom {
  roomId: string
  anchorEpoch: number
  joinedEpoch: number
  lamport: number
  /** Bot hops since the last human message. Survives transcript eviction. Absent on older files. */
  botHop?: number
  muted: boolean
  archived: boolean
  left: boolean
  conflict: StoredConflict | null
  /** Highest roster epoch this member has ACKed. Absent until the first ack. */
  rosterAck: Record<string, number>
  epochs: StoredEpoch[]
  messages: StoredRoomMessage[]
}

export interface RoomStoreOptions {
  /** Debounce for message rows. Roster and conflict writes flush immediately. */
  flushDelayMs?: number
  onDurable?: () => void
}

export class RoomStore {
  private readonly dir: string
  private readonly seenPath: string
  private readonly flushDelayMs: number
  private readonly onDurable?: () => void
  private readonly rooms = new Map<string, StoredRoom>()
  private seen = new Set<string>()
  private seenOrder: string[] = []
  private readonly dirty = new Set<string>()
  private readonly pendingIds = new Set<string>()
  private seenDirty = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(directory: string, options?: RoomStoreOptions) {
    this.dir = join(directory, 'rooms')
    this.seenPath = join(this.dir, 'seen.json')
    this.flushDelayMs = options?.flushDelayMs ?? FLUSH_MS
    this.onDurable = options?.onDurable
    this.loadSeen()
    this.loadRooms()
  }

  /** Live rooms. Callers mutate them and then `save` or `noteMessage`. */
  list(): StoredRoom[] {
    return [...this.rooms.values()]
  }

  get(roomId: string): StoredRoom | null {
    return this.rooms.get(roomId) ?? null
  }

  hasSeen(id: string): boolean {
    return this.seen.has(id)
  }

  isPending(id: string): boolean {
    return this.pendingIds.has(id)
  }

  /**
   * Roster, membership, and conflict updates. Written before the call returns
   * so an ACK cannot outrun the checkpoint.
   */
  save(room: StoredRoom, seenId?: string): void {
    this.keep(room, seenId, true)
  }

  /** Chat row. The transcript file and seen ids are written by the next flush. */
  noteMessage(room: StoredRoom, seenId: string): void {
    this.keep(room, seenId, false)
  }

  /** Write dirty rooms, then seen ids. `stop()` calls this. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const rooms = [...this.dirty]
    const writeSeen = this.seenDirty
    if (rooms.length === 0 && !writeSeen) {
      this.onDurable?.()
      return
    }
    for (const roomId of rooms) {
      const room = this.rooms.get(roomId)
      if (room) writeJsonAtomic(roomPath(this.dir, roomId), { version: 1, room }, 0o600)
    }
    this.dirty.clear()
    if (writeSeen) {
      this.persistSeen()
      this.seenDirty = false
    }
    this.pendingIds.clear()
    this.onDurable?.()
  }

  private keep(room: StoredRoom, seenId: string | undefined, critical: boolean): void {
    if (!room.rosterAck) room.rosterAck = {}
    assertRoom(room)
    this.rooms.set(room.roomId, room)
    this.dirty.add(room.roomId)
    if (seenId && !this.seen.has(seenId)) {
      this.seen.add(seenId)
      this.seenOrder.push(seenId)
      if (this.seenOrder.length > SEEN_MAX) {
        const dropped = this.seenOrder.splice(0, this.seenOrder.length - SEEN_MAX)
        for (const id of dropped) this.seen.delete(id)
      }
      this.seenDirty = true
      if (!critical) this.pendingIds.add(seenId)
    }
    if (critical || this.flushDelayMs === 0) this.flush()
    else this.schedule()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.flushDelayMs)
    this.timer.unref?.()
  }

  private persistSeen(): void {
    writeJsonAtomic(this.seenPath, { version: 1, ids: [...this.seenOrder] }, 0o600)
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
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.ids) || raw.ids.some((id) => typeof id !== 'string')) {
      quarantineCorruptFile(this.seenPath, null)
      return
    }
    this.seenOrder = [...raw.ids]
    this.seen = new Set(this.seenOrder)
  }

  private loadRooms(): void {
    let names: string[] = []
    try {
      names = readdirSync(this.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new PeerSyncError('store-corrupt', 'PeerSync rooms are unreadable', { cause: error })
    }
    for (const name of names) {
      if (name === 'seen.json' || !name.endsWith('.json')) continue
      const roomId = name.slice(0, -'.json'.length)
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) continue
      const path = join(this.dir, name)
      let room: StoredRoom
      try {
        room = readRoom(path, roomId)
      } catch (error) {
        quarantineCorruptFile(path, error)
        continue
      }
      if (!room.rosterAck) room.rosterAck = {}
      this.rooms.set(roomId, room)
      for (const message of room.messages) {
        if (this.seen.has(message.id)) continue
        this.seen.add(message.id)
        this.seenOrder.push(message.id)
      }
    }
  }
}

function roomPath(dir: string, roomId: string): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) {
    throw new PeerSyncError('room-invalid', 'Room id is invalid')
  }
  return join(dir, `${roomId}.json`)
}

function readRoom(path: string, roomId: string): StoredRoom {
  const raw = readJson(path)
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.room)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  }
  const room = parseRoom(raw.room, roomId)
  assertRoom(room)
  return room
}

function parseRoom(raw: Record<string, unknown>, roomId: string): StoredRoom {
  if (raw.roomId !== roomId) throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  if (!Array.isArray(raw.epochs) || raw.epochs.length === 0) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  }
  const epochs = raw.epochs.map((epoch) => parseEpoch(epoch, roomId))
  const messages = Array.isArray(raw.messages) ? raw.messages.map((message) => parseMessage(message, roomId)) : null
  if (!messages) throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  if (
    typeof raw.anchorEpoch !== 'number'
    || typeof raw.joinedEpoch !== 'number'
    || typeof raw.lamport !== 'number'
    || typeof raw.muted !== 'boolean'
    || typeof raw.archived !== 'boolean'
    || typeof raw.left !== 'boolean'
  ) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is invalid')
  }
  return {
    roomId,
    anchorEpoch: raw.anchorEpoch,
    joinedEpoch: raw.joinedEpoch,
    lamport: raw.lamport,
    botHop: parseBotHop(raw.botHop, messages),
    muted: raw.muted,
    archived: raw.archived,
    left: raw.left,
    conflict: parseConflict(raw.conflict),
    rosterAck: parseRosterAck(raw.rosterAck),
    epochs,
    messages
  }
}

function parseRosterAck(raw: unknown): Record<string, number> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room ack map is invalid')
  const acks: Record<string, number> = {}
  for (const [peerId, epoch] of Object.entries(raw)) {
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) {
      throw new PeerSyncError('store-corrupt', 'PeerSync room ack map is invalid')
    }
    acks[peerId] = epoch
  }
  return acks
}

function parseEpoch(raw: unknown, roomId: string): StoredEpoch {
  if (!isRecord(raw) || !isRecord(raw.roster)) throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  const keys = Object.keys(raw)
  const allowed = ['epoch', 'prevHash', 'hash', 'sig', 'signerPeerId', 'signerSignPub', 'roster']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  }
  if (typeof raw.epoch !== 'number' || typeof raw.prevHash !== 'string' || typeof raw.hash !== 'string' || typeof raw.sig !== 'string' || typeof raw.signerPeerId !== 'string' || typeof raw.signerSignPub !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  }
  const roster = parseRoster(raw.roster, roomId)
  if (roster.epoch !== raw.epoch || roster.prevHash !== raw.prevHash) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is invalid')
  }
  if (raw.hash !== hashRoster(roster)) throw new PeerSyncError('store-corrupt', 'PeerSync room roster hash does not match')
  if (!verifyRosterSignature(raw.signerSignPub, roster, raw.sig)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster signature does not match')
  }
  return {
    epoch: raw.epoch,
    prevHash: raw.prevHash,
    hash: raw.hash,
    sig: raw.sig,
    signerPeerId: raw.signerPeerId,
    signerSignPub: raw.signerSignPub,
    roster
  }
}

function parseRoster(raw: Record<string, unknown>, roomId: string): RoomRoster {
  const keys = Object.keys(raw)
  const allowed = ['roomId', 'title', 'epoch', 'prevHash', 'members', 'bots', 'revokedCertIds']
  const required = ['roomId', 'title', 'epoch', 'prevHash', 'members', 'bots']
  if (keys.some((key) => !allowed.includes(key)) || required.some((key) => !keys.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  if (raw.roomId !== roomId || typeof raw.title !== 'string' || typeof raw.epoch !== 'number' || typeof raw.prevHash !== 'string' || !Array.isArray(raw.members) || !Array.isArray(raw.bots)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  const revoked = raw.revokedCertIds === undefined ? undefined : parseRevokedIds(raw.revokedCertIds)
  return {
    roomId,
    title: raw.title,
    epoch: raw.epoch,
    prevHash: raw.prevHash,
    members: raw.members.map((member) => parseMember(member)),
    bots: raw.bots.map((bot) => parseBot(bot)),
    ...(revoked && revoked.length > 0 ? { revokedCertIds: revoked } : {})
  }
}

function parseMember(raw: unknown): RoomMember {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room member is invalid')
  const keys = Object.keys(raw)
  const allowed = ['peerId', 'role', 'joinedEpoch', 'signPub']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room member is invalid')
  }
  if (typeof raw.peerId !== 'string' || (raw.role !== 'admin' && raw.role !== 'member') || typeof raw.joinedEpoch !== 'number' || typeof raw.signPub !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room member is invalid')
  }
  return { peerId: raw.peerId, role: raw.role, joinedEpoch: raw.joinedEpoch, signPub: raw.signPub }
}

function parseBot(raw: unknown): RoomBot {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room bot is invalid')
  if (Object.hasOwn(raw, 'sessionId') || Object.hasOwn(raw, 'hermesSessionKey') || Object.hasOwn(raw, 'accountId') || Object.hasOwn(raw, 'botId')) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot carries a forbidden field')
  }
  const keys = Object.keys(raw)
  const allowed = ['botRef', 'ownerPeerId', 'displayName', 'certId']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot is invalid')
  }
  if (typeof raw.botRef !== 'string' || typeof raw.ownerPeerId !== 'string' || typeof raw.displayName !== 'string' || typeof raw.certId !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot is invalid')
  }
  return { botRef: raw.botRef, ownerPeerId: raw.ownerPeerId, displayName: raw.displayName, certId: raw.certId }
}

function parseMessage(raw: unknown, roomId: string): StoredRoomMessage {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  if (
    typeof raw.id !== 'string'
    || raw.roomId !== roomId
    || typeof raw.epoch !== 'number'
    || typeof raw.lamport !== 'number'
    || typeof raw.from !== 'string'
    || typeof raw.body !== 'string'
    || typeof raw.at !== 'number'
    || (raw.direction !== 'in' && raw.direction !== 'out')
  ) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  if (raw.certId !== undefined && typeof raw.certId !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  if (raw.hop !== undefined && (typeof raw.hop !== 'number' || !Number.isSafeInteger(raw.hop))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  if (raw.botName !== undefined && typeof raw.botName !== 'string') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room transcript is invalid')
  }
  return {
    id: raw.id,
    roomId,
    epoch: raw.epoch,
    lamport: raw.lamport,
    from: raw.from,
    body: raw.body,
    at: raw.at,
    direction: raw.direction,
    ...(typeof raw.certId === 'string' ? { certId: raw.certId } : {}),
    ...(typeof raw.hop === 'number' ? { hop: raw.hop } : {}),
    ...(typeof raw.botName === 'string' ? { botName: raw.botName } : {})
  }
}

function parseBotHop(raw: unknown, messages: StoredRoomMessage[]): number {
  if (raw !== undefined && (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room bot hop is invalid')
  }
  if (typeof raw === 'number') return raw
  let hop = 0
  for (const message of messages) {
    hop = message.hop === undefined ? 0 : Math.max(hop, message.hop)
  }
  return hop
}

function parseRevokedIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  return [...raw]
}

function parseConflict(raw: unknown): StoredConflict | null {
  if (raw === null) return null
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'PeerSync room conflict is invalid')
  const keys = Object.keys(raw)
  const allowed = ['epoch', 'keptHash', 'otherHash', 'at']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room conflict is invalid')
  }
  if (typeof raw.epoch !== 'number' || typeof raw.keptHash !== 'string' || typeof raw.otherHash !== 'string' || typeof raw.at !== 'number') {
    throw new PeerSyncError('store-corrupt', 'PeerSync room conflict is invalid')
  }
  return { epoch: raw.epoch, keptHash: raw.keptHash, otherHash: raw.otherHash, at: raw.at }
}

function assertRoom(room: StoredRoom): void {
  if (room.messages.length > MESSAGE_MAX) room.messages.splice(0, room.messages.length - MESSAGE_MAX)
  const epochs = [...room.epochs].sort((a, b) => a.epoch - b.epoch)
  const seenEpochs = new Set<number>()
  for (const epoch of epochs) {
    if (seenEpochs.has(epoch.epoch)) {
      throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is duplicated')
    }
    seenEpochs.add(epoch.epoch)
  }
  room.epochs = epochs
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new PeerSyncError('store-corrupt', 'PeerSync room file is unreadable', { cause: error })
  }
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
