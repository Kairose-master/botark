/**
 * X25519 key checks and the PeerSync `peerId` fingerprint.
 *
 * `peerId` is the full SHA-256 digest, base64url (no padding):
 *
 *   SHA-256( UTF-8("botark-peer-v1") || 0x00 || staticPublicKey )
 *
 * `staticPublicKey` is the canonical 32-byte X25519 public key. The digest is
 * not truncated. This layer has no Ed25519 signing key, so the fingerprint is
 * only the Noise static key that `NoiseXXInitiator` / `NoiseXXResponder` pin.
 * A later signing key must be a new field. It must not silently change this digest.
 *
 * Low-order public keys are the seven Montgomery u-coordinates from
 * curve25519-dalek (`X25519_LOW_ORDER_POINTS`, adapted from https://cr.yp.to/ecdh.html).
 * Any X25519 shared secret with one of them is the all-zero output. The high bit
 * is also rejected so one curve point has one encoding and one `peerId`.
 */
import { createHash, createPrivateKey, timingSafeEqual } from 'node:crypto'
import { PeerSyncError } from './errors'

const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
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
  const expectedChars = size === 32 ? 43 : size === 16 ? 22 : 0
  if (expectedChars === 0 || text.length !== expectedChars || !/^[A-Za-z0-9_-]+$/.test(text)) return null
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

/** Derive the Montgomery u-coordinate Node and Noise associate with this scalar. */
export function x25519PublicKeyFromPrivate(privateKey: Uint8Array): Uint8Array {
  if (!(privateKey instanceof Uint8Array) || privateKey.byteLength !== 32) {
    throw new PeerSyncError('public-key', 'X25519 private key must be 32 bytes')
  }
  const raw = Buffer.from(privateKey)
  const pkcs8 = Buffer.concat([PKCS8_PREFIX, raw])
  try {
    const priv = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
    if (priv.asymmetricKeyType !== 'x25519') {
      throw new PeerSyncError('public-key', 'X25519 private key is not an X25519 scalar')
    }
    const jwk = priv.export({ format: 'jwk' })
    if (typeof jwk.x !== 'string') {
      throw new PeerSyncError('public-key', 'X25519 private key has no public coordinate')
    }
    const pub = Buffer.from(jwk.x, 'base64url')
    if (pub.byteLength !== 32) {
      throw new PeerSyncError('public-key', 'X25519 public coordinate is not 32 bytes')
    }
    return new Uint8Array(pub)
  } finally {
    raw.fill(0)
    pkcs8.fill(0)
  }
}

/** Full-digest fingerprint of a canonical X25519 static public key. */
export function peerIdFromPublicKey(publicKey: Uint8Array): string {
  assertX25519PublicKey(publicKey)
  const digest = createHash('sha256')
    .update(PEER_ID_DOMAIN, 'utf8')
    .update(Uint8Array.of(0))
    .update(publicKey)
    .digest()
  const id = Buffer.from(digest).toString('base64url')
  digest.fill(0)
  return id
}

export function inviteIdFromNonce(nonce: Uint8Array): string {
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 16) {
    throw new PeerSyncError('invite-malformed', 'Invite nonce must be 16 bytes')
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
