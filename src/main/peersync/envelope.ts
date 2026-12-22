/**
 * Hand-written PeerSync envelopes. No schema library.
 * Bytes are decoded with a fatal UTF-8 decoder, so overlong and truncated
 * sequences never become a message.
 */
import { PeerSyncError } from './errors'
import { assertEd25519PublicKey, bytesToBase64Url, decodeBase64Url } from './keys'
import { normalizePeerEndpoints } from './endpoints'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export interface Hello {
  caps: string[]
  minVersion: number
  maxVersion: number
}

/** Capabilities this build can speak. Unknown names are ignored, never applied. */
export const KNOWN_CAPS = ['dm.v1', 'room.v1', 'bot.v1', 'relay.v1'] as const
/** Shared by the wire decoder and roster validation. A longer list is rejected before it is sealed. */
export const MAX_REVOKED_CERT_IDS = 1024

export const LOCAL_HELLO: Hello = { caps: ['dm.v1', 'room.v1', 'bot.v1', 'relay.v1'], minVersion: 1, maxVersion: 1 }

const PEER_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/

export interface HandshakeBody {
  hello: Hello
  signPub: Uint8Array
  signature: Uint8Array
  token?: Uint8Array
  endpoints: string[]
}

export interface RoomMemberWire {
  peerId: string
  role: 'admin' | 'member'
  joinedEpoch: number
  /** Author signing key, bound by the admin roster signature. */
  signPub: string
}

export interface RoomBotWire {
  botRef: string
  ownerPeerId: string
  displayName: string
  certId: string
}

export interface RoomRosterWire {
  roomId: string
  title: string
  epoch: number
  prevHash: string
  members: RoomMemberWire[]
  bots: RoomBotWire[]
  /** Absent when empty so a PR 3a roster frame stays byte-compatible. */
  revokedCertIds?: string[]
}

export type PeerFrame =
  | { v: 1; type: 'dm'; id: string; from: string; body: string }
  | { v: 1; type: 'ack'; id: string }
  | { v: 1; type: 'pair.accept' }
  | { v: 1; type: 'pair.revoke' }
  | { v: 1; type: 'error'; message: string }
  | { v: 1; type: 'relay.hint'; url: string }
  | {
    v: 1
    type: 'room.msg'
    id: string
    roomId: string
    epoch: number
    lamport: number
    from: string
    body: string
    sig: string
    certId?: string
    hop?: number
    directTo?: string
  }
  | ({
    v: 1
    type: 'room.roster'
    id: string
    sig: string
    directTo?: string
  } & RoomRosterWire)
  | {
    v: 1
    type: 'room.leave'
    id: string
    roomId: string
    epoch: number
    from: string
    sig: string
  }
  | {
    v: 1
    type: 'bot.cert'
    id: string
    certId: string
    roomId: string
    ownerPeerId: string
    botPubKey: string
    displayName: string
    label: string
    iat: number
    exp: number
    sig: string
    directTo?: string
  }

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/

export function encodeUtf8(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value))
}

export function decodeUtf8Json(bytes: Uint8Array): unknown {
  let text: string
  try {
    text = textDecoder.decode(bytes)
  } catch (error) {
    throw new PeerSyncError('handshake', 'PeerSync frame is not valid UTF-8', { cause: error })
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new PeerSyncError('handshake', 'PeerSync frame is not valid JSON', { cause: error })
  }
}

const KNOWN_CAP_SET = new Set<string>(KNOWN_CAPS)

export function negotiateHello(local: Hello, remote: Hello): { caps: string[]; version: number } {
  const remoteCaps = new Set(remote.caps)
  const caps: string[] = []
  for (const cap of local.caps) {
    if (!KNOWN_CAP_SET.has(cap)) continue
    if (!remoteCaps.has(cap) || caps.includes(cap)) continue
    caps.push(cap)
  }
  const version = Math.max(local.minVersion, remote.minVersion)
  const max = Math.min(local.maxVersion, remote.maxVersion)
  if (caps.length === 0 || version > max) {
    throw new PeerSyncError('handshake', 'No compatible PeerSync capability')
  }
  return { caps, version }
}

