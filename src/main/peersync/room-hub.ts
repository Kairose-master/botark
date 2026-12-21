/**
 * Group-room policy on top of the existing 1:1 sessions.
 * Remote bodies enter through `ingestRemoteRoomText` and are stored here.
 * Nothing in this module calls collaboration-room code.
 */
import { randomBytes, type KeyObject } from 'node:crypto'
import { hasLoneSurrogate, type PeerFrame } from './envelope'
import type { PeerRoomMessageView, PeerRoomView } from '@shared/peerSync'
import { PeerSyncError } from './errors'
import { RoomStore, type StoredEpoch, type StoredRoom } from './room-store'
import {
  ROOM_PARTICIPANT_CAP,
  ZERO_PREV_HASH,
  adminOf,
  assertPinnedMemberKeys,
  assertPrevHash,
  assertRosterSuccession,
  compareRoomOrder,
  hashRoster,
  lamportAllowed,
  normalizeRoomTitle,
  participantCount,
  signRoomLeave,
  signRoomMessage,
  signRoster,
  verifyRoomLeave,
  verifyRoomMessage,
  verifyRosterSignature,
  type RoomMember,
  type RoomRoster
} from './room'
import { displayRemoteRoomText } from './taint'

export interface RoomIo {
  selfId: string
  signPub: string
  signingKey: () => KeyObject
  now: () => number
  pinnedSignPub: (peerId: string) => string | null
  isRevoked: (peerId: string) => boolean
  /** Paired, accepted, and not the local profile. */
  isDeliverable: (peerId: string) => boolean
  supportsRooms: (peerId: string) => boolean
  label: (peerId: string) => string | null
  enqueue: (peerId: string, frame: PeerFrame) => void
}

export interface RoomIngest {
  /**
   * `applied` was stored or already handled. `permanent` will never become
   * valid, so the sender must stop retrying. `retry` is a transient local
   * failure and is the only result that leaves the outbox copy in place.
   */
  disposition: 'applied' | 'permanent' | 'retry'
}

const APPLIED: RoomIngest = { disposition: 'applied' }
const PERMANENT: RoomIngest = { disposition: 'permanent' }

export class RoomHub {
  private readonly store: RoomStore

  constructor(directory: string, private readonly io: RoomIo) {
    this.store = new RoomStore(directory)
  }

  snapshot(): { rooms: PeerRoomView[]; transcripts: Record<string, PeerRoomMessageView[]> } {
    const rooms: PeerRoomView[] = []
    const transcripts: Record<string, PeerRoomMessageView[]> = {}
    for (const room of this.store.list()) {
      const current = currentEpoch(room)
      const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
      const admin = adminOf(current.roster)
      rooms.push({
        roomId: room.roomId,
        title: current.roster.title,
        epoch: current.epoch,
        joinedEpoch: room.joinedEpoch,
        role: self?.role ?? 'member',
        muted: room.muted,
        archived: room.archived,
        left: room.left || !self,
        adminRevoked: this.io.isRevoked(admin.peerId),
        conflict: room.conflict ? { epoch: room.conflict.epoch } : null,
        members: current.roster.members.map((member) => ({
          peerId: member.peerId,
          role: member.role,
          joinedEpoch: member.joinedEpoch,
          label: this.io.label(member.peerId),
          linked: member.peerId === this.io.selfId || this.canDeliver(member.peerId)
        })),
        bots: current.roster.bots.map((bot) => ({
          botRef: bot.botRef,
          ownerPeerId: bot.ownerPeerId,
          displayName: bot.displayName,
          certId: bot.certId
        }))
      })
      transcripts[room.roomId] = [...room.messages].sort(compareRoomOrder).map((message) => ({
        id: message.id,
        roomId: message.roomId,
        epoch: message.epoch,
        lamport: message.lamport,
        from: message.from,
        body: message.body,
        at: message.at,
        direction: message.direction
      }))
    }
    rooms.sort((a, b) => compareText(a.title, b.title) || compareText(a.roomId, b.roomId))
    return { rooms, transcripts }
  }

