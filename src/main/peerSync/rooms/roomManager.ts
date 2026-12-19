/**
 * Peer rooms shared by humans and each owner's local bots.
 * Pairwise Noise sessions carry signed room frames. The admin forwards an
 * unchanged frame to members the author could not reach. Remote text stays
 * tainted until a view DTO copies it out. Bots run only through `runLocalBot`
 * on the owning instance. This module does not read or write collaboration rooms.
 */
import { join } from 'node:path'
import {
  PEER_ROOM_BOTS_PER_OWNER_MAX,
  PEER_ROOM_FEATURE,
  PEER_ROOM_MEMBER_MAX,
  PEER_ROOM_TEXT_MAX,
  formatOwnerBotLabel,
  type PeerEnvelope,
  type PeerRoomBotDraft,
  type PeerRoomBotView,
  type PeerRoomMessageView,
  type PeerRoomSummary,
  type PeerRoomView,
  type PeerTrust
} from '@shared/peerSync'
import { decodeBase64Url, encodeBase64Url } from '../../crypto/primitives'
import { PeerSyncError } from '../errors'
import { newEnvelopeId } from '../envelope'
import {
  normalizeDisplayName,
  readIdentityDocument,
  type IdentityDocument,
  type IdentityVault,
  type LocalIdentity
} from '../identity'
import { loadPeerLogKey } from '../logKey'
import { unwrapTaintedEnvelope, unwrapTaintedText, type TaintedPeerEnvelope } from '../taint'
import {
  assessRoster,
  canonicalBytes,
  compareRoomMessages,
  readRoster,
  roomAuthBytes,
  rosterHash,
  signRoster,
  successorOf,
  verifyRoomAuthor,
  type RoomMember,
  type RoomRoster
} from './roster'
import {
  planRoomBotTurns,
  readBotList,
  type RoomBotCandidate,
  type RoomTranscriptLine
} from './roomBots'
import {
  RoomStore,
  type RoomBotRecord,
  type RoomDisk,
  type RoomForwardRecord,
  type RoomMessageRecord,
  type RoomProposal
} from './roomStore'

const PEER_ID = /^[A-Z2-7]{26}$/

export interface PairedPeer {
  peerId: string
  idPub: string
  staticPub: string
  displayName: string
  createdAt?: number
  updatedAt: number
}

export interface RoomManagerDeps {
  directory: string
  vault: IdentityVault
  now: () => number
  self: () => LocalIdentity | null
  readReceipts: () => boolean
  peer: (peerId: string) => PairedPeer | null
  send: (peerId: string, envelope: PeerEnvelope) => Promise<boolean>
  isOnline: (peerId: string) => boolean
  featuresOf: (peerId: string) => readonly string[]
  onRoom: (roomId: string) => void
  onFault?: (roomId: string, reason: string) => void
  /** Runs one local bot. Credentials stay inside this callback. */
  runLocalBot?: (turn: {
    roomId: string
    botId: string
    botName: string
    platform: string
    ownerName: string
    causedById: string
    prompt: string
  }) => Promise<string | null>
}

export class RoomManager {
  private store: RoomStore | null = null
  private opening: Promise<void> | null = null
  private chain: Promise<void> = Promise.resolve()
  private readonly cache = new Map<string, RoomDisk>()
  private readonly syncing = new Set<string>()

  constructor(private readonly deps: RoomManagerDeps) {}

  list(): Promise<PeerRoomSummary[]> {
    return this.enqueue(() => this.ids().map((roomId) => this.summary(this.disk(roomId))))
  }

  get(roomId: string): Promise<PeerRoomView | null> {
    return this.enqueue(() => (this.ids().includes(roomId) ? this.view(this.disk(roomId)) : null))
  }

  create(name: string, peerIds: readonly string[]): Promise<PeerRoomView> {
    return this.enqueue(() => {
      const self = this.requireSelf()
      const title = normalizeDisplayName(name)
      const unique = [...new Set(peerIds)]
      if (unique.some((id) => !PEER_ID.test(id) || id === self.peerId)) {
        throw new PeerSyncError('Invite a paired peer', 'denied')
      }
      if (unique.length + 1 > PEER_ROOM_MEMBER_MAX) {
        throw new PeerSyncError('That room is too large to sync', 'room')
      }
      const members: RoomMember[] = [member(self.peerId, self.document, 1)]
      for (const peerId of unique) {
        const doc = this.docFor(peerId)
        if (!doc) throw new PeerSyncError('Invite a paired peer', 'denied')
        members.push(member(peerId, doc, 1))
      }
      const roster = signRoster({
        room: newEnvelopeId(),
        epoch: 1,
        prevHash: null,
        name: title,
        admin: self.peerId,
        members,
        bots: []
      }, (message) => self.sign(message))
      const disk = blank(roster)
      this.cache.set(roster.room, disk)
      this.persist(disk)
      return this.publishRoster(disk, roster, []).then(() => this.view(disk))
    })
  }

  rename(roomId: string, name: string): Promise<PeerRoomView> {
    return this.enqueue(() => {
      const title = normalizeDisplayName(name)
      const disk = this.requireAdmin(roomId)
      const tip = tipOf(disk)
      const roster = this.retip(disk, tip.members.map(cloneMember), title, tip.admin)
      this.persist(disk)
      return this.publishRoster(disk, roster, []).then(() => this.view(disk))
    })
  }

  invite(roomId: string, peerId: string): Promise<PeerRoomView> {
    return this.enqueue(() => {
      const disk = this.requireAdmin(roomId)
      const tip = tipOf(disk)
      if (tip.members.some((item) => item.peerId === peerId)) {
        throw new PeerSyncError('That peer is already in the room', 'room')
      }
      if (tip.members.length + 1 > PEER_ROOM_MEMBER_MAX) {
        throw new PeerSyncError('That room is too large to sync', 'room')
      }
      const doc = this.docFor(peerId)
      if (!doc) throw new PeerSyncError('Invite a paired peer', 'denied')
      const epoch = tip.epoch + 1
      const members = [...tip.members.map(cloneMember), member(peerId, doc, epoch)]
      const roster = this.retip(disk, members, tip.name, tip.admin)
      disk.meta.proposals = disk.meta.proposals.filter((item) => item.peerId !== peerId)
      this.persist(disk)
      return this.publishRoster(disk, roster, []).then(() => this.view(disk))
    })
  }

  kick(roomId: string, peerId: string): Promise<PeerRoomView> {
    return this.enqueue(() => {
      const self = this.requireSelf()
      const disk = this.requireAdmin(roomId)
      const tip = tipOf(disk)
      if (peerId === self.peerId || !tip.members.some((item) => item.peerId === peerId)) {
        throw new PeerSyncError('That peer is not in the room', 'room')
      }
      const members = tip.members.filter((item) => item.peerId !== peerId).map(cloneMember)
      const roster = this.retip(disk, members, tip.name, tip.admin)
      this.persist(disk)
      return this.publishRoster(disk, roster, [peerId]).then(() => this.view(disk))
    })
  }

