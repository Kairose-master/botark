/**
 * Per-profile PeerSync identity. The Ed25519 signing key and the X25519 Noise
 * static key are stored together under `internal.peer-sync.idKey`, which the
 * vault refuses to serve to the renderer.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify, type KeyObject } from 'node:crypto'
import { PEER_SYNC_UNAVAILABLE } from '@shared/peerSync'
import { decodeBase64Url, encodeBase64Url, randomToken, sha256, safeEqual } from '../crypto/primitives'
import { x25519FromPrivate, type X25519KeyPair } from '../crypto/noise'

export const PEER_SYNC_VAULT_KEY = 'internal.peer-sync.idKey'
/** AES-256-GCM key for DM, outbox, and seen logs. Renderer IPC cannot read `internal.*`. */
export const PEER_SYNC_DM_KEY = 'internal.peer-sync.dmKey'
export { PEER_SYNC_UNAVAILABLE }

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export interface IdentityVault {
  encryptionAvailable(): Promise<boolean>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

export interface IdentityDocument {
  v: 1
  idPub: string
  staticPub: string
  displayName: string
  createdAt: number
}

export interface LocalIdentity {
  peerId: string
  document: IdentityDocument
  idPub: Uint8Array
  staticPub: Uint8Array
  staticKey: X25519KeyPair
  sign(message: Uint8Array): Uint8Array
}

interface StoredIdentity {
  v: 1
  idSeed: string
  staticSeed: string
  displayName: string
  createdAt: number
}

export function normalizeDisplayName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length < 1 || trimmed.length > 64) throw new TypeError('Display name must be 1-64 characters')
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new TypeError('Display name contains control characters')
  return trimmed
}

export function base32(data: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of data) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

export function peerIdFromPublicKey(idPub: Uint8Array): string {
  if (idPub.length !== 32) throw new Error('Identity public key must be 32 bytes')
  return base32(sha256(idPub)).slice(0, 26)
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return a.length - b.length
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

/** `sha256(sorted id pubs)` as 12 groups of 5 digits. Order does not matter. */
export function safetyNumber(a: Uint8Array, b: Uint8Array): string {
  if (a.length !== 32 || b.length !== 32) throw new Error('Safety number requires two identity public keys')
  const [left, right] = compareBytes(a, b) <= 0 ? [a, b] : [b, a]
  const digest = sha256(concat(left, right))
  const modulus = 10n ** 60n
  const n = BigInt(`0x${Buffer.from(digest).toString('hex')}`) % modulus
  const digits = n.toString().padStart(60, '0')
  const groups: string[] = []
  for (let i = 0; i < digits.length; i += 5) groups.push(digits.slice(i, i + 5))
  return groups.join(' ')
}

export function canonicalJson(fields: Record<string, string | number>): Uint8Array {
  const sorted: Record<string, string | number> = {}
  for (const key of Object.keys(fields).sort()) sorted[key] = fields[key]!
  return new TextEncoder().encode(JSON.stringify(sorted))
}

export function canonicalIdentityBytes(doc: IdentityDocument): Uint8Array {
  return canonicalJson({
    createdAt: doc.createdAt,
    displayName: doc.displayName,
    idPub: doc.idPub,
    staticPub: doc.staticPub,
    v: doc.v
  })
}

function ed25519FromSeed(seed: Uint8Array): { priv: KeyObject; pub: Uint8Array } {
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes')
  const priv = createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', d: encodeBase64Url(seed), x: encodeBase64Url(new Uint8Array(32)) },
    format: 'jwk'
  })
  const exported = createPublicKey(priv).export({ format: 'jwk' }) as { x: string }
  return { priv, pub: decodeBase64Url(exported.x) }
}

function publicKey(raw: Uint8Array): KeyObject {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: encodeBase64Url(raw) },
    format: 'jwk'
  })
}

export function verifySigned(idPub: Uint8Array, fields: Record<string, string | number>, signature: Uint8Array): boolean {
  try {
    return verify(null, canonicalJson(fields), publicKey(idPub), signature)
  } catch {
    return false
  }
}

/** Verify an Ed25519 signature over already-canonical bytes. */
export function verifyBytes(idPub: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (idPub.length !== 32 || signature.length !== 64) return false
    return verify(null, message, publicKey(idPub), signature)
  } catch {
    return false
  }
}

