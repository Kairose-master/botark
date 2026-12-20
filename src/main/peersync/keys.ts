/**
 * X25519 / Ed25519 checks and the PeerSync `peerId` fingerprint.
 *
 * `docs/peer-sync/README.md` binds both public keys, verbatim:
 *
 *   base64url(SHA-256( UTF-8("botark-peer-v1") || staticPublicKey || signingPublicKey ))
 *
 * Both keys are 32 bytes, so the domain string is concatenated directly.
 * The digest is not truncated. A later field must not silently change this input.
 *
 * Low-order X25519 public keys are the seven Montgomery u-coordinates from
 * curve25519-dalek (`X25519_LOW_ORDER_POINTS`, adapted from https://cr.yp.to/ecdh.html).
 * The high bit is also rejected so one X25519 point has one encoding.
 */
import { createHash, createPrivateKey, createPublicKey, timingSafeEqual, type KeyObject } from 'node:crypto'
import { PeerSyncError } from './errors'

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PEER_ID_DOMAIN = 'botark-peer-v1'

/**
 * Canonical little-endian u-coordinates of the small-order Curve25519 points.
 * Order in the source list: 0, 1, two order-8 points, p-1, p, p+1.
 */
export const X25519_LOW_ORDER_PUBLIC_KEYS: readonly Uint8Array[] = [
  hex('0000000000000000000000000000000000000000000000000000000000000000'),
  hex('0100000000000000000000000000000000000000000000000000000000000000'),
  hex('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800'),
  hex('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'),
  hex('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'),
  hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'),
  hex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')
]

function hex(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'hex'))
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

/** Decode unpadded base64url. Returns null when the text is not that encoding of `size` bytes. */
export function decodeBase64Url(text: string, size: number): Uint8Array | null {
  const padded = size % 3 === 0 ? 0 : size % 3 === 1 ? 2 : 1
  const expectedChars = Math.ceil(size / 3) * 4 - padded
  if (expectedChars <= 0 || text.length !== expectedChars || !/^[A-Za-z0-9_-]+$/.test(text)) return null
  const raw = Buffer.from(text, 'base64url')
  if (raw.byteLength !== size || raw.toString('base64url') !== text) return null
  return new Uint8Array(raw)
}

export function safeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

export function isLowOrderX25519PublicKey(publicKey: Uint8Array): boolean {
  return X25519_LOW_ORDER_PUBLIC_KEYS.some((point) => safeEqualBytes(point, publicKey))
}

/**
 * Accept a canonical 32-byte X25519 public key.
 * Rejects the wrong length, a set high bit, the all-zero key, and the other low-order points.
 */
export function assertX25519PublicKey(publicKey: Uint8Array): void {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) {
    throw new PeerSyncError('public-key', 'X25519 public key must be 32 bytes')
  }
  if ((publicKey[31]! & 0x80) !== 0) {
    throw new PeerSyncError('public-key', 'X25519 public key is non-canonical')
  }
  if (publicKey.every((byte) => byte === 0)) {
    throw new PeerSyncError('public-key', 'X25519 public key is all zeros')
  }
  if (isLowOrderX25519PublicKey(publicKey)) {
    throw new PeerSyncError('public-key', 'X25519 public key is a low-order point')
  }
}

/** Accept a canonical 32-byte Ed25519 public key. The high bit is part of the point encoding. */
export function assertEd25519PublicKey(publicKey: Uint8Array): void {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) {
    throw new PeerSyncError('public-key', 'Ed25519 public key must be 32 bytes')
  }
  if (publicKey.every((byte) => byte === 0)) {
    throw new PeerSyncError('public-key', 'Ed25519 public key is all zeros')
  }
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)])
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new PeerSyncError('public-key', 'Ed25519 public key is not an Ed25519 point')
    }
  } catch (error) {
    if (error instanceof PeerSyncError) throw error
    throw new PeerSyncError('public-key', 'Ed25519 public key is not an Ed25519 point', { cause: error })
  } finally {
    spki.fill(0)
  }
}

function privateKeyObject(prefix: Buffer, scalar: Uint8Array, type: 'x25519' | 'ed25519'): KeyObject {
  if (!(scalar instanceof Uint8Array) || scalar.byteLength !== 32) {
    throw new PeerSyncError('public-key', `${type} private key must be 32 bytes`)
  }
  const raw = Buffer.from(scalar)
  const pkcs8 = Buffer.concat([prefix, raw])
  try {
    const key = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
    if (key.asymmetricKeyType !== type) {
      throw new PeerSyncError('public-key', `${type} private key is not a ${type} scalar`)
    }
    return key
  } finally {
    raw.fill(0)
    pkcs8.fill(0)
  }
}

function publicCoordinate(key: KeyObject): Uint8Array {
  const jwk = key.export({ format: 'jwk' })
  if (typeof jwk.x !== 'string') {
    throw new PeerSyncError('public-key', 'Key has no public coordinate')
  }
  const pub = Buffer.from(jwk.x, 'base64url')
  if (pub.byteLength !== 32) {
    throw new PeerSyncError('public-key', 'Public coordinate is not 32 bytes')
  }
  return new Uint8Array(pub)
}

/** Derive the Montgomery u-coordinate Node and Noise associate with this scalar. */
export function x25519PublicKeyFromPrivate(privateKey: Uint8Array): Uint8Array {
  return publicCoordinate(privateKeyObject(X25519_PKCS8_PREFIX, privateKey, 'x25519'))
}

/** Ed25519 public key for a 32-byte seed. */
export function ed25519PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  return publicCoordinate(privateKeyObject(ED25519_PKCS8_PREFIX, seed, 'ed25519'))
}

/** X25519 private KeyObject. The PKCS#8 buffer is wiped before return. */
export function x25519KeyObjectFromPrivate(privateKey: Uint8Array): KeyObject {
  return privateKeyObject(X25519_PKCS8_PREFIX, privateKey, 'x25519')
}

/** Ed25519 private KeyObject from the 32-byte seed. The PKCS#8 buffer is wiped before return. */
export function ed25519KeyObjectFromSeed(seed: Uint8Array): KeyObject {
  return privateKeyObject(ED25519_PKCS8_PREFIX, seed, 'ed25519')
}

/** Full-digest fingerprint of the pinned X25519 static key and Ed25519 signing key. */
export function peerIdFromPublicKeys(staticPublicKey: Uint8Array, signingPublicKey: Uint8Array): string {
  assertX25519PublicKey(staticPublicKey)
  assertEd25519PublicKey(signingPublicKey)
  const digest = createHash('sha256')
    .update(PEER_ID_DOMAIN, 'utf8')
    .update(staticPublicKey)
    .update(signingPublicKey)
    .digest()
  const id = Buffer.from(digest).toString('base64url')
  digest.fill(0)
  return id
}

/** Hash of the 32-byte invite secret. The raw secret is not stored. */
export function inviteIdFromNonce(nonce: Uint8Array): string {
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 32) {
    throw new PeerSyncError('invite-malformed', 'Invite nonce must be 32 bytes')
  }
  const digest = createHash('sha256')
    .update('botark-peer-invite-v1', 'utf8')
    .update(Uint8Array.of(0))
    .update(nonce)
    .digest()
  const id = Buffer.from(digest).toString('base64url')
  digest.fill(0)
  return id
}
