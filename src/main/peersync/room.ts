/**
 * RoomRoster chain, author signatures, and ordering.
 * Signatures use the profile Ed25519 key. Noise on a forwarding hop is not an
 * author proof: `directTo` frames still have to verify `sig` against `from`.
 */
import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { MAX_REVOKED_CERT_IDS, type RoomBotWire, type RoomMemberWire, type RoomRosterWire } from './envelope'
import { PeerSyncError } from './errors'
import { bytesToBase64Url, decodeBase64Url } from './keys'

export const ROOM_PARTICIPANT_CAP = 16
export const ZERO_PREV_HASH = bytesToBase64Url(new Uint8Array(32))
/** A room clock may jump at most this far ahead of the local value. */
export const LAMPORT_SKEW = 1_000_000
/** Leave room for a later `+ 1` that is still a safe integer. */
export const LAMPORT_CEILING = Number.MAX_SAFE_INTEGER - 1

/** Reject a lamport that would brick the room clock or skip far ahead of it. */
export function lamportAllowed(current: number, incoming: number): boolean {
  return Number.isSafeInteger(current)
    && Number.isSafeInteger(incoming)
    && incoming >= 1
    && incoming <= LAMPORT_CEILING
    && incoming <= current + LAMPORT_SKEW
}

const ROSTER_DOMAIN = 'botark/peer-sync/room-roster/v1\0'
const MESSAGE_DOMAIN = 'botark/peer-sync/room-msg/v1\0'
const BOT_MESSAGE_DOMAIN = 'botark/peer-sync/room-bot-msg/v1\0'
const LEAVE_DOMAIN = 'botark/peer-sync/room-leave/v1\0'

export interface RoomRoster extends RoomRosterWire {}
export interface RoomMember extends RoomMemberWire {}
export interface RoomBot extends RoomBotWire {}

export interface RoomMessageBody {
  roomId: string
  epoch: number
  lamport: number
  from: string
  id: string
  body: string
  certId?: string
  /** Present only on a bot-authored message, and covered by that signature. */
  hop?: number
}

export interface RoomLeaveBody {
  roomId: string
  epoch: number
  from: string
  id: string
}

export function canonicalRoster(roster: RoomRoster): string {
  const members = [...roster.members].sort((a, b) => compareText(a.peerId, b.peerId))
  const bots = [...roster.bots].sort((a, b) => compareText(a.botRef, b.botRef))
  const payload: Record<string, unknown> = {
    bots: bots.map((bot) => ({
      botRef: bot.botRef,
      certId: bot.certId,
      displayName: bot.displayName,
      ownerPeerId: bot.ownerPeerId
    })),
    epoch: roster.epoch,
    members: members.map((member) => ({
      joinedEpoch: member.joinedEpoch,
      peerId: member.peerId,
      role: member.role,
      signPub: member.signPub
    })),
    prevHash: roster.prevHash,
    roomId: roster.roomId,
    title: roster.title
  }
  const revoked = revokedList(roster.revokedCertIds)
  if (revoked.length > 0) payload.revokedCertIds = revoked
  return JSON.stringify(payload)
}

export function hashRoster(roster: RoomRoster): string {
  return hashCanonical(canonicalRoster(roster))
}

export function canonicalMessage(message: RoomMessageBody): string {
  const payload: Record<string, unknown> = { body: message.body }
  if (message.certId !== undefined) payload.certId = message.certId
  payload.epoch = message.epoch
  payload.from = message.from
  if (message.hop !== undefined) payload.hop = message.hop
  payload.id = message.id
  payload.lamport = message.lamport
  payload.roomId = message.roomId
  return JSON.stringify(payload)
}

export function canonicalLeave(leave: RoomLeaveBody): string {
  return JSON.stringify({
    epoch: leave.epoch,
    from: leave.from,
    id: leave.id,
    roomId: leave.roomId
  })
}

export function signRoster(key: KeyObject, roster: RoomRoster): string {
  return bytesToBase64Url(new Uint8Array(sign(null, domainBytes(ROSTER_DOMAIN, canonicalRoster(roster)), key)))
}

export function verifyRosterSignature(signPub: string, roster: RoomRoster, signature: string): boolean {
  return verifyText(signPub, domainBytes(ROSTER_DOMAIN, canonicalRoster(roster)), signature)
}