export function readIdentityDocument(value: unknown): IdentityDocument | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as Record<string, unknown>
  if (rec.v !== 1) return null
  if (typeof rec.idPub !== 'string' || typeof rec.staticPub !== 'string') return null
  if (typeof rec.displayName !== 'string' || typeof rec.createdAt !== 'number') return null
  if (!Number.isFinite(rec.createdAt)) return null
  let displayName: string
  try {
    displayName = normalizeDisplayName(rec.displayName)
  } catch {
    return null
  }
  return {
    v: 1,
    idPub: rec.idPub,
    staticPub: rec.staticPub,
    displayName,
    createdAt: rec.createdAt
  }
}

/** Valid signature AND the signed static key is the one Noise just authenticated. */
export function verifyIdentityDocument(doc: IdentityDocument, signature: Uint8Array, noiseStatic: Uint8Array): boolean {
  let staticPub: Uint8Array
  let idPub: Uint8Array
  try {
    staticPub = decodeBase64Url(doc.staticPub)
    idPub = decodeBase64Url(doc.idPub)
  } catch {
    return false
  }
  if (staticPub.length !== 32 || idPub.length !== 32) return false
  if (!safeEqual(staticPub, noiseStatic)) return false
  return verifySigned(idPub, {
    createdAt: doc.createdAt,
    displayName: doc.displayName,
    idPub: doc.idPub,
    staticPub: doc.staticPub,
    v: doc.v
  }, signature)
}

function assemble(stored: StoredIdentity): LocalIdentity {
  const signing = ed25519FromSeed(decodeBase64Url(stored.idSeed))
  const staticKey = x25519FromPrivate(decodeBase64Url(stored.staticSeed))
  const document: IdentityDocument = {
    v: 1,
    idPub: encodeBase64Url(signing.pub),
    staticPub: encodeBase64Url(staticKey.pub),
    displayName: stored.displayName,
    createdAt: stored.createdAt
  }
  return {
    peerId: peerIdFromPublicKey(signing.pub),
    document,
    idPub: signing.pub,
    staticPub: staticKey.pub,
    staticKey,
    sign(message: Uint8Array): Uint8Array {
      return new Uint8Array(edSign(null, message, signing.priv))
    }
  }
}

function parseStored(raw: string): StoredIdentity {
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object') throw new Error('PeerSync identity is unreadable')
  const rec = parsed as Record<string, unknown>
  if (rec.v !== 1 || typeof rec.idSeed !== 'string' || typeof rec.staticSeed !== 'string') {
    throw new Error('PeerSync identity is unreadable')
  }
  if (typeof rec.displayName !== 'string' || typeof rec.createdAt !== 'number') {
    throw new Error('PeerSync identity is unreadable')
  }
  return {
    v: 1,
    idSeed: rec.idSeed,
    staticSeed: rec.staticSeed,
    displayName: normalizeDisplayName(rec.displayName),
    createdAt: rec.createdAt
  }
}

function freshSeeds(): { idSeed: Uint8Array; staticSeed: Uint8Array } {
  const id = generateKeyPairSync('ed25519')
  const idJwk = id.privateKey.export({ format: 'jwk' }) as { d: string }
  return {
    idSeed: decodeBase64Url(idJwk.d),
    staticSeed: decodeBase64Url(randomToken(32))
  }
}

/**
 * Load the profile identity, or create one. Returns null when safeStorage
 * cannot encrypt, and does not write a plaintext key.
 */
export async function loadOrCreateIdentity(vault: IdentityVault, displayName?: string): Promise<LocalIdentity | null> {
  if (!await vault.encryptionAvailable()) return null
  const desired = displayName ? normalizeDisplayName(displayName) : undefined
  const existing = await vault.get(PEER_SYNC_VAULT_KEY)
  if (existing) {
    const stored = parseStored(existing)
    if (desired && desired !== stored.displayName) {
      stored.displayName = desired
      await vault.set(PEER_SYNC_VAULT_KEY, JSON.stringify(stored))
    }
    return assemble(stored)
  }
  const seeds = freshSeeds()
  const stored: StoredIdentity = {
    v: 1,
    idSeed: encodeBase64Url(seeds.idSeed),
    staticSeed: encodeBase64Url(seeds.staticSeed),
    displayName: desired ?? 'BotArk',
    createdAt: Date.now()
  }
  await vault.set(PEER_SYNC_VAULT_KEY, JSON.stringify(stored))
  return assemble(stored)
}