  leave(roomId: string, successor?: string): Promise<PeerRoomView> {
    return this.enqueue(async () => {
      const self = this.requireSelf()
      const disk = this.disk(roomId)
      const tip = tipOf(disk)
      if (disk.meta.left || !tip.members.some((item) => item.peerId === self.peerId)) {
        throw new PeerSyncError('You are not in that room', 'room')
      }
      if (tip.admin !== self.peerId) {
        const body: Record<string, unknown> = {}
        if (successor) body.successor = successor
        await this.sendFrame(disk, 'room.leave', tip.epoch, body, this.reachable(tip, self.peerId))
        this.persist(disk)
        this.deps.onRoom(roomId)
        return this.view(disk)
      }
      const nextAdmin = successorOf(tip.members, self.peerId, successor)
      if (!nextAdmin) {
        disk.meta.left = true
        this.persist(disk)
        this.deps.onRoom(roomId)
        return this.view(disk)
      }
      const members = tip.members.filter((item) => item.peerId !== self.peerId).map(cloneMember)
      const roster = this.retip(disk, members, tip.name, nextAdmin)
      disk.meta.left = true
      this.persist(disk)
      await this.publishRoster(disk, roster, [])
      return this.view(disk)
    })
  }

  propose(roomId: string, peerId: string): Promise<void> {
    return this.enqueue(async () => {
      const self = this.requireSelf()
      const disk = this.disk(roomId)
      const tip = tipOf(disk)
      if (disk.meta.left || !tip.members.some((item) => item.peerId === self.peerId)) {
        throw new PeerSyncError('You are not in that room', 'room')
      }
      if (tip.admin === self.peerId) throw new PeerSyncError('Only the room admin can do that', 'room')
      if (!PEER_ID.test(peerId)) throw new PeerSyncError('Invite a paired peer', 'denied')
      await this.sendFrame(disk, 'room.propose', tip.epoch, { peerId }, [tip.admin].filter((id) => this.canSend(id)))
      this.persist(disk)
    })
  }

  sendText(roomId: string, text: string, options: { replyTo?: string; forwardId?: string } = {}): Promise<PeerRoomMessageView> {
    return this.enqueue(async () => {
      const self = this.requireSelf()
      if (text.length < 1 || text.length > PEER_ROOM_TEXT_MAX || text.trim().length < 1) {
        throw new PeerSyncError('Message text must be 1-8000 characters', 'room')
      }
      const disk = this.disk(roomId)
      const tip = tipOf(disk)
      if (disk.meta.left || !tip.members.some((item) => item.peerId === self.peerId)) {
        throw new PeerSyncError('You are not in that room', 'room')
      }
      const body: Record<string, unknown> = { text }
      if (options.replyTo) {
        if (!disk.messages.some((item) => item.id === options.replyTo)) {
          throw new PeerSyncError('That reply target is not in the room', 'room')
        }
        body.replyTo = options.replyTo
      }
      if (options.forwardId) {
        const source = disk.messages.find((item) => item.id === options.forwardId)
        if (!source) throw new PeerSyncError('That message is not in the room', 'room')
        body.forwardedFrom = {
          origin: source.origin,
          tainted: true,
          from: source.from,
          id: source.id,
          text: source.text
        }
      }
      const targets = this.reachable(tip, self.peerId)
      const envelope = this.sign(disk, 'room.msg', tip.epoch, { ...body, directTo: targets }, options.replyTo)
      const ok = await this.fan(targets, envelope)
      const record: RoomMessageRecord = {
        id: envelope.id,
        epoch: tip.epoch,
        lamport: envelope.lamport ?? disk.meta.lamport,
        from: self.peerId,
        text,
        ts: envelope.ts,
        receivedAt: envelope.ts,
        origin: 'local_user',
        tainted: false,
        trust: 'direct',
        status: ok ? 'sent' : 'failed'
      }
      if (typeof body.replyTo === 'string') record.replyTo = body.replyTo
      if (body.forwardedFrom && typeof body.forwardedFrom === 'object') {
        record.forwardedFrom = body.forwardedFrom as RoomForwardRecord
      }
      disk.messages.push(record)
      this.remember(disk, envelope.id)
      this.persist(disk)
      this.deps.onRoom(roomId)
      this.scheduleDispatch(roomId, record.id)
      return this.messageView(disk, record)
    })
  }

  setBots(roomId: string, drafts: readonly PeerRoomBotDraft[]): Promise<PeerRoomView> {
    return this.enqueue(async () => {
      const self = this.requireSelf()
      const disk = this.disk(roomId)
      const tip = tipOf(disk)
      if (disk.meta.left || !tip.members.some((item) => item.peerId === self.peerId)) {
        throw new PeerSyncError('You are not in that room', 'room')
      }
      if (drafts.length > PEER_ROOM_BOTS_PER_OWNER_MAX) {
        throw new PeerSyncError('That room is too large to sync', 'room')
      }
      const bots = readBotList(drafts.map((draft) => ({
        ownerPeerId: self.peerId,
        ownerName: self.document.displayName,
        botId: draft.botId,
        botName: draft.botName,
        platform: draft.platform,
        avatar: draft.avatar,
        mode: draft.mode
      })), self.peerId)
      if (!bots) throw new PeerSyncError('Bot roster was rejected', 'room')
      disk.bots = [
        ...disk.bots.filter((item) => item.ownerPeerId !== self.peerId),
        ...bots.map((bot) => ({ ...bot, lamport: disk.meta.lamport }))
      ]
      await this.publishBots(disk, bots)
      return this.view(disk)
    })
  }

  setMuted(roomId: string, muted: boolean): Promise<PeerRoomView> {
    return this.flag(roomId, (disk) => {
      disk.meta.muted = muted
    })
  }

  setArchived(roomId: string, archived: boolean): Promise<PeerRoomView> {
    return this.flag(roomId, (disk) => {
      disk.meta.archived = archived
    })
  }