  create(title: string): string {
    const roster: RoomRoster = {
      roomId: newId(),
      title: normalizeRoomTitle(title),
      epoch: 1,
      prevHash: ZERO_PREV_HASH,
      members: [{
        peerId: this.io.selfId,
        role: 'admin',
        joinedEpoch: 1,
        signPub: this.io.signPub
      }],
      bots: []
    }
    assertPrevHash(roster, null)
    const sig = signRoster(this.io.signingKey(), roster)
    const epoch = sealEpoch(roster, sig, this.io.selfId, this.io.signPub)
    this.store.save({
      roomId: roster.roomId,
      anchorEpoch: 1,
      joinedEpoch: 1,
      lamport: 0,
      muted: false,
      archived: false,
      left: false,
      conflict: null,
      epochs: [epoch],
      messages: []
    })
    return roster.roomId
  }

  addMember(roomId: string, peerId: string): void {
    const room = this.requireAdmin(roomId)
    const current = currentEpoch(room).roster
    if (current.members.some((member) => member.peerId === peerId)) {
      throw new PeerSyncError('room-invalid', 'That desktop is already in the room')
    }
    if (this.io.isRevoked(peerId) || !this.io.isDeliverable(peerId) || !this.io.supportsRooms(peerId)) {
      throw new PeerSyncError('room-forbidden', 'That desktop cannot be added to the room')
    }
    const signPub = this.io.pinnedSignPub(peerId)
    if (!signPub) throw new PeerSyncError('room-forbidden', 'That desktop has no pinned signing key')
    if (participantCount(current) + 1 > ROOM_PARTICIPANT_CAP) {
      throw new PeerSyncError('room-full', 'Room roster is over the participant cap')
    }
    const next = this.succeed(current, {
      ...current,
      title: current.title,
      members: [...current.members, { peerId, role: 'member', joinedEpoch: current.epoch + 1, signPub }],
      bots: current.bots
    })
    this.fanoutRoster(next, [peerId])
  }

  rename(roomId: string, title: string): void {
    const room = this.requireAdmin(roomId)
    const current = currentEpoch(room).roster
    const next = this.succeed(current, { ...current, title: normalizeRoomTitle(title) })
    this.fanoutRoster(next)
  }

  leave(roomId: string): void {
    const room = this.requireRoom(roomId)
    const current = currentEpoch(room).roster
    const self = current.members.find((member) => member.peerId === this.io.selfId)
    if (!self || room.left) {
      room.left = true
      this.store.save(room)
      return
    }
    if (self.role !== 'admin') {
      room.left = true
      this.store.save(room)
      const admin = adminOf(current)
      const id = newId()
      const leave = { roomId, epoch: current.epoch, from: this.io.selfId, id }
      const frame: PeerFrame = {
        v: 1,
        type: 'room.leave',
        ...leave,
        sig: signRoomLeave(this.io.signingKey(), leave)
      }
      // Best-effort. A paired admin who is offline keeps the frame in the outbox
      // until the Noise session returns. A full outbox does not undo the local leave.
      if (!this.io.isRevoked(admin.peerId)) this.tryEnqueue(admin.peerId, frame)
      return
    }
    const remaining = current.members.filter((member) => member.peerId !== this.io.selfId)
    room.left = true
    if (remaining.length === 0) {
      this.store.save(room)
      return
    }
    // Reachable members first, then the smallest peer id. The same inputs always
    // elect the same successor. Members this desktop cannot reach are warned in the UI.
    const successor = chooseSuccessor(remaining, (peerId) => this.canDeliver(peerId))
    const next = this.succeed(current, {
      ...current,
      members: remaining.map((member) => member.peerId === successor.peerId ? { ...member, role: 'admin' } : member)
    })
    this.fanoutRoster(next)
    const left = this.store.get(roomId)
    if (left) {
      left.left = true
      this.store.save(left)
    }
  }

  setMuted(roomId: string, muted: boolean): void {
    const room = this.requireRoom(roomId)
    room.muted = muted
    this.store.save(room)
  }

  setArchived(roomId: string, archived: boolean): void {
    const room = this.requireRoom(roomId)
    room.archived = archived
    this.store.save(room)
  }