export function signRoomMessage(key: KeyObject, message: RoomMessageBody): string {
  return bytesToBase64Url(new Uint8Array(sign(null, domainBytes(MESSAGE_DOMAIN, canonicalMessage(message)), key)))
}

export function verifyRoomMessage(signPub: string, message: RoomMessageBody, signature: string): boolean {
  return verifyText(signPub, domainBytes(MESSAGE_DOMAIN, canonicalMessage(message)), signature)
}

export function signBotRoomMessage(key: KeyObject, message: RoomMessageBody): string {
  if (message.certId === undefined || message.hop === undefined) {
    throw new PeerSyncError('room-invalid', 'Bot message is missing cert or hop')
  }
  return bytesToBase64Url(new Uint8Array(sign(null, domainBytes(BOT_MESSAGE_DOMAIN, canonicalMessage(message)), key)))
}

export function verifyBotRoomMessage(signPub: string, message: RoomMessageBody, signature: string): boolean {
  if (message.certId === undefined || message.hop === undefined) return false
  return verifyText(signPub, domainBytes(BOT_MESSAGE_DOMAIN, canonicalMessage(message)), signature)
}

export function signRoomLeave(key: KeyObject, leave: RoomLeaveBody): string {
  return bytesToBase64Url(new Uint8Array(sign(null, domainBytes(LEAVE_DOMAIN, canonicalLeave(leave)), key)))
}

export function verifyRoomLeave(signPub: string, leave: RoomLeaveBody, signature: string): boolean {
  return verifyText(signPub, domainBytes(LEAVE_DOMAIN, canonicalLeave(leave)), signature)
}

export function adminOf(roster: RoomRoster): RoomMember {
  const admins = roster.members.filter((member) => member.role === 'admin')
  if (admins.length !== 1) throw new PeerSyncError('room-invalid', 'Room roster must have one admin')
  return admins[0]!
}

export function participantCount(roster: RoomRoster): number {
  return roster.members.length + roster.bots.length
}

/** Epoch 1 must cite 32 zero bytes. Later epochs must cite the parent roster hash. */
export function assertPrevHash(roster: RoomRoster, parent: RoomRoster | null): void {
  if (roster.epoch === 1) {
    if (parent) throw new PeerSyncError('room-epoch', 'Room epoch 1 cannot follow another roster')
    if (roster.prevHash !== ZERO_PREV_HASH) {
      throw new PeerSyncError('room-epoch', 'Room epoch 1 previous hash must be all zeros')
    }
    return
  }
  if (!parent) throw new PeerSyncError('room-epoch', 'Room roster is missing its parent')
  if (roster.epoch !== parent.epoch + 1) throw new PeerSyncError('room-epoch', 'Room epoch is not the next epoch')
  if (roster.prevHash !== hashRoster(parent)) {
    throw new PeerSyncError('room-epoch', 'Room previous hash does not match the parent roster')
  }
  if (roster.roomId !== parent.roomId) throw new PeerSyncError('room-invalid', 'Room id changed')
}

/**
 * A successor roster may rename, add, or remove members, and may change one
 * member's role (admin handoff). It may not rewrite a member's join epoch or
 * signing key, and it may not exceed 16 participants.
 * `revokedCertIds` only grows. A bot row that stays keeps its cert and owner.
 */
export function assertRosterSuccession(parent: RoomRoster, next: RoomRoster): void {
  assertPrevHash(next, parent)
  assertRosterShape(next)
  if (participantCount(next) > ROOM_PARTICIPANT_CAP) {
    throw new PeerSyncError('room-full', 'Room roster is over the participant cap')
  }
  const previous = new Map(parent.members.map((member) => [member.peerId, member]))
  for (const member of next.members) {
    const prior = previous.get(member.peerId)
    if (!prior) {
      if (member.joinedEpoch !== next.epoch) {
        throw new PeerSyncError('room-epoch', 'A new room member must join at this epoch')
      }
      continue
    }
    if (prior.joinedEpoch !== member.joinedEpoch || prior.signPub !== member.signPub) {
      throw new PeerSyncError('room-invalid', 'Room member history was rewritten')
    }
  }
  const parentRevoked = new Set(revokedList(parent.revokedCertIds))
  const nextRevoked = new Set(revokedList(next.revokedCertIds))
  for (const certId of parentRevoked) {
    if (!nextRevoked.has(certId)) throw new PeerSyncError('room-invalid', 'Room revoked certs shrank')
  }
  const parentBots = new Map(parent.bots.map((bot) => [bot.botRef, bot]))
  for (const bot of next.bots) {
    const prior = parentBots.get(bot.botRef)
    if (!prior) continue
    if (prior.certId !== bot.certId || prior.ownerPeerId !== bot.ownerPeerId || prior.displayName !== bot.displayName) {
      throw new PeerSyncError('room-invalid', 'Room bot history was rewritten')
    }
  }
}

