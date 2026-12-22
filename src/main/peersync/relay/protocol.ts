/**
 * Relay control plane and opaque routing frames.
 *
 * Registration is a challenge-response signed by the peer's existing Ed25519
 * key. After that the relay forwards binary frames and never inspects the
 * Noise payload. Domain separation keeps a relay signature from being reused
 * as a handshake, roster, or BotCert signature.
 */
import { createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { PeerSyncError } from '../errors'
import {
  assertEd25519PublicKey,
  assertX25519PublicKey,
  bytesToBase64Url,
  decodeBase64Url,
  peerIdFromPublicKeys
} from '../keys'
import { PEER_SYNC_MAX_PAYLOAD } from '../limits'
import { RELAY_CHALLENGE_BYTES, RELAY_HEADER_BYTES, RELAY_IAT_SKEW_MS, RELAY_REGISTER_MAX_BYTES } from './limits'

export const RELAY_REGISTER_DOMAIN = 'botark/peer-sync/relay-register/v1\0'
export const RELAY_SEND = 0x01
export const RELAY_RECV = 0x02
export const RELAY_CLOSE = 0x03
export const RELAY_CLOSE_RECV = 0x04
export const PEER_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/

const textDecoder = new TextDecoder('utf-8', { fatal: true })

export interface RelayChallenge {
  v: 1
  type: 'relay.challenge'
  nonce: string
}

export interface RelayRegister {
  v: 1
  type: 'relay.register'
  peerId: string
  staticPub: string
  signPub: string
  nonce: string
  iat: number
  sig: string
}

export interface RelayOk {
  v: 1
  type: 'relay.ok'
}

export function newChallengeNonce(): Uint8Array {
  return new Uint8Array(randomBytes(RELAY_CHALLENGE_BYTES))
}

export function encodeChallenge(nonce: Uint8Array): string {
  return JSON.stringify({ v: 1, type: 'relay.challenge', nonce: bytesToBase64Url(nonce) } satisfies RelayChallenge)
}

export function encodeOk(): string {
  return JSON.stringify({ v: 1, type: 'relay.ok' } satisfies RelayOk)
}

export function relayRegisterBytes(peerId: string, nonce: Uint8Array, iat: number): Uint8Array {
  if (!PEER_ID_PATTERN.test(peerId)) throw new PeerSyncError('peer-invalid', 'Peer id is not canonical')
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== RELAY_CHALLENGE_BYTES) {
    throw new PeerSyncError('handshake', 'Relay challenge nonce must be 32 bytes')
  }
  if (!Number.isSafeInteger(iat) || iat < 1) throw new PeerSyncError('handshake', 'Relay timestamp is invalid')
  return Buffer.concat([
    Buffer.from(RELAY_REGISTER_DOMAIN, 'utf8'),
    Buffer.from(peerId, 'utf8'),
    Buffer.from([0]),
    Buffer.from(nonce),
    Buffer.from([0]),
    Buffer.from(String(iat), 'utf8')
  ])
}

export function signRelayRegister(key: KeyObject, peerId: string, nonce: Uint8Array, iat: number): Uint8Array {
  return new Uint8Array(sign(null, Buffer.from(relayRegisterBytes(peerId, nonce, iat)), key))
}

export function verifyRelayRegister(
  signPub: Uint8Array,
  peerId: string,
  nonce: Uint8Array,
  iat: number,
  signature: Uint8Array
): boolean {
  assertEd25519PublicKey(signPub)
  if (signature.byteLength !== 64) return false
  const publicKey = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: bytesToBase64Url(signPub) },
    format: 'jwk'
  })
  return verify(null, Buffer.from(relayRegisterBytes(peerId, nonce, iat)), publicKey, signature)
}