export function encodeHandshakeBody(body: HandshakeBody): Uint8Array {
  assertEd25519PublicKey(body.signPub)
  const payload: Record<string, unknown> = {
    v: 1,
    hello: {
      caps: [...body.hello.caps],
      minVersion: body.hello.minVersion,
      maxVersion: body.hello.maxVersion
    },
    signPub: bytesToBase64Url(body.signPub),
    sig: bytesToBase64Url(body.signature)
  }
  if (body.token) payload.token = bytesToBase64Url(body.token)
  if (body.endpoints.length > 0) payload.ep = [...body.endpoints]
  return encodeUtf8(payload)
}

export function decodeHandshakeBody(bytes: Uint8Array): HandshakeBody {
  const raw = decodeUtf8Json(bytes)
  if (!isRecord(raw)) throw new PeerSyncError('handshake', 'Handshake payload has an invalid shape')
  const allowed = new Set(['v', 'hello', 'signPub', 'sig', 'token', 'ep'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new PeerSyncError('handshake', 'Handshake payload has an unknown field')
  }
  if (raw.v !== 1) throw new PeerSyncError('handshake', 'Handshake payload version is unsupported')
  const hello = parseHello(raw.hello)
  const signPub = requireKey(raw.signPub, 'signing public key')
  assertEd25519PublicKey(signPub)
  const signature = requireKey(raw.sig, 'signature')
  if (signature.byteLength !== 64) throw new PeerSyncError('handshake', 'Handshake signature must be 64 bytes')
  let token: Uint8Array | undefined
  if (Object.hasOwn(raw, 'token')) {
    token = requireKey(raw.token, 'token')
    if (token.byteLength !== 32) throw new PeerSyncError('handshake', 'Handshake token must be 32 bytes')
  }
  let endpoints: string[] = []
  if (Object.hasOwn(raw, 'ep')) endpoints = normalizePeerEndpoints(asStringArray(raw.ep))
  return { hello, signPub, signature, token, endpoints }
}

export function encodeFrame(frame: PeerFrame): Uint8Array {
  if (frame.type === 'dm') {
    return encodeUtf8({ v: 1, id: frame.id, type: 'dm', from: frame.from, body: frame.body })
  }
  if (frame.type === 'ack') return encodeUtf8({ v: 1, type: 'ack', id: frame.id })
  if (frame.type === 'error') return encodeUtf8({ v: 1, type: 'error', message: frame.message })
  if (frame.type === 'room.msg') {
    const payload: Record<string, unknown> = {
      v: 1,
      type: 'room.msg',
      id: frame.id,
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      body: frame.body,
      sig: frame.sig
    }
    if (frame.certId !== undefined) payload.certId = frame.certId
    if (frame.hop !== undefined) payload.hop = frame.hop
    if (frame.directTo !== undefined) payload.directTo = frame.directTo
    return encodeUtf8(payload)
  }
  if (frame.type === 'room.roster') {
    const payload: Record<string, unknown> = {
      v: 1,
      type: 'room.roster',
      id: frame.id,
      roomId: frame.roomId,
      title: frame.title,
      epoch: frame.epoch,
      prevHash: frame.prevHash,
      members: frame.members.map((member) => ({
        peerId: member.peerId,
        role: member.role,
        joinedEpoch: member.joinedEpoch,
        signPub: member.signPub
      })),
      bots: frame.bots.map((bot) => ({
        botRef: bot.botRef,
        ownerPeerId: bot.ownerPeerId,
        displayName: bot.displayName,
        certId: bot.certId
      })),
      sig: frame.sig
    }
    if (frame.revokedCertIds && frame.revokedCertIds.length > 0) payload.revokedCertIds = [...frame.revokedCertIds]
    if (frame.directTo !== undefined) payload.directTo = frame.directTo
    return encodeUtf8(payload)
  }
  if (frame.type === 'bot.cert') {
    const payload: Record<string, unknown> = {
      v: 1,
      type: 'bot.cert',
      id: frame.id,
      certId: frame.certId,
      roomId: frame.roomId,
      ownerPeerId: frame.ownerPeerId,
      botPubKey: frame.botPubKey,
      displayName: frame.displayName,
      label: frame.label,
      iat: frame.iat,
      exp: frame.exp,
      sig: frame.sig
    }
    if (frame.directTo !== undefined) payload.directTo = frame.directTo
    return encodeUtf8(payload)
  }
  if (frame.type === 'room.leave') {
    return encodeUtf8({
      v: 1,
      type: 'room.leave',
      id: frame.id,
      roomId: frame.roomId,
      epoch: frame.epoch,
      from: frame.from,
      sig: frame.sig
    })
  }
  if (frame.type === 'relay.hint') return encodeUtf8({ v: 1, type: 'relay.hint', url: frame.url })
  return encodeUtf8({ v: 1, type: frame.type })
}

export function decodeFrame(bytes: Uint8Array): PeerFrame {
  const raw = decodeUtf8Json(bytes)
  if (!isRecord(raw)) throw new PeerSyncError('handshake', 'PeerSync frame has an invalid shape')
  if (raw.v !== 1) throw new PeerSyncError('handshake', 'PeerSync frame version is unsupported')
  const type = raw.type
  if (typeof type !== 'string') throw new PeerSyncError('handshake', 'PeerSync frame type is missing')
  if (type === 'dm') return parseDm(raw)
  if (type === 'ack') return parseAck(raw)
  if (type === 'pair.accept') return parseEmpty(raw, 'pair.accept', ['v', 'type'])
  if (type === 'pair.revoke') return parseEmpty(raw, 'pair.revoke', ['v', 'type'])
  if (type === 'error') return parseError(raw)
  if (type === 'relay.hint') return parseRelayHint(raw)
  if (type === 'room.msg') return parseRoomMsg(raw)
  if (type === 'room.roster') return parseRoomRoster(raw)
  if (type === 'room.leave') return parseRoomLeave(raw)
  if (type === 'bot.cert') return parseBotCert(raw)
  throw new PeerSyncError('unsupported', 'unsupported message type')
}

export function isBotFrame(frame: PeerFrame): boolean {
  if (frame.type === 'bot.cert') return true
  return frame.type === 'room.msg' && frame.certId !== undefined
}

export function parseHello(raw: unknown): Hello {
  if (!isRecord(raw)) throw new PeerSyncError('handshake', 'Hello has an invalid shape')
  const keys = Object.keys(raw)
  if (keys.length !== 3 || !keys.includes('caps') || !keys.includes('minVersion') || !keys.includes('maxVersion')) {
    throw new PeerSyncError('handshake', 'Hello has an invalid shape')
  }
  if (!Array.isArray(raw.caps) || raw.caps.length === 0 || raw.caps.length > 8) {
    throw new PeerSyncError('handshake', 'Hello capabilities are invalid')
  }
  const caps: string[] = []
  for (const cap of raw.caps) {
    if (typeof cap !== 'string' || cap.length === 0 || cap.length > 32) {
      throw new PeerSyncError('handshake', 'Hello capabilities are invalid')
    }
    caps.push(cap)
  }
  if (!isVersion(raw.minVersion) || !isVersion(raw.maxVersion) || raw.minVersion > raw.maxVersion) {
    throw new PeerSyncError('handshake', 'Hello version range is invalid')
  }
  return { caps, minVersion: raw.minVersion, maxVersion: raw.maxVersion }
}

function parseDm(raw: Record<string, unknown>): PeerFrame {
  const allowed = ['v', 'id', 'type', 'from', 'body']
  assertKeys(raw, allowed)
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) {
    throw new PeerSyncError('handshake', 'DM id is invalid')
  }
  if (typeof raw.from !== 'string' || raw.from.length < 8 || raw.from.length > 128 || hasLoneSurrogate(raw.from)) {
    throw new PeerSyncError('handshake', 'DM sender is invalid')
  }
  if (typeof raw.body !== 'string' || raw.body.length === 0 || raw.body.length > 16000 || hasLoneSurrogate(raw.body)) {
    throw new PeerSyncError('handshake', 'DM body is invalid')
  }
  return { v: 1, type: 'dm', id: raw.id, from: raw.from, body: raw.body }
}