  send(roomId: string, body: string): string {
    if (typeof body !== 'string' || body.length === 0 || body.length > 16000 || hasLoneSurrogate(body)) {
      throw new PeerSyncError('room-invalid', 'Room body is invalid')
    }
    const room = this.requireRoom(roomId)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    const current = currentEpoch(room)
    const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self) throw new PeerSyncError('room-forbidden', 'You are not in this room')
    if (this.io.isRevoked(adminOf(current.roster).peerId) && self.role !== 'admin') {
      throw new PeerSyncError('room-forbidden', 'The room admin was revoked')
    }
    const id = newId()
    if (!lamportAllowed(room.lamport, room.lamport + 1)) {
      throw new PeerSyncError('room-invalid', 'Room clock cannot advance')
    }
    const lamport = room.lamport + 1
    const message = {
      roomId,
      epoch: current.epoch,
      lamport,
      from: this.io.selfId,
      id,
      body
    }
    const sig = signRoomMessage(this.io.signingKey(), message)
    room.lamport = lamport
    room.messages.push({
      id,
      roomId,
      epoch: current.epoch,
      lamport,
      from: this.io.selfId,
      body,
      at: this.io.now(),
      direction: 'out'
    })
    this.store.save(room, id)
    this.fanoutAuthored({ v: 1, type: 'room.msg', ...message, sig })
    return id
  }

  onPeerRevoked(peerId: string): void {
    for (const listed of this.store.list()) {
      const room = this.store.get(listed.roomId)
      if (!room || room.left) continue
      const current = currentEpoch(room).roster
      const self = current.members.find((member) => member.peerId === this.io.selfId)
      if (!self || self.role !== 'admin') continue
      if (!current.members.some((member) => member.peerId === peerId)) continue
      const next = this.succeed(current, {
        ...current,
        members: current.members.filter((member) => member.peerId !== peerId)
      })
      this.fanoutRoster(next, [peerId])
    }
  }

  /**
   * Apply one room frame that arrived on `linkPeerId`'s Noise session.
   * The session authenticates the hop, never the author.
   */
  ingest(linkPeerId: string, frame: PeerFrame): RoomIngest {
    if (!this.io.isDeliverable(linkPeerId)) return PERMANENT
    if (frame.type === 'room.roster') return this.ingestRoster(linkPeerId, frame)
    if (frame.type === 'room.msg') return this.ingestMessage(linkPeerId, frame)
    if (frame.type === 'room.leave') return this.ingestLeave(linkPeerId, frame)
    return PERMANENT
  }

  private ingestRoster(linkPeerId: string, frame: Extract<PeerFrame, { type: 'room.roster' }>): RoomIngest {
    if (frame.directTo !== undefined) return PERMANENT
    if (this.io.isRevoked(linkPeerId)) return PERMANENT
    const roster = rosterOf(frame)
    const room = this.store.get(roster.roomId)
    if (!room) return this.join(linkPeerId, frame, roster)
    const current = currentEpoch(room)
    if (roster.epoch < current.epoch) return PERMANENT
    if (roster.epoch === current.epoch) return this.equivocate(room, linkPeerId, frame, roster, current)
    if (roster.epoch !== current.epoch + 1) return PERMANENT
    return this.acceptNext(room, linkPeerId, frame, roster, current.roster)
  }

  private join(
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster
  ): RoomIngest {
    const admin = oneAdmin(roster)
    if (!admin || linkPeerId !== admin.peerId) return PERMANENT
    const pinned = this.io.pinnedSignPub(admin.peerId)
    if (!pinned || pinned !== admin.signPub) return PERMANENT
    if (!verifyRosterSignature(admin.signPub, roster, frame.sig)) return PERMANENT
    if (roster.epoch === 1) {
      if (roster.prevHash !== ZERO_PREV_HASH) return PERMANENT
    }
    const self = roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self) return PERMANENT
    if (!pinsMatch(roster, this.io.pinnedSignPub)) return PERMANENT
    if (participantCount(roster) > ROOM_PARTICIPANT_CAP) return PERMANENT
    const epoch = sealEpoch(roster, frame.sig, admin.peerId, admin.signPub)
    this.store.save({
      roomId: roster.roomId,
      anchorEpoch: roster.epoch,
      joinedEpoch: self.joinedEpoch,
      lamport: 0,
      muted: false,
      archived: false,
      left: false,
      conflict: null,
      epochs: [epoch],
      messages: []
    }, frame.id)
    return APPLIED
  }

  private acceptNext(
    room: StoredRoom,
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster,
    parent: RoomRoster
  ): RoomIngest {
    const signer = oneAdmin(parent)
    if (!signer || linkPeerId !== signer.peerId) return PERMANENT
    if (this.io.isRevoked(signer.peerId)) return PERMANENT
    if (!verifyRosterSignature(signer.signPub, roster, frame.sig)) return PERMANENT
    if (!successionOk(parent, roster)) return PERMANENT
    if (!pinsMatch(roster, this.io.pinnedSignPub)) return PERMANENT
    room.epochs.push(sealEpoch(roster, frame.sig, signer.peerId, signer.signPub))
    const self = roster.members.find((member) => member.peerId === this.io.selfId)
    if (self) {
      room.left = false
      room.joinedEpoch = self.joinedEpoch
    } else {
      room.left = true
    }
    this.store.save(room, frame.id)
    return APPLIED
  }

  private equivocate(
    room: StoredRoom,
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster,
    kept: StoredEpoch
  ): RoomIngest {
    const hash = hashRoster(roster)
    if (hash === kept.hash) return APPLIED
    if (linkPeerId !== kept.signerPeerId) return PERMANENT
    if (!verifyRosterSignature(kept.signerSignPub, roster, frame.sig)) return PERMANENT
    if (roster.prevHash !== kept.prevHash || roster.roomId !== kept.roster.roomId) return PERMANENT
    const parent = room.epochs.find((epoch) => epoch.epoch === kept.epoch - 1)
    if (parent) {
      if (!successionOk(parent.roster, roster)) return PERMANENT
    } else if (roster.epoch === 1 && roster.prevHash !== ZERO_PREV_HASH) {
      return PERMANENT
    }
    if (!pinsMatch(roster, this.io.pinnedSignPub)) return PERMANENT
    if (participantCount(roster) > ROOM_PARTICIPANT_CAP) return PERMANENT
    if (!oneAdmin(roster)) return PERMANENT
    if (!room.conflict) {
      room.conflict = { epoch: kept.epoch, keptHash: kept.hash, otherHash: hash, at: this.io.now() }
      this.store.save(room, frame.id)
    }
    return APPLIED
  }

  private ingestMessage(linkPeerId: string, frame: Extract<PeerFrame, { type: 'room.msg' }>): RoomIngest {
    const room = this.store.get(frame.roomId)
    if (!room) return PERMANENT
    if (room.left) return PERMANENT
    if (this.store.hasSeen(frame.id) || room.messages.some((message) => message.id === frame.id)) return APPLIED
    const latest = currentEpoch(room)
    const admin = oneAdmin(latest.roster)
    if (!admin || !hopAllows(linkPeerId, this.io.selfId, admin.peerId, frame.from, frame.directTo)) return PERMANENT
    if (this.io.isRevoked(linkPeerId) || this.io.isRevoked(frame.from)) return PERMANENT
    const author = latest.roster.members.find((member) => member.peerId === frame.from)
    if (!author) return PERMANENT
    const cutoff = Math.max(room.joinedEpoch, room.anchorEpoch, author.joinedEpoch)
    if (frame.epoch < cutoff || frame.epoch > latest.epoch) return PERMANENT
    if (!lamportAllowed(room.lamport, frame.lamport)) return PERMANENT
    const pinned = this.io.pinnedSignPub(frame.from)
    if (pinned && pinned !== author.signPub) return PERMANENT
    const key = pinned ?? author.signPub
    const signed = {
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      id: frame.id,
      body: frame.body,
      ...(frame.certId !== undefined ? { certId: frame.certId } : {})
    }
    if (!verifyRoomMessage(key, signed, frame.sig)) return PERMANENT
    if (frame.certId !== undefined) return PERMANENT
    room.messages.push({
      id: frame.id,
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      body: displayRemoteRoomText(frame.body),
      at: this.io.now(),
      direction: 'in'
    })
    if (frame.lamport > room.lamport) room.lamport = frame.lamport
    this.store.save(room, frame.id)
    if (admin.peerId === this.io.selfId && frame.directTo === undefined && frame.from !== this.io.selfId) {
      this.fanoutForward(frame)
    }
    return APPLIED
  }

  private ingestLeave(linkPeerId: string, frame: Extract<PeerFrame, { type: 'room.leave' }>): RoomIngest {
    if (frame.from !== linkPeerId) return PERMANENT
    const room = this.store.get(frame.roomId)
    if (!room || room.left) return PERMANENT
    const current = currentEpoch(room)
    if (frame.epoch !== current.epoch) return PERMANENT
    const author = current.roster.members.find((member) => member.peerId === frame.from)
    if (!author || author.role === 'admin') return PERMANENT
    const pinned = this.io.pinnedSignPub(frame.from)
    if (pinned && pinned !== author.signPub) return PERMANENT
    const key = pinned ?? author.signPub
    if (!verifyRoomLeave(key, { roomId: frame.roomId, epoch: frame.epoch, from: frame.from, id: frame.id }, frame.sig)) {
      return PERMANENT
    }
    const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self || self.role !== 'admin') return APPLIED
    const next = this.succeed(current.roster, {
      ...current.roster,
      members: current.roster.members.filter((member) => member.peerId !== frame.from)
    })
    this.fanoutRoster(next, [frame.from])
    return APPLIED
  }

  private succeed(parent: RoomRoster, draft: RoomRoster): RoomRoster {
    const next: RoomRoster = {
      roomId: parent.roomId,
      title: draft.title,
      epoch: parent.epoch + 1,
      prevHash: hashRoster(parent),
      members: draft.members.map((member) => ({ ...member })),
      bots: draft.bots.map((bot) => ({ ...bot }))
    }
    assertRosterSuccession(parent, next)
    assertPinnedMemberKeys(next, this.io.pinnedSignPub)
    const sig = signRoster(this.io.signingKey(), next)
    const room = this.requireRoom(parent.roomId)
    room.epochs.push(sealEpoch(next, sig, this.io.selfId, this.io.signPub))
    this.store.save(room)
    return next
  }

  /**
   * `catchUp` peers receive every stored epoch, oldest first, so a member who
   * missed updates can walk the chain. Everyone else receives only the latest.
   * One peer's full outbox does not stop the rest.
   */
  private fanoutRoster(roster: RoomRoster, catchUp: readonly string[] = []): void {
    const room = this.requireRoom(roster.roomId)
    const catchUpIds = new Set(catchUp)
    const targets = new Set<string>(catchUp)
    for (const member of roster.members) targets.add(member.peerId)
    for (const peerId of targets) {
      if (!this.canDeliver(peerId)) continue
      const epochs = catchUpIds.has(peerId) ? room.epochs : room.epochs.filter((epoch) => epoch.epoch === roster.epoch)
      for (const epoch of epochs) this.tryEnqueue(peerId, rosterWire(epoch))
    }
  }

  private fanoutAuthored(frame: Extract<PeerFrame, { type: 'room.msg' }>): void {
    const room = this.store.get(frame.roomId)
    if (!room) return
    const roster = room.epochs.find((item) => item.epoch === frame.epoch)?.roster
    if (!roster) return
    const admin = oneAdmin(roster)
    if (!admin) return
    if (admin.peerId !== this.io.selfId) {
      if (this.canDeliver(admin.peerId)) this.tryEnqueue(admin.peerId, { ...frame })
      return
    }
    for (const member of roster.members) {
      if (member.joinedEpoch > frame.epoch) continue
      if (!this.canDeliver(member.peerId)) continue
      this.tryEnqueue(member.peerId, { ...frame })
    }
  }

  private fanoutForward(frame: Extract<PeerFrame, { type: 'room.msg' }>): void {
    const room = this.store.get(frame.roomId)
    if (!room) return
    const roster = currentEpoch(room).roster
    for (const member of roster.members) {
      if (member.peerId === frame.from || member.peerId === this.io.selfId) continue
      if (member.joinedEpoch > frame.epoch) continue
      if (!this.canDeliver(member.peerId)) continue
      this.tryEnqueue(member.peerId, { ...frame, directTo: member.peerId })
    }
  }

  /** A saturated peer is skipped. The exception must not escape a socket handler. */
  private tryEnqueue(peerId: string, frame: PeerFrame): void {
    try {
      this.io.enqueue(peerId, frame)
    } catch {
      /* This peer's outbox stays as it was. Other peers still receive the frame. */
    }
  }

  private canDeliver(peerId: string): boolean {
    return peerId !== this.io.selfId
      && !this.io.isRevoked(peerId)
      && this.io.isDeliverable(peerId)
      && this.io.supportsRooms(peerId)
  }

  private requireRoom(roomId: string): StoredRoom {
    const room = this.store.get(roomId)
    if (!room) throw new PeerSyncError('room-invalid', 'Room was not found')
    return room
  }

  private requireAdmin(roomId: string): StoredRoom {
    const room = this.requireRoom(roomId)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    const self = currentEpoch(room).roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self || self.role !== 'admin') throw new PeerSyncError('room-forbidden', 'Only the room admin can do that')
    return room
  }
}

