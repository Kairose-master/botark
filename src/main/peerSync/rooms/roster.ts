/**
 * Admin-signed room rosters. A roster is accepted only when the epoch moves
 * forward by one, prevHash is the sha256 of the roster we already hold, and
 * the previous admin's Ed25519 signature verifies. Two different signed
 * bodies for the same epoch are equivocation.
 */
import { PEER_ROOM_MEMBER_MAX } from '@shared/peerSync'
import { decodeBase64Url, encodeBase64Url, safeEqual, sha256Hex } from '../../crypto/primitives'
import {
  normalizeDisplayName,
  peerIdFromPublicKey,
  readIdentityDocument,
  verifyBytes,
  type IdentityDocument
} from '../identity'

const PEER_ID = /^[A-Z2-7]{26}$/
const HASH_RE = /^[0-9a-f]{64}$/

export interface RoomMember {
  peerId: string
  identityDoc: IdentityDocument
  joinedEpoch: number
}

export interface RoomRoster {
  room: string
  epoch: number
  prevHash: string | null
  name: string
  admin: string
  members: RoomMember[]
  bots: []
  sig: string
}

export type RosterDecision =
  | { action: 'accept' }
  | { action: 'duplicate' }
  | { action: 'ignore'; reason: 'stale' | 'history' }
  | { action: 'gap'; haveEpoch: number | null }
  | { action: 'equivocation'; epoch: number; kept: string; rejected: string }
  | { action: 'reject'; reason: 'sig' | 'prev' | 'member' | 'admin' | 'direct' | 'shape' }

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalString(value))
}