  markRead(roomId: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.deps.readReceipts()) return
      const self = this.deps.self()
      if (!self) return
      const disk = this.cache.get(roomId) ?? (this.ids().includes(roomId) ? this.disk(roomId) : null)
      if (!disk) return
      const ids = disk.messages.filter((item) => item.origin === 'remote_peer' && item.status !== 'read').map((item) => item.id)
      if (ids.length === 0) return
      for (const id of ids) {
        const row = disk.messages.find((item) => item.id === id)
        if (row) row.status = 'read'
      }
      const tip = tipOf(disk)
      const authors = [...new Set(disk.messages.filter((item) => ids.includes(item.id)).map((item) => item.from))]
      for (const author of authors) {
        const dest = this.canSend(author) ? author : tip.admin
        if (!this.canSend(dest) || dest === self.peerId) continue
        const ack: PeerEnvelope = {
          v: 1,
          id: newEnvelopeId(),
          type: 'ack',
          from: self.peerId,
          sender: self.peerId,
          room: roomId,
          epoch: tip.epoch,
          ts: this.deps.now(),
          body: { ids, status: 'read' }
        }
        await this.deps.send(dest, ack)
      }
      this.persist(disk)
      this.deps.onRoom(roomId)
    })
  }

  handle(transportPeer: string, tainted: TaintedPeerEnvelope): Promise<void> {
    return this.enqueue(() => this.apply(transportPeer, tainted))
  }

  onPeerLive(peerId: string): Promise<void> {
    return this.enqueue(async () => {
      const self = this.deps.self()
      if (!self || !this.canSend(peerId)) return
      for (const roomId of this.ids()) {
        const disk = this.disk(roomId)
        const tip = disk.rosters[disk.rosters.length - 1]
        const prev = disk.rosters.length > 1 ? disk.rosters[disk.rosters.length - 2] : undefined
        if (!tip) continue
        const inTip = tip.members.some((item) => item.peerId === peerId)
        const inPrev = prev?.members.some((item) => item.peerId === peerId) ?? false
        const weSigned = prev ? prev.admin === self.peerId : tip.admin === self.peerId
        if ((tip.admin === self.peerId && inTip) || (weSigned && inPrev && !inTip)) {
          await this.sendRoster(disk, tip, [peerId])
        }
      }
    })
  }

  private async apply(transportPeer: string, tainted: TaintedPeerEnvelope): Promise<void> {
    const env = unwrapTaintedEnvelope(tainted)
    if (env.type === 'ack' && env.room) {
      this.applyAck(transportPeer, env)
      return
    }
    if (!env.type.startsWith('room.')) return
    if (!env.room || !env.sig || env.epoch === undefined || env.lamport === undefined || env.sender !== env.from) {
      this.fault(env.room ?? 'unknown', 'shape')
      return
    }
    if (env.type === 'room.roster') await this.applyRoster(transportPeer, env)
    else if (env.type === 'room.sync') await this.applySync(transportPeer, env)
    else if (env.type === 'room.msg') await this.applyMessage(transportPeer, env, tainted)
    else if (env.type === 'room.bot_message') await this.applyBotMessage(transportPeer, env, tainted)
    else if (env.type === 'room.bots_update') await this.applyBots(transportPeer, env)
    else if (env.type === 'room.leave') await this.applyLeave(transportPeer, env)
    else if (env.type === 'room.propose') await this.applyPropose(transportPeer, env)
  }

  private applyAck(transportPeer: string, env: PeerEnvelope): void {
    if (env.from !== transportPeer || !env.room) return
    const disk = this.cache.get(env.room) ?? (this.ids().includes(env.room) ? this.disk(env.room) : null)
    if (!disk) return
    const ids = env.body.ids
    const status = env.body.status
    if (!Array.isArray(ids) || (status !== 'read' && status !== 'delivered')) return
    let changed = false
    for (const id of ids) {
      if (typeof id !== 'string') continue
      const row = disk.messages.find((item) => item.id === id && item.origin === 'local_user')
      if (!row) continue
      if (status === 'read' || row.status === 'failed') {
        row.status = status === 'read' ? 'read' : row.status
        changed = true
      }
    }
    if (!changed) return
    this.persist(disk)
    this.deps.onRoom(env.room)
  }

  private async applyRoster(transportPeer: string, env: PeerEnvelope): Promise<void> {
    const roster = readRoster(env.body.roster)
    const directTo = Array.isArray(env.body.directTo) ? env.body.directTo.filter((id): id is string => typeof id === 'string') : []
    if (!roster || roster.room !== env.room || roster.epoch !== env.epoch) {
      this.fault(env.room ?? 'unknown', 'shape')
      return
    }
    const self = this.requireSelf()
    const existing = this.cache.get(roster.room) ?? (this.ids().includes(roster.room) ? this.disk(roster.room) : blank(roster, true))
    const tip = existing.rosters[existing.rosters.length - 1]
    const signer = tip && roster.epoch === tip.epoch + 1 ? tip.admin : roster.admin
    if (env.from !== signer) {
      this.fault(roster.room, 'sig')
      return
    }
    if (transportPeer !== env.from && transportPeer !== roster.admin && transportPeer !== tip?.admin) {
      this.fault(roster.room, 'forward')
      return
    }
    const decision = assessRoster(existing.rosters, roster, self.peerId, (peerId) => this.directIdPub(peerId))
    if (decision.action === 'gap') {
      const admin = tip?.admin ?? roster.admin
      if (existing.rosters.length === 0) await this.syncFromScratch(roster, self)
      else await this.requestSync(existing, admin)
      return
    }
    if (decision.action === 'equivocation') {
      const disk = this.cache.get(roster.room) ?? existing
      if (!this.cache.has(roster.room) && existing.rosters.length > 0) this.cache.set(roster.room, disk)
      disk.meta.equivocation = { epoch: decision.epoch, kept: decision.kept, rejected: decision.rejected }
      if (this.cache.has(roster.room)) this.persist(disk)
      this.fault(roster.room, 'equivocation')
      this.deps.onRoom(roster.room)
      return
    }
    if (decision.action === 'reject') {
      this.fault(roster.room, decision.reason)
      return
    }
    if (decision.action !== 'accept') return
    if (!this.authorOk(existing.rosters, roster, env)) {
      this.fault(roster.room, 'sig')
      return
    }
    if (!this.cache.has(roster.room)) this.cache.set(roster.room, existing)
    const disk = this.cache.get(roster.room)!
    if (disk.rosters.length === 0 || disk.rosters[disk.rosters.length - 1]?.epoch !== roster.epoch) {
      if (disk.rosters.length === 0) disk.rosters = []
      disk.rosters.push(roster)
    }
    const mine = roster.members.find((item) => item.peerId === self.peerId)
    disk.meta.joinedEpoch = mine?.joinedEpoch ?? disk.meta.joinedEpoch
    disk.meta.left = !mine
    this.pruneBots(disk, roster)
    this.bump(disk, env.lamport ?? 0)
    this.remember(disk, env.id)
    this.persist(disk)
    if (roster.admin === self.peerId || tip?.admin === self.peerId) {
      const missing = roster.members
        .map((item) => item.peerId)
        .filter((id) => id !== self.peerId && id !== env.from && id !== transportPeer && !directTo.includes(id) && this.canSend(id))
      for (const peerId of missing) await this.deps.send(peerId, env)
    }
    this.deps.onRoom(roster.room)
    await this.republishOwnBots(disk)
  }

  private authorOk(chain: RoomRoster[], roster: RoomRoster, env: PeerEnvelope): boolean {
    const previous = chain[chain.length - 1]
    const signerId = previous && roster.epoch === previous.epoch + 1 ? previous.admin : roster.admin
    const source = previous && signerId === previous.admin
      ? previous.members.find((item) => item.peerId === signerId)
      : roster.members.find((item) => item.peerId === signerId)
    if (!source || !env.sig) return false
    return verifyRoomAuthor({
      roomId: env.room!,
      epoch: env.epoch!,
      lamport: env.lamport!,
      from: env.from,
      id: env.id,
      body: env.body,
      sig: env.sig,
      idPub: decodePub(source.identityDoc.idPub)
    })
  }

  private async applyMessage(transportPeer: string, env: PeerEnvelope, tainted: TaintedPeerEnvelope): Promise<void> {
    if (!env.room || env.epoch === undefined || env.lamport === undefined || !env.sig) return
    const disk = this.cache.get(env.room) ?? (this.ids().includes(env.room) ? this.disk(env.room) : null)
    if (!disk || disk.rosters.length === 0) {
      this.fault(env.room, 'history')
      return
    }
    const tip = tipOf(disk)
    if (env.epoch < disk.meta.joinedEpoch) {
      this.fault(env.room, 'history')
      return
    }
    if (env.epoch > tip.epoch) {
      await this.requestSync(disk, tip.admin)
      this.fault(env.room, 'gap')
      return
    }
    const roster = disk.rosters.find((item) => item.epoch === env.epoch)
    if (!roster) {
      this.fault(env.room, 'history')
      return
    }
    if (transportPeer !== env.from && transportPeer !== roster.admin) {
      this.fault(env.room, 'forward')
      return
    }
    const author = roster.members.find((item) => item.peerId === env.from)
    const self = this.requireSelf()
    const mine = roster.members.find((item) => item.peerId === self.peerId)
    if (!author || !mine || mine.joinedEpoch > env.epoch) {
      this.fault(env.room, 'member')
      return
    }
    const text = tainted.text ? unwrapTaintedText(tainted.text) : ''
    if (!text || !verifyRoomAuthor({
      roomId: env.room,
      epoch: env.epoch,
      lamport: env.lamport,
      from: env.from,
      id: env.id,
      body: env.body,
      sig: env.sig,
      idPub: decodePub(author.identityDoc.idPub)
    })) {
      this.fault(env.room, 'sig')
      return
    }
    if (this.known(disk, env.id)) return
    this.bump(disk, env.lamport)
    const record: RoomMessageRecord = {
      id: env.id,
      epoch: env.epoch,
      lamport: env.lamport,
      from: env.from,
      text,
      ts: env.ts,
      receivedAt: this.deps.now(),
      origin: 'remote_peer',
      tainted: true,
      trust: this.trustOf(env.from),
      status: 'sent'
    }
    if (typeof env.body.replyTo === 'string') record.replyTo = env.body.replyTo
    const forwarded = forwardedOf(env.body.forwardedFrom)
    if (forwarded) record.forwardedFrom = forwarded
    disk.messages.push(record)
    this.remember(disk, env.id)
    this.persist(disk)
    if (roster.admin === self.peerId && env.epoch !== undefined) {
      const messageEpoch = env.epoch
      const directTo = Array.isArray(env.body.directTo) ? env.body.directTo as string[] : []
      const missing = roster.members
        .filter((item) => item.joinedEpoch <= messageEpoch)
        .map((item) => item.peerId)
        .filter((id) => id !== self.peerId && id !== env.from && id !== transportPeer && !directTo.includes(id) && this.canSend(id))
      for (const peerId of missing) await this.deps.send(peerId, env)
    }
    this.deps.onRoom(env.room)
    this.scheduleDispatch(env.room, record.id)
  }

  private async applyBotMessage(transportPeer: string, env: PeerEnvelope, tainted: TaintedPeerEnvelope): Promise<void> {
    if (!env.room || env.epoch === undefined || env.lamport === undefined || !env.sig) return
    const disk = this.cache.get(env.room) ?? (this.ids().includes(env.room) ? this.disk(env.room) : null)
    if (!disk || disk.rosters.length === 0) {
      this.fault(env.room, 'history')
      return
    }
    const tip = tipOf(disk)
    if (env.epoch < disk.meta.joinedEpoch) {
      this.fault(env.room, 'history')
      return
    }
    if (env.epoch > tip.epoch) {
      await this.requestSync(disk, tip.admin)
      this.fault(env.room, 'gap')
      return
    }
    const roster = disk.rosters.find((item) => item.epoch === env.epoch) ?? tip
    if (transportPeer !== env.from && transportPeer !== tip.admin && transportPeer !== roster.admin) {
      this.fault(env.room, 'forward')
      return
    }
    const author = tip.members.find((item) => item.peerId === env.from)
    const self = this.requireSelf()
    const mine = tip.members.find((item) => item.peerId === self.peerId)
    if (!author || !mine || mine.joinedEpoch > env.epoch) {
      this.fault(env.room, 'member')
      return
    }
    const text = tainted.text ? unwrapTaintedText(tainted.text) : ''
    const ownerPeerId = env.body.ownerPeerId
    const botId = env.body.botId
    const botName = env.body.botName
    const botPlatform = env.body.botPlatform
    const ownerName = env.body.ownerName
    if (
      ownerPeerId !== env.from
      || typeof botId !== 'string'
      || typeof botName !== 'string'
      || typeof botPlatform !== 'string'
      || ownerName !== author.identityDoc.displayName
      || !text
      || !verifyRoomAuthor({
        roomId: env.room,
        epoch: env.epoch,
        lamport: env.lamport,
        from: env.from,
        id: env.id,
        body: env.body,
        sig: env.sig,
        idPub: decodePub(author.identityDoc.idPub)
      })
    ) {
      this.fault(env.room, 'sig')
      return
    }
    const advertised = disk.bots.find((item) => item.ownerPeerId === env.from && item.botId === botId)
    if (!advertised || advertised.botName !== botName || advertised.platform !== botPlatform) {
      this.fault(env.room, 'member')
      return
    }
    if (this.known(disk, env.id)) return
    this.bump(disk, env.lamport)
    const record: RoomMessageRecord = {
      id: env.id,
      epoch: env.epoch,
      lamport: env.lamport,
      from: env.from,
      text,
      ts: env.ts,
      receivedAt: this.deps.now(),
      origin: 'remote_peer',
      tainted: true,
      trust: this.trustOf(env.from),
      status: 'sent',
      kind: 'bot',
      botId,
      botName,
      botPlatform,
      ownerName: author.identityDoc.displayName
    }
    if (typeof env.body.replyToId === 'string') record.replyTo = env.body.replyToId
    disk.messages.push(record)
    this.remember(disk, env.id)
    this.persist(disk)
    if (tip.admin === self.peerId) await this.forwardMissing(disk, env, transportPeer)
    this.deps.onRoom(env.room)
    this.scheduleDispatch(env.room, record.id)
  }

  private async applyBots(transportPeer: string, env: PeerEnvelope): Promise<void> {
    if (!env.room || env.epoch === undefined || env.lamport === undefined || !env.sig) return
    const disk = this.cache.get(env.room) ?? (this.ids().includes(env.room) ? this.disk(env.room) : null)
    if (!disk || disk.rosters.length === 0) {
      this.fault(env.room, 'history')
      return
    }
    const tip = tipOf(disk)
    if (env.epoch < disk.meta.joinedEpoch) {
      this.fault(env.room, 'history')
      return
    }
    if (env.epoch > tip.epoch) {
      await this.requestSync(disk, tip.admin)
      this.fault(env.room, 'gap')
      return
    }
    if (transportPeer !== env.from && transportPeer !== tip.admin) {
      this.fault(env.room, 'forward')
      return
    }
    const author = tip.members.find((item) => item.peerId === env.from)
    const self = this.requireSelf()
    if (!author || !tip.members.some((item) => item.peerId === self.peerId)) {
      this.fault(env.room, 'member')
      return
    }
    const bots = readBotList(env.body.bots, env.from)
    if (
      !bots
      || env.body.ownerPeerId !== env.from
      || bots.some((bot) => bot.ownerName !== author.identityDoc.displayName)
      || !verifyRoomAuthor({
        roomId: env.room,
        epoch: env.epoch,
        lamport: env.lamport,
        from: env.from,
        id: env.id,
        body: env.body,
        sig: env.sig,
        idPub: decodePub(author.identityDoc.idPub)
      })
    ) {
      this.fault(env.room, 'sig')
      return
    }
    if (this.known(disk, env.id)) return
    const held = disk.bots.find((item) => item.ownerPeerId === env.from)?.lamport ?? -1
    this.remember(disk, env.id)
    this.bump(disk, env.lamport)
    if (env.lamport > held) {
      disk.bots = [
        ...disk.bots.filter((item) => item.ownerPeerId !== env.from),
        ...bots.map((bot) => ({ ...bot, lamport: env.lamport ?? 0 }))
      ]
    }
    this.persist(disk)
    if (tip.admin === self.peerId) await this.forwardMissing(disk, env, transportPeer)
    this.deps.onRoom(env.room)
  }

  private async applyLeave(transportPeer: string, env: PeerEnvelope): Promise<void> {
    if (!env.room || !this.memberFrameOk(transportPeer, env)) return
    const disk = this.disk(env.room)
    const tip = tipOf(disk)
    const self = this.requireSelf()
    if (tip.admin !== self.peerId || env.from === self.peerId) return
    if (!tip.members.some((item) => item.peerId === env.from)) {
      this.fault(env.room, 'member')
      return
    }
    if (this.known(disk, env.id)) return
    const members = tip.members.filter((item) => item.peerId !== env.from).map(cloneMember)
    const roster = this.retip(disk, members, tip.name, tip.admin)
    this.bump(disk, env.lamport ?? 0)
    this.remember(disk, env.id)
    this.persist(disk)
    await this.publishRoster(disk, roster, [env.from])
    this.deps.onRoom(env.room)
  }

  private async applyPropose(transportPeer: string, env: PeerEnvelope): Promise<void> {
    if (!env.room || !this.memberFrameOk(transportPeer, env)) return
    const disk = this.disk(env.room)
    const tip = tipOf(disk)
    const self = this.requireSelf()
    if (tip.admin !== self.peerId) return
    const peerId = env.body.peerId
    if (typeof peerId !== 'string' || this.known(disk, env.id)) return
    if (!tip.members.some((item) => item.peerId === env.from)) return
    this.remember(disk, env.id)
    this.bump(disk, env.lamport ?? 0)
    if (!tip.members.some((item) => item.peerId === peerId)) {
      const proposal: RoomProposal = { id: env.id, from: env.from, peerId, ts: env.ts }
      disk.meta.proposals = [...disk.meta.proposals, proposal].slice(-64)
    }
    this.persist(disk)
    this.deps.onRoom(env.room)
  }

  private async applySync(transportPeer: string, env: PeerEnvelope): Promise<void> {
    if (!env.room) return
    const self = this.requireSelf()
    const disk = this.cache.get(env.room) ?? (this.ids().includes(env.room) ? this.disk(env.room) : null)
    const rosters = Array.isArray(env.body.rosters) ? env.body.rosters : null
    if (rosters) {
      if (transportPeer !== env.from) {
        this.fault(env.room, 'forward')
        return
      }
      const ordered = rosters
        .map((item) => readRoster(item))
        .filter((item): item is RoomRoster => item !== null)
        .sort((a, b) => a.epoch - b.epoch)
      if (ordered.length === 0 || ordered.some((item) => item.room !== env.room)) {
        this.fault(env.room, 'shape')
        return
      }
      if (!this.syncAuthorOk(disk, ordered, env)) {
        this.fault(env.room, 'sig')
        return
      }
      for (const roster of ordered) this.commitRoster(roster)
      return
    }
    if (!disk) return
    const tip = tipOf(disk)
    if (tip.admin !== self.peerId) return
    if (!this.historicalMember(disk, env.from) || !this.memberFrameOk(transportPeer, env)) return
    const have = typeof env.body.haveEpoch === 'number' ? env.body.haveEpoch : null
    const batch = rostersFor(disk.rosters, env.from, have)
    if (batch.length === 0 || !this.canSend(env.from)) return
    let slice = batch
    while (slice.length > 1 && canonicalBytes({ rosters: slice }).byteLength > 40 * 1024) slice = slice.slice(0, -1)
    await this.sendFrame(disk, 'room.sync', tip.epoch, { haveEpoch: have, rosters: slice }, [env.from])
    this.persist(disk)
  }

  private memberFrameOk(transportPeer: string, env: PeerEnvelope): boolean {
    if (!env.room || env.epoch === undefined || env.lamport === undefined || !env.sig) return false
    const disk = this.cache.get(env.room) ?? (this.ids().includes(env.room) ? this.disk(env.room) : null)
    if (!disk) return false
    const roster = disk.rosters.find((item) => item.epoch === env.epoch) ?? tipOf(disk)
    const author = roster.members.find((item) => item.peerId === env.from)
      ?? disk.rosters.flatMap((item) => item.members).find((item) => item.peerId === env.from)
    if (!author) {
      this.fault(env.room, 'member')
      return false
    }
    if (transportPeer !== env.from && transportPeer !== roster.admin) {
      this.fault(env.room, 'forward')
      return false
    }
    const ok = verifyRoomAuthor({
      roomId: env.room,
      epoch: env.epoch,
      lamport: env.lamport,
      from: env.from,
      id: env.id,
      body: env.body,
      sig: env.sig,
      idPub: decodePub(author.identityDoc.idPub)
    })
    if (!ok) this.fault(env.room, 'sig')
    return ok
  }

  /** Store one roster from a sync batch. The batch frame was already authenticated. */
  private commitRoster(roster: RoomRoster): void {
    const self = this.requireSelf()
    const existing = this.cache.get(roster.room) ?? (this.ids().includes(roster.room) ? this.disk(roster.room) : blank(roster, true))
    const decision = assessRoster(existing.rosters, roster, self.peerId, (peerId) => this.directIdPub(peerId))
    if (decision.action === 'equivocation') {
      if (!this.cache.has(roster.room)) return
      const disk = this.cache.get(roster.room)!
      disk.meta.equivocation = { epoch: decision.epoch, kept: decision.kept, rejected: decision.rejected }
      this.persist(disk)
      this.fault(roster.room, 'equivocation')
      this.deps.onRoom(roster.room)
      return
    }
    if (decision.action !== 'accept') {
      if (decision.action === 'reject') this.fault(roster.room, decision.reason)
      return
    }
    if (!this.cache.has(roster.room)) this.cache.set(roster.room, existing)
    const disk = this.cache.get(roster.room)!
    disk.rosters.push(roster)
    const mine = roster.members.find((item) => item.peerId === self.peerId)
    disk.meta.joinedEpoch = mine?.joinedEpoch ?? disk.meta.joinedEpoch
    disk.meta.left = !mine
    this.pruneBots(disk, roster)
    this.persist(disk)
    this.deps.onRoom(roster.room)
  }

  private syncAuthorOk(disk: RoomDisk | null, ordered: readonly RoomRoster[], env: PeerEnvelope): boolean {
    if (env.epoch === undefined || env.lamport === undefined || !env.sig || !env.room) return false
    const latest = ordered[ordered.length - 1]
    if (!latest || env.from !== latest.admin) return false
    const known = disk?.rosters.flatMap((item) => item.members).find((item) => item.peerId === env.from)
    const claimed = latest.members.find((item) => item.peerId === env.from)
    const doc = known?.identityDoc ?? claimed?.identityDoc
    if (!doc) return false
    if (!disk && this.directIdPub(env.from) !== doc.idPub) return false
    return verifyRoomAuthor({
      roomId: env.room,
      epoch: env.epoch,
      lamport: env.lamport,
      from: env.from,
      id: env.id,
      body: env.body,
      sig: env.sig,
      idPub: decodePub(doc.idPub)
    })
  }

  private async syncFromScratch(roster: RoomRoster, self: LocalIdentity): Promise<void> {
    if (roster.admin === self.peerId || !this.canSend(roster.admin) || this.syncing.has(roster.room)) return
    this.syncing.add(roster.room)
    const body = { haveEpoch: null, directTo: [roster.admin] }
    const id = newEnvelopeId()
    const lamport = 1
    const sig = encodeBase64Url(self.sign(roomAuthBytes({
      roomId: roster.room,
      epoch: roster.epoch,
      lamport,
      from: self.peerId,
      id,
      body
    })))
    const envelope: PeerEnvelope = {
      v: 1,
      id,
      type: 'room.sync',
      from: self.peerId,
      sender: self.peerId,
      room: roster.room,
      epoch: roster.epoch,
      lamport,
      ts: this.deps.now(),
      body,
      sig
    }
    try {
      await this.deps.send(roster.admin, envelope)
    } finally {
      setTimeout(() => this.syncing.delete(roster.room), 1_000).unref?.()
    }
  }

  private async requestSync(disk: RoomDisk, adminPeer: string): Promise<void> {
    const self = this.deps.self()
    const roomId = disk.rosters[disk.rosters.length - 1]?.room
    if (!self || !roomId || adminPeer === self.peerId || !this.canSend(adminPeer) || this.syncing.has(roomId)) return
    this.syncing.add(roomId)
    try {
      const haveEpoch = disk.rosters.length ? tipOf(disk).epoch : null
      if (disk.rosters.length === 0) return
      await this.sendFrame(disk, 'room.sync', tipOf(disk).epoch, { haveEpoch }, [adminPeer])
      this.persist(disk)
    } finally {
      setTimeout(() => this.syncing.delete(roomId), 1_000).unref?.()
    }
  }

  private async publishRoster(disk: RoomDisk, roster: RoomRoster, extra: string[]): Promise<void> {
    const self = this.requireSelf()
    const targets = [...new Set([
      ...this.reachable(roster, self.peerId),
      ...extra.filter((id) => id !== self.peerId && this.canSend(id))
    ])]
    await this.sendRoster(disk, roster, targets)
    await this.republishOwnBots(disk)
  }

  private async sendRoster(disk: RoomDisk, roster: RoomRoster, targets: string[]): Promise<void> {
    const envelope = this.sign(disk, 'room.roster', roster.epoch, { roster, directTo: targets })
    await this.fan(targets, envelope)
    this.remember(disk, envelope.id)
    this.persist(disk)
    this.deps.onRoom(roster.room)
  }

  private async sendFrame(
    disk: RoomDisk,
    type: string,
    epoch: number,
    fields: Record<string, unknown>,
    targets: string[]
  ): Promise<PeerEnvelope> {
    const envelope = this.sign(disk, type, epoch, { ...fields, directTo: targets })
    await this.fan(targets, envelope)
    this.remember(disk, envelope.id)
    return envelope
  }

  private sign(disk: RoomDisk, type: string, epoch: number, body: Record<string, unknown>, replyTo?: string): PeerEnvelope {
    const self = this.requireSelf()
    const roomId = tipOf(disk).room
    const lamport = disk.meta.lamport + 1
    disk.meta.lamport = lamport
    const id = newEnvelopeId()
    const sig = encodeBase64Url(self.sign(roomAuthBytes({
      roomId,
      epoch,
      lamport,
      from: self.peerId,
      id,
      body
    })))
    const envelope: PeerEnvelope = {
      v: 1,
      id,
      type,
      from: self.peerId,
      sender: self.peerId,
      room: roomId,
      epoch,
      lamport,
      ts: this.deps.now(),
      body,
      sig
    }
    if (replyTo) envelope.replyTo = replyTo
    return envelope
  }

  private retip(disk: RoomDisk, members: RoomMember[], name: string, admin: string): RoomRoster {
    const self = this.requireSelf()
    const tip = tipOf(disk)
    const roster = signRoster({
      room: tip.room,
      epoch: tip.epoch + 1,
      prevHash: rosterHash(tip),
      name,
      admin,
      members,
      bots: []
    }, (message) => self.sign(message))
    if (!readRoster(roster)) throw new PeerSyncError('Roster was rejected', 'room')
    disk.rosters.push(roster)
    this.pruneBots(disk, roster)
    return roster
  }

  private async republishOwnBots(disk: RoomDisk): Promise<void> {
    const self = this.deps.self()
    if (!self || disk.meta.left) return
    const mine = disk.bots.filter((item) => item.ownerPeerId === self.peerId)
    if (mine.length === 0) return
    await this.publishBots(disk, mine)
  }

  private async publishBots(disk: RoomDisk, bots: readonly RoomBotCandidate[]): Promise<void> {
    const self = this.requireSelf()
    const tip = tipOf(disk)
    const targets = this.reachable(tip, self.peerId)
    const body = {
      ownerPeerId: self.peerId,
      bots: bots.map((bot) => {
        const wire: Record<string, unknown> = {
          ownerPeerId: bot.ownerPeerId,
          ownerName: self.document.displayName,
          botId: bot.botId,
          botName: bot.botName,
          platform: bot.platform,
          mode: bot.mode
        }
        if (bot.avatar) wire.avatar = bot.avatar
        return wire
      }),
      directTo: targets
    }
    const envelope = this.sign(disk, 'room.bots_update', tip.epoch, body)
    await this.fan(targets, envelope)
    const lamport = envelope.lamport ?? disk.meta.lamport
    if (lamport === undefined) return
    const published = bots.map((bot) => ({ ...bot, ownerName: self.document.displayName, lamport }))
    disk.bots = [
      ...disk.bots.filter((item) => item.ownerPeerId !== self.peerId),
      ...published
    ]
    this.remember(disk, envelope.id)
    this.persist(disk)
    this.deps.onRoom(tip.room)
  }

  private scheduleDispatch(roomId: string, messageId: string): void {
    if (!this.deps.runLocalBot) return
    const queued = this.enqueue(() => this.planDispatch(roomId, messageId))
    void queued.then(async (turns) => {
      const runner = this.deps.runLocalBot
      if (!runner || !turns) return
      for (const turn of turns) {
        let text: string | null = null
        try {
          text = await runner(turn)
        } catch {
          text = null
        }
        if (!text || text.trim().length < 1) continue
        const clipped = text.length > PEER_ROOM_TEXT_MAX ? text.slice(0, PEER_ROOM_TEXT_MAX) : text
        await this.enqueue(() => this.emitBotMessage(turn, clipped))
      }
    })
  }

  private planDispatch(roomId: string, messageId: string) {
    if (!this.deps.runLocalBot) return null
    if (!this.cache.has(roomId) && !this.ids().includes(roomId)) return null
    const disk = this.disk(roomId)
    const self = this.deps.self()
    if (!self || disk.meta.left) return null
    const sorted = [...disk.messages].sort(compareRoomMessages)
    const lines = sorted.map((item) => this.transcriptLine(disk, item))
    const trigger = lines.find((item) => item.id === messageId)
    if (!trigger) return null
    return planRoomBotTurns({
      selfPeerId: self.peerId,
      trigger,
      transcript: lines,
      bots: disk.bots
    }).map((item) => ({
      roomId,
      botId: item.bot.botId,
      botName: item.bot.botName,
      platform: item.bot.platform,
      ownerName: item.bot.ownerName,
      causedById: messageId,
      prompt: item.prompt
    }))
  }

  private async emitBotMessage(turn: {
    roomId: string
    botId: string
    botName: string
    platform: string
    ownerName: string
    causedById: string
    prompt: string
  }, text: string): Promise<void> {
    const self = this.requireSelf()
    const disk = this.cache.get(turn.roomId) ?? (this.ids().includes(turn.roomId) ? this.disk(turn.roomId) : null)
    if (!disk) return
    const tip = tipOf(disk)
    if (disk.meta.left || !tip.members.some((item) => item.peerId === self.peerId)) return
    const advertised = disk.bots.find((item) => item.ownerPeerId === self.peerId && item.botId === turn.botId)
    if (!advertised || advertised.botName !== turn.botName) return
    const targets = this.reachable(tip, self.peerId)
    const body: Record<string, unknown> = {
      ownerPeerId: self.peerId,
      ownerName: self.document.displayName,
      botId: advertised.botId,
      botName: advertised.botName,
      botPlatform: advertised.platform,
      text,
      replyToId: turn.causedById,
      directTo: targets
    }
    if (advertised.avatar) body.avatar = advertised.avatar
    const envelope = this.sign(disk, 'room.bot_message', tip.epoch, body)
    const ok = await this.fan(targets, envelope)
    const record: RoomMessageRecord = {
      id: envelope.id,
      epoch: tip.epoch,
      lamport: envelope.lamport ?? disk.meta.lamport,
      from: self.peerId,
      text,
      ts: envelope.ts,
      receivedAt: envelope.ts,
      replyTo: turn.causedById,
      origin: 'local_user',
      tainted: false,
      trust: 'direct',
      status: ok ? 'sent' : 'failed',
      kind: 'bot',
      botId: advertised.botId,
      botName: advertised.botName,
      botPlatform: advertised.platform,
      ownerName: self.document.displayName
    }
    disk.messages.push(record)
    this.remember(disk, envelope.id)
    this.persist(disk)
    this.deps.onRoom(turn.roomId)
    this.scheduleDispatch(turn.roomId, record.id)
  }

  private async forwardMissing(disk: RoomDisk, env: PeerEnvelope, transportPeer: string): Promise<void> {
    const self = this.requireSelf()
    const tip = tipOf(disk)
    if (tip.admin !== self.peerId || env.epoch === undefined) return
    const directTo = Array.isArray(env.body.directTo) ? env.body.directTo.filter((id): id is string => typeof id === 'string') : []
    const missing = tip.members
      .map((item) => item.peerId)
      .filter((id) => id !== self.peerId && id !== env.from && id !== transportPeer && !directTo.includes(id) && this.canSend(id))
    for (const peerId of missing) await this.deps.send(peerId, env)
  }

  private pruneBots(disk: RoomDisk, roster: RoomRoster): void {
    const members = new Set(roster.members.map((item) => item.peerId))
    disk.bots = disk.bots.filter((bot) => members.has(bot.ownerPeerId))
  }

  private transcriptLine(disk: RoomDisk, record: RoomMessageRecord): RoomTranscriptLine {
    const kind = record.kind === 'bot' ? 'bot' : 'human'
    const owner = record.ownerName ?? this.nameOf(disk, record.from)
    return {
      id: record.id,
      from: record.from,
      kind,
      botId: record.botId,
      text: record.text,
      label: kind === 'bot' && record.botName ? formatOwnerBotLabel(owner, record.botName) : this.nameOf(disk, record.from),
      replyTo: record.replyTo
    }
  }

  private async fan(targets: readonly string[], envelope: PeerEnvelope): Promise<boolean> {
    if (targets.length === 0) return true
    const results = await Promise.all(targets.map((peerId) => this.deps.send(peerId, envelope)))
    return results.every(Boolean)
  }

  private reachable(roster: RoomRoster, selfId: string): string[] {
    return roster.members.map((item) => item.peerId).filter((id) => id !== selfId && this.canSend(id))
  }

  private canSend(peerId: string): boolean {
    return this.deps.isOnline(peerId) && this.deps.featuresOf(peerId).includes(PEER_ROOM_FEATURE)
  }

  private flag(roomId: string, apply: (disk: RoomDisk) => void): Promise<PeerRoomView> {
    return this.enqueue(() => {
      const disk = this.disk(roomId)
      apply(disk)
      this.persist(disk)
      this.deps.onRoom(roomId)
      return this.view(disk)
    })
  }

  private requireAdmin(roomId: string): RoomDisk {
    const self = this.requireSelf()
    const disk = this.disk(roomId)
    const tip = tipOf(disk)
    if (disk.meta.left || tip.admin !== self.peerId) throw new PeerSyncError('Only the room admin can do that', 'room')
    return disk
  }

  private requireSelf(): LocalIdentity {
    const self = this.deps.self()
    if (!self) throw new PeerSyncError('PeerSync is off', 'disabled')
    return self
  }

  private disk(roomId: string): RoomDisk {
    const cached = this.cache.get(roomId)
    if (cached) return cached
    if (!this.ids().includes(roomId)) throw new PeerSyncError('Unknown room', 'room')
    const loaded = this.storeOrThrow().load(roomId)
    this.cache.set(roomId, loaded)
    return loaded
  }

  private ids(): string[] {
    return this.storeOrThrow().listIds()
  }

  private persist(disk: RoomDisk): void {
    const roomId = disk.rosters[disk.rosters.length - 1]?.room
    if (!roomId) return
    this.cache.set(roomId, disk)
    this.storeOrThrow().save(roomId, disk)
  }

  private storeOrThrow(): RoomStore {
    if (!this.store) throw new Error('Peer rooms are not open')
    return this.store
  }

  private docFor(peerId: string): IdentityDocument | null {
    const self = this.deps.self()
    if (self && peerId === self.peerId) return self.document
    const peer = this.deps.peer(peerId)
    if (!peer) return null
    return readIdentityDocument({
      v: 1,
      idPub: peer.idPub,
      staticPub: peer.staticPub,
      displayName: peer.displayName,
      createdAt: peer.createdAt ?? peer.updatedAt
    })
  }

  private directIdPub(peerId: string): string | null {
    const self = this.deps.self()
    if (self && peerId === self.peerId) return self.document.idPub
    return this.deps.peer(peerId)?.idPub ?? null
  }

  private trustOf(peerId: string): PeerTrust {
    return this.directIdPub(peerId) ? 'direct' : 'via_admin'
  }

  private bump(disk: RoomDisk, lamport: number): void {
    disk.meta.lamport = Math.max(disk.meta.lamport, lamport) + 1
  }

  private remember(disk: RoomDisk, id: string): void {
    if (!disk.meta.seen.includes(id)) disk.meta.seen = [...disk.meta.seen, id].slice(-10_000)
  }

  private known(disk: RoomDisk, id: string): boolean {
    return disk.meta.seen.includes(id) || disk.messages.some((item) => item.id === id)
  }

  private historicalMember(disk: RoomDisk, peerId: string): boolean {
    return disk.rosters.some((roster) => roster.members.some((item) => item.peerId === peerId))
  }

  private fault(roomId: string, reason: string): void {
    this.deps.onFault?.(roomId, reason)
  }

  private summary(disk: RoomDisk): PeerRoomSummary {
    const tip = tipOf(disk)
    return {
      roomId: tip.room,
      name: tip.name,
      epoch: tip.epoch,
      memberCount: tip.members.length,
      botCount: disk.bots.length,
      muted: disk.meta.muted,
      archived: disk.meta.archived,
      left: disk.meta.left,
      equivocated: disk.meta.equivocation !== null
    }
  }

  private view(disk: RoomDisk): PeerRoomView {
    const self = this.requireSelf()
    const tip = tipOf(disk)
    const messages = [...disk.messages].sort(compareRoomMessages).map((record) => this.messageView(disk, record))
    return {
      roomId: tip.room,
      name: tip.name,
      epoch: tip.epoch,
      adminPeerId: tip.admin,
      selfAdmin: tip.admin === self.peerId && !disk.meta.left,
      joinedEpoch: disk.meta.joinedEpoch,
      members: tip.members.map((item) => ({
        peerId: item.peerId,
        displayName: item.identityDoc.displayName,
        joinedEpoch: item.joinedEpoch,
        admin: item.peerId === tip.admin,
        self: item.peerId === self.peerId,
        trust: this.trustOf(item.peerId)
      })),
      bots: disk.bots.map((item) => this.botView(item, self.peerId)),
      messages,
      proposals: disk.meta.proposals.map((item) => ({
        id: item.id,
        from: item.from,
        fromName: this.nameOf(disk, item.from),
        peerId: item.peerId,
        ts: item.ts
      })),
      muted: disk.meta.muted,
      archived: disk.meta.archived,
      left: disk.meta.left,
      equivocated: disk.meta.equivocation !== null
    }
  }

  private messageView(disk: RoomDisk, record: RoomMessageRecord): PeerRoomMessageView {
    const self = this.deps.self()?.peerId
    const view: PeerRoomMessageView = {
      id: record.id,
      roomId: tipOf(disk).room,
      epoch: record.epoch,
      lamport: record.lamport,
      from: record.from,
      senderName: this.nameOf(disk, record.from),
      text: record.text,
      ts: record.ts,
      origin: record.origin,
      tainted: record.origin === 'remote_peer' ? true : record.tainted,
      trust: record.trust,
      mine: record.from === self,
      status: record.status,
      kind: record.kind === 'bot' ? 'bot' : 'human'
    }
    if (record.kind === 'bot') {
      view.botId = record.botId
      view.botName = record.botName
      view.botPlatform = record.botPlatform
      view.ownerName = record.ownerName ?? this.nameOf(disk, record.from)
      if (view.ownerName && view.botName) view.senderName = formatOwnerBotLabel(view.ownerName, view.botName)
    }
    if (record.replyTo) view.replyTo = record.replyTo
    if (record.forwardedFrom) {
      view.forwardedFrom = {
        origin: record.forwardedFrom.origin,
        tainted: true,
        from: record.forwardedFrom.from,
        fromName: this.nameOf(disk, record.forwardedFrom.from),
        id: record.forwardedFrom.id,
        text: record.forwardedFrom.text
      }
    }
    return view
  }

  private botView(bot: RoomBotRecord, selfId: string): PeerRoomBotView {
    const view: PeerRoomBotView = {
      ownerPeerId: bot.ownerPeerId,
      ownerName: bot.ownerName,
      botId: bot.botId,
      botName: bot.botName,
      platform: bot.platform,
      mode: bot.mode,
      self: bot.ownerPeerId === selfId
    }
    if (bot.avatar) view.avatar = bot.avatar
    return view
  }

  private nameOf(disk: RoomDisk, peerId: string): string {
    for (let index = disk.rosters.length - 1; index >= 0; index -= 1) {
      const found = disk.rosters[index]?.members.find((item) => item.peerId === peerId)
      if (found) return found.identityDoc.displayName
    }
    return this.deps.peer(peerId)?.displayName ?? peerId
  }

  private enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(async () => {
      await this.ready()
      return fn()
    })
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  private ready(): Promise<void> {
    if (this.store) return Promise.resolve()
    if (!this.opening) {
      this.opening = loadPeerLogKey(this.deps.vault).then((key) => {
        this.store = new RoomStore(join(this.deps.directory, 'rooms'), key)
      }).catch((error: unknown) => {
        this.opening = null
        throw error
      })
    }
    return this.opening
  }
}