/** Bots name a current member, and a revoked cert cannot sit on the roster. */
export function assertRosterShape(roster: RoomRoster): void {
  if (participantCount(roster) > ROOM_PARTICIPANT_CAP) {
    throw new PeerSyncError('room-full', 'Room roster is over the participant cap')
  }
  const rawRevoked = roster.revokedCertIds ?? []
  if (rawRevoked.length > MAX_REVOKED_CERT_IDS) {
    throw new PeerSyncError('room-invalid', 'Room revoked certs are over the limit')
  }
  if (new Set(rawRevoked).size !== rawRevoked.length) {
    throw new PeerSyncError('room-invalid', 'Room revoked cert is duplicated')
  }
  const revoked = revokedList(rawRevoked)
  const revokedSet = new Set(revoked)
  const members = new Set(roster.members.map((member) => member.peerId))
  const certs = new Set<string>()
  const refs = new Set<string>()
  for (const bot of roster.bots) {
    if (refs.has(bot.botRef) || certs.has(bot.certId)) {
      throw new PeerSyncError('room-invalid', 'Room bot is duplicated')
    }
    refs.add(bot.botRef)
    certs.add(bot.certId)
    if (revokedSet.has(bot.certId)) throw new PeerSyncError('room-invalid', 'Room bot certificate is revoked')
    if (!members.has(bot.ownerPeerId)) throw new PeerSyncError('room-invalid', 'Room bot owner is not a member')
  }
}

/** Sorted unique ids. Empty stays empty so a PR 3a roster hash does not change. */
export function revokedList(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return []
  return [...new Set(ids)].sort(compareText)
}

export function unionRevoked(parent: readonly string[] | undefined, next: readonly string[] | undefined): string[] {
  return revokedList([...(parent ?? []), ...(next ?? [])])
}

export function normalizeRoomTitle(title: string): string {
  if (typeof title !== 'string') throw new PeerSyncError('room-invalid', 'Room title is invalid')
  const trimmed = title.trim()
  if (trimmed.length === 0 || trimmed.length > 80) throw new PeerSyncError('room-invalid', 'Room title is invalid')
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) throw new PeerSyncError('room-invalid', 'Room title is invalid')
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = trimmed.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new PeerSyncError('room-invalid', 'Room title is invalid')
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new PeerSyncError('room-invalid', 'Room title is invalid')
    }
  }
  return trimmed
}

export function compareRoomOrder(
  a: { lamport: number; from: string; id: string },
  b: { lamport: number; from: string; id: string }
): number {
  if (a.lamport !== b.lamport) return a.lamport < b.lamport ? -1 : 1
  const from = compareText(a.from, b.from)
  if (from !== 0) return from
  return compareText(a.id, b.id)
}

export function assertPinnedMemberKeys(
  roster: RoomRoster,
  pinnedSignPub: (peerId: string) => string | null
): void {
  for (const member of roster.members) {
    const pinned = pinnedSignPub(member.peerId)
    if (pinned !== null && pinned !== member.signPub) {
      throw new PeerSyncError('peer-pinned', 'Room roster rebinds a pinned signing key')
    }
  }
}

function hashCanonical(canonical: string): string {
  return bytesToBase64Url(new Uint8Array(createHash('sha256').update(canonical, 'utf8').digest()))
}

function domainBytes(domain: string, canonical: string): Buffer {
  return Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(canonical, 'utf8')])
}

function verifyText(signPub: string, message: Buffer, signature: string): boolean {
  const publicBytes = decodeBase64Url(signPub, 32)
  const sig = decodeBase64Url(signature, 64)
  if (!publicBytes || !sig) return false
  try {
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: signPub },
      format: 'jwk'
    })
    return verify(null, message, publicKey, sig)
  } catch {
    return false
  }
}

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
