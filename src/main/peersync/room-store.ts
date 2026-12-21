/**
 * Room rosters and transcripts under `userData/peer-sync/rooms/`.
 * Writes are atomic and mode 0600. This directory is not collaboration
 * rooms and not mobile sync.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import {
  hashRoster,
  verifyRosterSignature,
  type RoomBot,
  type RoomMember,
  type RoomRoster
} from './room'

const SEEN_MAX = 8192
const MESSAGE_MAX = 2000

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
  muted: boolean
  archived: boolean
  left: boolean
  conflict: StoredConflict | null
  epochs: StoredEpoch[]
  messages: StoredRoomMessage[]
}

export class RoomStore {
  private readonly dir: string
  private readonly seenPath: string
  private readonly rooms = new Map<string, StoredRoom>()
  private seen: string[] = []

  constructor(directory: string) {
    this.dir = join(directory, 'rooms')
    this.seenPath = join(this.dir, 'seen.json')
    this.loadSeen()
    this.loadRooms()
  }

  list(): StoredRoom[] {
    return [...this.rooms.values()].map((room) => clone(room))
  }

  get(roomId: string): StoredRoom | null {
    const room = this.rooms.get(roomId)
    return room ? clone(room) : null
  }

  hasSeen(id: string): boolean {
    return this.seen.includes(id)
  }

  /** Transcript file first, then the seen-id file, so a crash cannot mark an id without its row. */
  save(room: StoredRoom, seenId?: string): void {
    const copy = clone(room)
    assertRoom(copy)
    if (seenId && this.seen.includes(seenId)) {
      writeJsonAtomic(roomPath(this.dir, copy.roomId), { version: 1, room: copy }, 0o600)
      this.rooms.set(copy.roomId, copy)
      return
    }
    writeJsonAtomic(roomPath(this.dir, copy.roomId), { version: 1, room: copy }, 0o600)
    this.rooms.set(copy.roomId, copy)
    if (!seenId) return
    this.seen.push(seenId)
    if (this.seen.length > SEEN_MAX) this.seen.splice(0, this.seen.length - SEEN_MAX)
    this.persistSeen()
  }

  private persistSeen(): void {
    writeJsonAtomic(this.seenPath, { version: 1, ids: [...this.seen] }, 0o600)
  }

  private loadSeen(): void {
    const raw = readJson(this.seenPath)
    if (raw === null) return
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.ids) || raw.ids.some((id) => typeof id !== 'string')) {
      throw new PeerSyncError('store-corrupt', 'PeerSync room seen-id file is invalid')
    }
    this.seen = [...raw.ids]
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
      const room = readRoom(join(this.dir, name), roomId)
      this.rooms.set(roomId, room)
      for (const message of room.messages) {
        if (!this.seen.includes(message.id)) this.seen.push(message.id)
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
    muted: raw.muted,
    archived: raw.archived,
    left: raw.left,
    conflict: parseConflict(raw.conflict),
    epochs,
    messages
  }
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
  const allowed = ['roomId', 'title', 'epoch', 'prevHash', 'members', 'bots']
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  if (raw.roomId !== roomId || typeof raw.title !== 'string' || typeof raw.epoch !== 'number' || typeof raw.prevHash !== 'string' || !Array.isArray(raw.members) || !Array.isArray(raw.bots)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room roster is invalid')
  }
  return {
    roomId,
    title: raw.title,
    epoch: raw.epoch,
    prevHash: raw.prevHash,
    members: raw.members.map((member) => parseMember(member)),
    bots: raw.bots.map((bot) => parseBot(bot))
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
  if (Object.hasOwn(raw, 'sessionId') || Object.hasOwn(raw, 'hermesSessionKey') || Object.hasOwn(raw, 'accountId')) {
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
  return {
    id: raw.id,
    roomId,
    epoch: raw.epoch,
    lamport: raw.lamport,
    from: raw.from,
    body: raw.body,
    at: raw.at,
    direction: raw.direction
  }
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
  if (epochs.some((epoch, index) => epochs.findIndex((item) => item.epoch === epoch.epoch) !== index)) {
    throw new PeerSyncError('store-corrupt', 'PeerSync room epoch is duplicated')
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

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