function member(peerId: string, identityDoc: IdentityDocument, joinedEpoch: number): RoomMember {
  return { peerId, identityDoc, joinedEpoch }
}

function cloneMember(value: RoomMember): RoomMember {
  return { peerId: value.peerId, identityDoc: value.identityDoc, joinedEpoch: value.joinedEpoch }
}

function tipOf(disk: RoomDisk): RoomRoster {
  const tip = disk.rosters[disk.rosters.length - 1]
  if (!tip) throw new PeerSyncError('Unknown room', 'room')
  return tip
}

function blank(roster: RoomRoster, empty = false): RoomDisk {
  const mine = roster.members.find((item) => item.joinedEpoch)
  return {
    rosters: empty ? [] : [roster],
    messages: [],
    bots: [],
    meta: {
      lamport: 0,
      muted: false,
      archived: false,
      left: false,
      joinedEpoch: mine?.joinedEpoch ?? roster.epoch,
      equivocation: null,
      seen: [],
      proposals: []
    }
  }
}

function decodePub(value: string): Uint8Array {
  return decodeBase64Url(value)
}

function forwardedOf(value: unknown): RoomForwardRecord | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as RoomForwardRecord
  if ((rec.origin !== 'local_user' && rec.origin !== 'remote_peer') || typeof rec.from !== 'string') return null
  if (typeof rec.id !== 'string' || typeof rec.text !== 'string') return null
  return { origin: rec.origin, tainted: true, from: rec.from, id: rec.id, text: rec.text }
}

function rostersFor(chain: readonly RoomRoster[], peerId: string, haveEpoch: number | null): RoomRoster[] {
  const first = chain.find((roster) => roster.members.some((item) => item.peerId === peerId))
  if (!first) return []
  const start = Math.max(first.epoch, (haveEpoch ?? first.epoch - 1) + 1)
  const out: RoomRoster[] = []
  for (const roster of chain) {
    if (roster.epoch < start) continue
    out.push(roster)
    if (!roster.members.some((item) => item.peerId === peerId)) break
  }
  return out
}