function chooseSuccessor(members: RoomMember[], canDeliver: (peerId: string) => boolean): RoomMember {
  const reachable = members.filter((member) => canDeliver(member.peerId))
  const pool = reachable.length > 0 ? reachable : members
  return pool.slice().sort((a, b) => compareText(a.peerId, b.peerId))[0]!
}

function rosterWire(epoch: StoredEpoch): PeerFrame {
  return {
    v: 1,
    type: 'room.roster',
    id: newId(),
    roomId: epoch.roster.roomId,
    title: epoch.roster.title,
    epoch: epoch.roster.epoch,
    prevHash: epoch.roster.prevHash,
    members: epoch.roster.members.map((member) => ({ ...member })),
    bots: epoch.roster.bots.map((bot) => ({ ...bot })),
    sig: epoch.sig
  }
}

function sealEpoch(roster: RoomRoster, sig: string, signerPeerId: string, signerSignPub: string): StoredEpoch {
  return {
    epoch: roster.epoch,
    prevHash: roster.prevHash,
    hash: hashRoster(roster),
    sig,
    signerPeerId,
    signerSignPub,
    roster
  }
}

function currentEpoch(room: StoredRoom): StoredEpoch {
  return room.epochs[room.epochs.length - 1]!
}

function rosterOf(frame: Extract<PeerFrame, { type: 'room.roster' }>): RoomRoster {
  return {
    roomId: frame.roomId,
    title: frame.title,
    epoch: frame.epoch,
    prevHash: frame.prevHash,
    members: frame.members.map((member) => ({ ...member })),
    bots: frame.bots.map((bot) => ({ ...bot }))
  }
}

function oneAdmin(roster: RoomRoster): { peerId: string; signPub: string } | null {
  const admins = roster.members.filter((member) => member.role === 'admin')
  if (admins.length !== 1) return null
  return { peerId: admins[0]!.peerId, signPub: admins[0]!.signPub }
}

function hopAllows(linkPeerId: string, selfId: string, adminPeerId: string, from: string, directTo?: string): boolean {
  if (directTo !== undefined) {
    return directTo === selfId && linkPeerId === adminPeerId && from !== linkPeerId
  }
  return from === linkPeerId
}

function successionOk(parent: RoomRoster, next: RoomRoster): boolean {
  try {
    assertRosterSuccession(parent, next)
    return true
  } catch {
    return false
  }
}

function pinsMatch(roster: RoomRoster, pinnedSignPub: (peerId: string) => string | null): boolean {
  try {
    assertPinnedMemberKeys(roster, pinnedSignPub)
    return true
  } catch {
    return false
  }
}

function newId(): string {
  return randomBytes(16).toString('base64url')
}

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