function parseAck(raw: Record<string, unknown>): PeerFrame {
  assertKeys(raw, ['v', 'type', 'id'])
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) {
    throw new PeerSyncError('handshake', 'Ack id is invalid')
  }
  return { v: 1, type: 'ack', id: raw.id }
}

function parseError(raw: Record<string, unknown>): PeerFrame {
  assertKeys(raw, ['v', 'type', 'message'])
  if (typeof raw.message !== 'string' || raw.message.length === 0 || raw.message.length > 200 || hasLoneSurrogate(raw.message)) {
    throw new PeerSyncError('handshake', 'Error frame is invalid')
  }
  return { v: 1, type: 'error', message: raw.message }
}

function parseRelayHint(raw: Record<string, unknown>): PeerFrame {
  assertKeys(raw, ['v', 'type', 'url'])
  if (typeof raw.url !== 'string' || raw.url.length === 0 || raw.url.length > 300 || hasLoneSurrogate(raw.url)) {
    throw new PeerSyncError('handshake', 'Relay hint is invalid')
  }
  return { v: 1, type: 'relay.hint', url: raw.url }
}

function parseEmpty(raw: Record<string, unknown>, type: 'pair.accept' | 'pair.revoke', keys: string[]): PeerFrame {
  assertKeys(raw, keys)
  return { v: 1, type }
}