export function encodeRegister(input: {
  peerId: string
  staticPublicKey: Uint8Array
  signingPublicKey: Uint8Array
  nonce: Uint8Array
  iat: number
  signature: Uint8Array
}): string {
  return JSON.stringify({
    v: 1,
    type: 'relay.register',
    peerId: input.peerId,
    staticPub: bytesToBase64Url(input.staticPublicKey),
    signPub: bytesToBase64Url(input.signingPublicKey),
    nonce: bytesToBase64Url(input.nonce),
    iat: input.iat,
    sig: bytesToBase64Url(input.signature)
  } satisfies RelayRegister)
}

export function decodeChallenge(text: string): Uint8Array {
  const raw = parseJson(text)
  if (!isRecord(raw) || raw.v !== 1 || raw.type !== 'relay.challenge' || typeof raw.nonce !== 'string') {
    throw new PeerSyncError('handshake', 'Relay challenge is invalid')
  }
  if (Object.keys(raw).length !== 3) throw new PeerSyncError('handshake', 'Relay challenge is invalid')
  const nonce = decodeBase64Url(raw.nonce, RELAY_CHALLENGE_BYTES)
  if (!nonce) throw new PeerSyncError('handshake', 'Relay challenge nonce is invalid')
  return nonce
}

export function decodeOk(text: string): void {
  const raw = parseJson(text)
  if (!isRecord(raw) || raw.v !== 1 || raw.type !== 'relay.ok' || Object.keys(raw).length !== 2) {
    throw new PeerSyncError('handshake', 'Relay registration was rejected')
  }
}

export interface VerifiedRegistration {
  peerId: string
  staticPublicKey: Uint8Array
  signingPublicKey: Uint8Array
}

/**
 * Verify a registration against the challenge this connection issued.
 * Wrong signature, replayed nonce, mismatched peerId, and expired iat all fail.
 */
export function verifyRegistration(
  text: string,
  expectedNonce: Uint8Array,
  now: number
): VerifiedRegistration {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > RELAY_REGISTER_MAX_BYTES) {
    throw new PeerSyncError('handshake', 'Relay registration is invalid')
  }
  const raw = parseJson(text)
  if (!isRecord(raw) || raw.v !== 1 || raw.type !== 'relay.register') {
    throw new PeerSyncError('handshake', 'Relay registration is invalid')
  }
  const allowed = ['v', 'type', 'peerId', 'staticPub', 'signPub', 'nonce', 'iat', 'sig']
  if (Object.keys(raw).length !== allowed.length || allowed.some((key) => !Object.hasOwn(raw, key))) {
    throw new PeerSyncError('handshake', 'Relay registration is invalid')
  }
  if (typeof raw.peerId !== 'string' || !PEER_ID_PATTERN.test(raw.peerId)) {
    throw new PeerSyncError('peer-invalid', 'Peer id is not canonical')
  }
  if (typeof raw.staticPub !== 'string' || typeof raw.signPub !== 'string' || typeof raw.nonce !== 'string' || typeof raw.sig !== 'string') {
    throw new PeerSyncError('handshake', 'Relay registration is invalid')
  }
  if (typeof raw.iat !== 'number' || !Number.isSafeInteger(raw.iat) || raw.iat < 1) {
    throw new PeerSyncError('handshake', 'Relay timestamp is invalid')
  }
  if (raw.iat > now + RELAY_IAT_SKEW_MS || now - raw.iat > RELAY_IAT_SKEW_MS) {
    throw new PeerSyncError('handshake', 'Relay timestamp is expired')
  }
  const nonce = decodeBase64Url(raw.nonce, RELAY_CHALLENGE_BYTES)
  if (!nonce || nonce.byteLength !== expectedNonce.byteLength || !timingEqual(nonce, expectedNonce)) {
    throw new PeerSyncError('handshake', 'Relay challenge was replayed or mismatched')
  }
  const staticPublicKey = decodeBase64Url(raw.staticPub, 32)
  const signingPublicKey = decodeBase64Url(raw.signPub, 32)
  const signature = decodeBase64Url(raw.sig, 64)
  if (!staticPublicKey || !signingPublicKey || !signature) {
    throw new PeerSyncError('handshake', 'Relay registration keys are invalid')
  }
  assertX25519PublicKey(staticPublicKey)
  assertEd25519PublicKey(signingPublicKey)
  const derived = peerIdFromPublicKeys(staticPublicKey, signingPublicKey)
  if (derived !== raw.peerId) {
    throw new PeerSyncError('peer-pinned', 'Relay peerId does not match the public keys')
  }
  if (!verifyRelayRegister(signingPublicKey, raw.peerId, nonce, raw.iat, signature)) {
    throw new PeerSyncError('handshake', 'Relay registration signature is invalid')
  }
  return { peerId: raw.peerId, staticPublicKey, signingPublicKey }
}