function canonicalString(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Cannot canonicalize a non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalString(item)).join(',')}]`
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const keys = Object.keys(rec).filter((key) => rec[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalString(rec[key])}`).join(',')}}`
  }
  throw new TypeError('Cannot canonicalize this value')
}

export function rosterHash(roster: RoomRoster): string {
  return sha256Hex(canonicalBytes(roster))
}

export function rosterSignBytes(roster: Omit<RoomRoster, 'sig'>): Uint8Array {
  return canonicalBytes({
    admin: roster.admin,
    bots: roster.bots,
    epoch: roster.epoch,
    members: roster.members,
    name: roster.name,
    prevHash: roster.prevHash,
    room: roster.room
  })
}

export function roomAuthBytes(input: {
  roomId: string
  epoch: number
  lamport: number
  from: string
  id: string
  certId?: string
  body: Record<string, unknown>
}): Uint8Array {
  const fields: Record<string, unknown> = {
    body: input.body,
    epoch: input.epoch,
    from: input.from,
    id: input.id,
    lamport: input.lamport,
    roomId: input.roomId
  }
  if (input.certId !== undefined) fields.certId = input.certId
  return canonicalBytes(fields)
}

export function signRoster(base: Omit<RoomRoster, 'sig'>, sign: (message: Uint8Array) => Uint8Array): RoomRoster {
  const sig = encodeBase64Url(sign(rosterSignBytes(base)))
  return { ...base, bots: [], sig }
}

export function verifyRosterSignature(roster: RoomRoster, idPub: Uint8Array): boolean {
  let signature: Uint8Array
  try {
    signature = decodeBase64Url(roster.sig)
  } catch {
    return false
  }
  const { sig: _sig, ...rest } = roster
  return verifyBytes(idPub, rosterSignBytes(rest), signature)
}

export function verifyRoomAuthor(input: {
  roomId: string
  epoch: number
  lamport: number
  from: string
  id: string
  certId?: string
  body: Record<string, unknown>
  sig: string
  idPub: Uint8Array
}): boolean {
  let signature: Uint8Array
  try {
    signature = decodeBase64Url(input.sig)
  } catch {
    return false
  }
  return verifyBytes(input.idPub, roomAuthBytes(input), signature)
}

function idPubBytes(doc: IdentityDocument): Uint8Array | null {
  try {
    const raw = decodeBase64Url(doc.idPub)
    return raw.length === 32 ? raw : null
  } catch {
    return null
  }
}

function readMember(value: unknown, epoch: number): RoomMember | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  if (typeof rec.peerId !== 'string' || !PEER_ID.test(rec.peerId)) return null
  const identityDoc = readIdentityDocument(rec.identityDoc)
  if (!identityDoc) return null
  if (typeof rec.joinedEpoch !== 'number' || !Number.isSafeInteger(rec.joinedEpoch)) return null
  if (rec.joinedEpoch < 1 || rec.joinedEpoch > epoch) return null
  let derived = ''
  try {
    derived = peerIdFromPublicKey(decodeBase64Url(identityDoc.idPub))
  } catch {
    return null
  }
  if (derived !== rec.peerId) return null
  return { peerId: rec.peerId, identityDoc, joinedEpoch: rec.joinedEpoch }
}

/** Structural check. Signature and chain rules are `assessRoster`. */
export function readRoster(value: unknown): RoomRoster | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  if (typeof rec.room !== 'string' || !PEER_ID.test(rec.room)) return null
  if (typeof rec.epoch !== 'number' || !Number.isSafeInteger(rec.epoch) || rec.epoch < 1) return null
  if (rec.prevHash !== null && (typeof rec.prevHash !== 'string' || !HASH_RE.test(rec.prevHash))) return null
  if (rec.epoch === 1 && rec.prevHash !== null) return null
  if (rec.epoch !== 1 && rec.prevHash === null) return null
  let name: string
  try {
    if (typeof rec.name !== 'string') return null
    name = normalizeDisplayName(rec.name)
  } catch {
    return null
  }
  if (typeof rec.admin !== 'string' || !PEER_ID.test(rec.admin)) return null
  if (!Array.isArray(rec.members) || !Array.isArray(rec.bots)) return null
  // Bot presence is `room.bots_update`, not this array, so older room.v1 peers still accept the roster.
  if (rec.bots.length !== 0) return null
  if (rec.members.length < 1 || rec.members.length > PEER_ROOM_MEMBER_MAX) return null
  const members: RoomMember[] = []
  const seen = new Set<string>()
  for (const item of rec.members) {
    const member = readMember(item, rec.epoch)
    if (!member || seen.has(member.peerId)) return null
    seen.add(member.peerId)
    members.push(member)
  }
  if (!seen.has(rec.admin)) return null
  if (typeof rec.sig !== 'string' || rec.sig.length < 1 || rec.sig.length > 512) return null
  return {
    room: rec.room,
    epoch: rec.epoch,
    prevHash: rec.prevHash,
    name,
    admin: rec.admin,
    members,
    bots: [],
    sig: rec.sig
  }
}

export function successorOf(members: readonly RoomMember[], admin: string, requested?: string): string | null {
  const rest = members.filter((member) => member.peerId !== admin)
  if (rest.length === 0) return null
  if (requested !== undefined) return rest.some((member) => member.peerId === requested) ? requested : null
  const index = members.findIndex((member) => member.peerId === admin)
  if (index < 0) return rest[0]?.peerId ?? null
  for (let step = 1; step <= members.length; step += 1) {
    const candidate = members[(index + step) % members.length]
    if (candidate && candidate.peerId !== admin) return candidate.peerId
  }
  return null
}

function signerDoc(previous: RoomRoster | null, roster: RoomRoster): IdentityDocument | null {
  if (!previous) return roster.members.find((member) => member.peerId === roster.admin)?.identityDoc ?? null
  return previous.members.find((member) => member.peerId === previous.admin)?.identityDoc
    ?? roster.members.find((member) => member.peerId === previous.admin)?.identityDoc
    ?? null
}

function directMismatch(
  roster: RoomRoster,
  directIdPub: (peerId: string) => string | null
): boolean {
  for (const member of roster.members) {
    const known = directIdPub(member.peerId)
    if (known && known !== member.identityDoc.idPub) return true
  }
  return false
}

/**
 * Decide what to do with one signed roster.
 * `directIdPub` returns the paired identity key when we completed SAS with that peer.
 */
export function assessRoster(
  chain: readonly RoomRoster[],
  incoming: RoomRoster,
  selfId: string,
  directIdPub: (peerId: string) => string | null
): RosterDecision {
  if (directMismatch(incoming, directIdPub)) return { action: 'reject', reason: 'direct' }
  const tip = chain.length > 0 ? chain[chain.length - 1]! : null
  const self = incoming.members.find((member) => member.peerId === selfId) ?? null
  const held = chain.find((roster) => roster.room === incoming.room && roster.epoch === incoming.epoch) ?? null

  if (held) {
    if (rosterHash(held) === rosterHash(incoming)) return { action: 'duplicate' }
    const previous = chain.find((roster) => roster.epoch === incoming.epoch - 1) ?? null
    const doc = incoming.epoch === 1
      ? held.members.find((member) => member.peerId === held.admin)?.identityDoc ?? null
      : signerDoc(previous, held)
    const pub = doc ? idPubBytes(doc) : null
    if (pub && verifyRosterSignature(incoming, pub) && incoming.room === held.room) {
      return {
        action: 'equivocation',
        epoch: incoming.epoch,
        kept: rosterHash(held),
        rejected: rosterHash(incoming)
      }
    }
    return { action: 'reject', reason: 'sig' }
  }

  if (!tip) {
    if (!self) return { action: 'reject', reason: 'member' }
    const adminDoc = incoming.members.find((member) => member.peerId === incoming.admin)?.identityDoc
    const adminPub = adminDoc ? idPubBytes(adminDoc) : null
    if (!adminPub || !verifyRosterSignature(incoming, adminPub)) return { action: 'reject', reason: 'sig' }
    if (incoming.admin !== selfId && directIdPub(incoming.admin) !== adminDoc!.idPub) {
      return { action: 'reject', reason: 'admin' }
    }
    if (self.joinedEpoch < incoming.epoch) return { action: 'gap', haveEpoch: null }
    if (self.joinedEpoch > incoming.epoch) return { action: 'ignore', reason: 'history' }
    return { action: 'accept' }
  }

  if (incoming.room !== tip.room) return { action: 'reject', reason: 'shape' }
  if (incoming.epoch < tip.epoch) {
    const joined = tip.members.find((member) => member.peerId === selfId)?.joinedEpoch
      ?? chain.map((roster) => roster.members.find((member) => member.peerId === selfId)?.joinedEpoch).find((value) => value !== undefined)
    if (joined !== undefined && incoming.epoch < joined) return { action: 'ignore', reason: 'history' }
    return { action: 'ignore', reason: 'stale' }
  }
  if (incoming.epoch > tip.epoch + 1) return { action: 'gap', haveEpoch: tip.epoch }
  if (incoming.prevHash === null || !safeEqual(incoming.prevHash, rosterHash(tip))) {
    return { action: 'reject', reason: 'prev' }
  }
  const doc = signerDoc(tip, incoming)
  const pub = doc ? idPubBytes(doc) : null
  if (!pub || !verifyRosterSignature(incoming, pub)) return { action: 'reject', reason: 'sig' }
  return { action: 'accept' }
}

export function compareRoomMessages(
  a: { lamport: number; from: string; id: string },
  b: { lamport: number; from: string; id: string }
): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport
  if (a.from !== b.from) return a.from < b.from ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}