function parseRoomMsg(raw: Record<string, unknown>): PeerFrame {
  const allowed = ['v', 'type', 'id', 'roomId', 'epoch', 'lamport', 'from', 'body', 'sig', 'certId', 'hop', 'directTo']
  assertAllowed(raw, allowed)
  for (const key of ['id', 'roomId', 'epoch', 'lamport', 'from', 'body', 'sig']) {
    if (!Object.hasOwn(raw, key)) throw new PeerSyncError('room-invalid', 'Room message is missing a field')
  }
  const id = requireId(raw.id, 'Room message id')
  const roomId = requireId(raw.roomId, 'Room id')
  const from = requirePeerId(raw.from, 'Room author')
  const body = requireRoomBody(raw.body)
  const sig = requireSignature(raw.sig)
  const epoch = requireEpoch(raw.epoch)
  const lamport = requireLamport(raw.lamport)
  let certId: string | undefined
  if (Object.hasOwn(raw, 'certId')) certId = requireId(raw.certId, 'Room cert id')
  let hop: number | undefined
  if (Object.hasOwn(raw, 'hop')) hop = requireHop(raw.hop)
  let directTo: string | undefined
  if (Object.hasOwn(raw, 'directTo')) directTo = requirePeerId(raw.directTo, 'Room direct recipient')
  return {
    v: 1,
    type: 'room.msg',
    id,
    roomId,
    epoch,
    lamport,
    from,
    body,
    sig,
    ...(certId !== undefined ? { certId } : {}),
    ...(hop !== undefined ? { hop } : {}),
    ...(directTo !== undefined ? { directTo } : {})
  }
}

function parseRoomRoster(raw: Record<string, unknown>): PeerFrame {
  const allowed = ['v', 'type', 'id', 'roomId', 'title', 'epoch', 'prevHash', 'members', 'bots', 'sig', 'revokedCertIds', 'directTo']
  assertAllowed(raw, allowed)
  for (const key of ['id', 'roomId', 'title', 'epoch', 'prevHash', 'members', 'bots', 'sig']) {
    if (!Object.hasOwn(raw, key)) throw new PeerSyncError('room-invalid', 'Room roster is missing a field')
  }
  const id = requireId(raw.id, 'Room roster id')
  const roomId = requireId(raw.roomId, 'Room id')
  const title = requireTitle(raw.title)
  const epoch = requireEpoch(raw.epoch)
  const prevHash = requireHash(raw.prevHash)
  const sig = requireSignature(raw.sig)
  const members = parseMembers(raw.members, epoch)
  const bots = parseBots(raw.bots)
  if (members.length + bots.length > 16) throw new PeerSyncError('room-full', 'Room roster is over the participant cap')
  let revokedCertIds: string[] | undefined
  if (Object.hasOwn(raw, 'revokedCertIds')) revokedCertIds = parseRevoked(raw.revokedCertIds)
  let directTo: string | undefined
  if (Object.hasOwn(raw, 'directTo')) directTo = requirePeerId(raw.directTo, 'Room direct recipient')
  return {
    v: 1,
    type: 'room.roster',
    id,
    roomId,
    title,
    epoch,
    prevHash,
    members,
    bots,
    sig,
    ...(revokedCertIds && revokedCertIds.length > 0 ? { revokedCertIds } : {}),
    ...(directTo !== undefined ? { directTo } : {})
  }
}

