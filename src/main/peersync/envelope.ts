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

export const LOCAL_HELLO: Hello = { caps: ['dm.v1'], minVersion: 1, maxVersion: 1 }

export interface HandshakeBody {
  hello: Hello
  signPub: Uint8Array
  signature: Uint8Array
  token?: Uint8Array
  endpoints: string[]
}

export type PeerFrame =
  | { v: 1; type: 'dm'; id: string; from: string; body: string }
  | { v: 1; type: 'ack'; id: string }
  | { v: 1; type: 'pair.accept' }
  | { v: 1; type: 'pair.revoke' }
  | { v: 1; type: 'error'; message: string }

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

export function negotiateHello(local: Hello, remote: Hello): { caps: string[]; version: number } {
  const caps = local.caps.filter((cap) => cap === 'dm.v1' && remote.caps.includes(cap))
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
  throw new PeerSyncError('unsupported', 'unsupported message type')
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

function parseEmpty(raw: Record<string, unknown>, type: 'pair.accept' | 'pair.revoke', keys: string[]): PeerFrame {
  assertKeys(raw, keys)
  return { v: 1, type }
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