export function encodeRelayFrame(kind: typeof RELAY_SEND | typeof RELAY_RECV, peerId: string, payload: Uint8Array): Uint8Array {
  if (!PEER_ID_PATTERN.test(peerId)) throw new PeerSyncError('peer-invalid', 'Peer id is not canonical')
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > PEER_SYNC_MAX_PAYLOAD) {
    throw new PeerSyncError('handshake', 'Relay payload is invalid')
  }
  const out = new Uint8Array(RELAY_HEADER_BYTES + payload.byteLength)
  out[0] = kind
  out.set(Buffer.from(peerId, 'ascii'), 1)
  out.set(payload, RELAY_HEADER_BYTES)
  return out
}

/** Header-only close/reset. The relay forwards it so the remote virtual socket drops too. */
export function encodeRelayClose(kind: typeof RELAY_CLOSE | typeof RELAY_CLOSE_RECV, peerId: string): Uint8Array {
  if (!PEER_ID_PATTERN.test(peerId)) throw new PeerSyncError('peer-invalid', 'Peer id is not canonical')
  const out = new Uint8Array(RELAY_HEADER_BYTES)
  out[0] = kind
  out.set(Buffer.from(peerId, 'ascii'), 1)
  return out
}

export function decodeRelayFrame(bytes: Uint8Array): { kind: number; peerId: string; payload: Uint8Array } {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < RELAY_HEADER_BYTES) {
    throw new PeerSyncError('handshake', 'Relay frame is invalid')
  }
  const kind = bytes[0]!
  const close = kind === RELAY_CLOSE || kind === RELAY_CLOSE_RECV
  if (kind !== RELAY_SEND && kind !== RELAY_RECV && !close) {
    throw new PeerSyncError('handshake', 'Relay frame is invalid')
  }
  if (close && bytes.byteLength !== RELAY_HEADER_BYTES) {
    throw new PeerSyncError('handshake', 'Relay frame is invalid')
  }
  if (!close && bytes.byteLength <= RELAY_HEADER_BYTES) {
    throw new PeerSyncError('handshake', 'Relay frame is invalid')
  }
  const peerId = Buffer.from(bytes.subarray(1, RELAY_HEADER_BYTES)).toString('ascii')
  if (!PEER_ID_PATTERN.test(peerId)) throw new PeerSyncError('peer-invalid', 'Peer id is not canonical')
  const payload = bytes.subarray(RELAY_HEADER_BYTES)
  if (payload.byteLength > PEER_SYNC_MAX_PAYLOAD) {
    throw new PeerSyncError('handshake', 'Relay payload is invalid')
  }
  return { kind, peerId, payload: new Uint8Array(payload) }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new PeerSyncError('handshake', 'Relay control frame is not valid JSON', { cause: error })
  }
}

export function decodeControlText(data: Uint8Array): string {
  try {
    return textDecoder.decode(data)
  } catch (error) {
    throw new PeerSyncError('handshake', 'Relay control frame is not valid UTF-8', { cause: error })
  }
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function timingEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  let diff = 0
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i]! ^ b[i]!
  return diff === 0
}