function parseBotCert(raw: Record<string, unknown>): PeerFrame {
  const forbidden = ['botId', 'accountId', 'sessionId', 'hermesSessionKey', 'seed']
  if (forbidden.some((key) => Object.hasOwn(raw, key))) {
    throw new PeerSyncError('room-invalid', 'Bot certificate carries a forbidden field')
  }
  const allowed = ['v', 'type', 'id', 'certId', 'roomId', 'ownerPeerId', 'botPubKey', 'displayName', 'label', 'iat', 'exp', 'sig', 'directTo']
  assertAllowed(raw, allowed)
  for (const key of ['id', 'certId', 'roomId', 'ownerPeerId', 'botPubKey', 'displayName', 'label', 'iat', 'exp', 'sig']) {
    if (!Object.hasOwn(raw, key)) throw new PeerSyncError('room-invalid', 'Bot certificate is missing a field')
  }
  const botPubKey = requireSignPub(raw.botPubKey)
  const iat = requireCertTime(raw.iat)
  const exp = requireCertTime(raw.exp)
  if (exp <= iat || exp - iat > 30 * 24 * 60 * 60 * 1000) {
    throw new PeerSyncError('room-invalid', 'Bot certificate lifetime is invalid')
  }
  let directTo: string | undefined
  if (Object.hasOwn(raw, 'directTo')) directTo = requirePeerId(raw.directTo, 'Bot certificate recipient')
  return {
    v: 1,
    type: 'bot.cert',
    id: requireId(raw.id, 'Bot certificate id'),
    certId: requireId(raw.certId, 'Room cert id'),
    roomId: requireId(raw.roomId, 'Room id'),
    ownerPeerId: requirePeerId(raw.ownerPeerId, 'Bot owner'),
    botPubKey,
    displayName: requireTitle(raw.displayName),
    label: requireTitle(raw.label),
    iat,
    exp,
    sig: requireSignature(raw.sig),
    ...(directTo !== undefined ? { directTo } : {})
  }
}

function parseRoomLeave(raw: Record<string, unknown>): PeerFrame {
  assertKeys(raw, ['v', 'type', 'id', 'roomId', 'epoch', 'from', 'sig'])
  return {
    v: 1,
    type: 'room.leave',
    id: requireId(raw.id, 'Room leave id'),
    roomId: requireId(raw.roomId, 'Room id'),
    epoch: requireEpoch(raw.epoch),
    from: requirePeerId(raw.from, 'Room author'),
    sig: requireSignature(raw.sig)
  }
}

function parseMembers(value: unknown, epoch: number): RoomMemberWire[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    throw new PeerSyncError('room-invalid', 'Room members are invalid')
  }
  const members: RoomMemberWire[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) throw new PeerSyncError('room-invalid', 'Room member is invalid')
    assertKeys(item, ['peerId', 'role', 'joinedEpoch', 'signPub'])
    const peerId = requirePeerId(item.peerId, 'Room member')
    if (seen.has(peerId)) throw new PeerSyncError('room-invalid', 'Room member is duplicated')
    seen.add(peerId)
    if (item.role !== 'admin' && item.role !== 'member') {
      throw new PeerSyncError('room-invalid', 'Room member role is invalid')
    }
    const joinedEpoch = requireEpoch(item.joinedEpoch)
    if (joinedEpoch > epoch) throw new PeerSyncError('room-epoch', 'Room member joined in the future')
    const signPub = requireSignPub(item.signPub)
    members.push({ peerId, role: item.role, joinedEpoch, signPub })
  }
  if (members.filter((member) => member.role === 'admin').length !== 1) {
    throw new PeerSyncError('room-invalid', 'Room roster must have one admin')
  }
  return members
}

function parseBots(value: unknown): RoomBotWire[] {
  if (!Array.isArray(value) || value.length > 16) throw new PeerSyncError('room-invalid', 'Room bots are invalid')
  const bots: RoomBotWire[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) throw new PeerSyncError('room-invalid', 'Room bot is invalid')
    const forbidden = ['sessionId', 'hermesSessionKey', 'accountId', 'account', 'token', 'botId']
    if (forbidden.some((key) => Object.hasOwn(item, key))) {
      throw new PeerSyncError('room-invalid', 'Room bot carries a forbidden field')
    }
    assertKeys(item, ['botRef', 'ownerPeerId', 'displayName', 'certId'])
    const botRef = requireId(item.botRef, 'Room bot ref')
    if (seen.has(botRef)) throw new PeerSyncError('room-invalid', 'Room bot is duplicated')
    seen.add(botRef)
    const displayName = requireTitle(item.displayName)
    bots.push({
      botRef,
      ownerPeerId: requirePeerId(item.ownerPeerId, 'Room bot owner'),
      displayName,
      certId: requireId(item.certId, 'Room cert id')
    })
  }
  return bots
}

