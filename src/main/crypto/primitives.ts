/**
 * Shared low-level helpers. Mobile sync and PeerSync both use these.
 * Wire layouts stay in the callers; this file does not encrypt payloads.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url')
}

export function sha256(data: Uint8Array | string): Uint8Array {
  const hash = createHash('sha256')
  if (typeof data === 'string') hash.update(data, 'utf8')
  else hash.update(data)
  return new Uint8Array(hash.digest())
}

export function sha256Hex(data: Uint8Array | string): string {
  const hash = createHash('sha256')
  if (typeof data === 'string') hash.update(data, 'utf8')
  else hash.update(data)
  return hash.digest('hex')
}

/** Constant-time compare. Different lengths return false and do not throw. */
export function safeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const left = typeof a === 'string' ? Buffer.from(a, 'utf8') : Buffer.from(a)
  const right = typeof b === 'string' ? Buffer.from(b, 'utf8') : Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

export function encodeBase64Url(data: Uint8Array): string {
  return Buffer.from(data).toString('base64url')
}

export function decodeBase64Url(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.trim(), 'base64url'))
}