function assertAllowed(raw: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw new PeerSyncError('room-invalid', 'Room frame has an unknown field')
  }
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new PeerSyncError('room-invalid', `${label} is invalid`)
  }
  return value
}

function requirePeerId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !PEER_ID_PATTERN.test(value)) {
    throw new PeerSyncError('room-invalid', `${label} is invalid`)
  }
  return value
}

function requireSignPub(value: unknown): string {
  if (typeof value !== 'string' || !PEER_ID_PATTERN.test(value)) {
    throw new PeerSyncError('room-invalid', 'Room signing key is invalid')
  }
  const decoded = decodeBase64Url(value, 32)
  if (!decoded) throw new PeerSyncError('room-invalid', 'Room signing key is invalid')
  assertEd25519PublicKey(decoded)
  return value
}

function requireSignature(value: unknown): string {
  if (typeof value !== 'string') throw new PeerSyncError('room-signature', 'Room signature is invalid')
  const decoded = decodeBase64Url(value, 64)
  if (!decoded) throw new PeerSyncError('room-signature', 'Room signature is invalid')
  return value
}

function requireHash(value: unknown): string {
  if (typeof value !== 'string') throw new PeerSyncError('room-invalid', 'Room previous hash is invalid')
  const decoded = decodeBase64Url(value, 32)
  if (!decoded) throw new PeerSyncError('room-invalid', 'Room previous hash is invalid')
  return value
}

function parseRevoked(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_REVOKED_CERT_IDS) throw new PeerSyncError('room-invalid', 'Room revoked certs are invalid')
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const id = requireId(item, 'Room cert id')
    if (seen.has(id)) throw new PeerSyncError('room-invalid', 'Room revoked cert is duplicated')
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function requireHop(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new PeerSyncError('room-invalid', 'Bot hop is invalid')
  }
  return value
}

function requireCertTime(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 10_000_000_000_000) {
    throw new PeerSyncError('room-invalid', 'Bot certificate lifetime is invalid')
  }
  return value
}

function requireEpoch(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 10_000) {
    throw new PeerSyncError('room-epoch', 'Room epoch is invalid')
  }
  return value
}

function requireLamport(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new PeerSyncError('room-invalid', 'Room lamport clock is invalid')
  }
  return value
}

function requireRoomBody(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16000 || hasLoneSurrogate(value)) {
    throw new PeerSyncError('room-invalid', 'Room body is invalid')
  }
  return value
}

function requireTitle(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 80 || hasLoneSurrogate(value)) {
    throw new PeerSyncError('room-invalid', 'Room title is invalid')
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) throw new PeerSyncError('room-invalid', 'Room title is invalid')
  }
  return value
}

function assertKeys(raw: Record<string, unknown>, allowed: string[]): void {
  const keys = Object.keys(raw)
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new PeerSyncError('handshake', 'PeerSync frame has an unknown field')
  }
}

function requireKey(value: unknown, label: string): Uint8Array {
  if (typeof value !== 'string') throw new PeerSyncError('handshake', `Handshake ${label} is invalid`)
  const size = label === 'signature' ? 64 : 32
  const decoded = decodeBase64Url(value, size)
  if (!decoded) throw new PeerSyncError('handshake', `Handshake ${label} is invalid`)
  return decoded
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new PeerSyncError('invite-endpoint', 'Endpoints must be an array of host:port strings')
  }
  return value
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 255
}

/** First websocket frame. `v` must be 1 and unknown fields are rejected. */
export function decodeHeader(bytes: Uint8Array): 'pair' | 'reconnect' {
  const raw = decodeUtf8Json(bytes)
  if (!isRecord(raw)) throw new PeerSyncError('handshake', 'Handshake header is invalid')
  const keys = Object.keys(raw)
  if (keys.length !== 2 || !keys.includes('v') || !keys.includes('type')) {
    throw new PeerSyncError('handshake', 'Handshake header is invalid')
  }
  if (raw.v !== 1) throw new PeerSyncError('handshake', 'Handshake header version is unsupported')
  if (typeof raw.type !== 'string' || hasLoneSurrogate(raw.type)) {
    throw new PeerSyncError('handshake', 'Handshake header is invalid')
  }
  if (raw.type === 'pair' || raw.type === 'reconnect') return raw.type
  throw new PeerSyncError('handshake', 'Handshake header is invalid')
}

/** True when a UTF-16 string contains an unpaired surrogate. */
export function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
