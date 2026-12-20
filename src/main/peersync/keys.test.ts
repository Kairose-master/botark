import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PeerSyncError } from './errors'
import {
  assertEd25519PublicKey,
  assertX25519PublicKey,
  ed25519PublicKeyFromSeed,
  isLowOrderX25519PublicKey,
  x25519PublicKeyFromPrivate
} from './keys'

function hex(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'hex'))
}

/**
 * Canonical encodings of the eight Edwards25519 points with 8P = identity.
 * Checked by decompression and three doublings, and matched to the table in
 * "Taming the many EdDSAs" (eprint 2020/1244).
 */
const ED25519_SMALL_ORDER_POINTS = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0000000000000000000000000000000000000000000000000000000000000080',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'
] as const

/** RFC 8032 §7.1 TEST 1 public key. */
const RFC_8032_PUBLIC_KEY = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'

describe('assertEd25519PublicKey', () => {
  it('accepts generated keys, their negations, and the RFC 8032 test vector', () => {
    for (let index = 0; index < 8; index += 1) {
      const key = ed25519PublicKeyFromSeed(Uint8Array.from(randomBytes(32)))
      assertEd25519PublicKey(key)
      const negated = new Uint8Array(key)
      negated[31] = negated[31]! ^ 0x80
      assertEd25519PublicKey(negated)
    }
    assertEd25519PublicKey(hex(RFC_8032_PUBLIC_KEY))
  })

  it('rejects the eight small-order points, non-canonical y, x = 0 with sign bit 1, and off-curve bytes', () => {
    for (const point of ED25519_SMALL_ORDER_POINTS) {
      expect(() => assertEd25519PublicKey(hex(point)), point).toThrow(/small-order/)
    }
    expect(() => assertEd25519PublicKey(hex(`ed${'ff'.repeat(30)}7f`))).toThrow(/non-canonical/)
    expect(() => assertEd25519PublicKey(hex(`ed${'ff'.repeat(31)}`))).toThrow(/non-canonical/)
    expect(() => assertEd25519PublicKey(hex(`ee${'ff'.repeat(30)}7f`))).toThrow(/non-canonical/)
    expect(() => assertEd25519PublicKey(hex(`ee${'ff'.repeat(31)}`))).toThrow(/non-canonical/)
    const identitySign = new Uint8Array(32)
    identitySign[0] = 0x01
    identitySign[31] = 0x80
    expect(() => assertEd25519PublicKey(identitySign)).toThrow(/non-canonical/)
    expect(() => assertEd25519PublicKey(hex(`ec${'ff'.repeat(31)}`))).toThrow(/non-canonical/)
    expect(() => assertEd25519PublicKey(new Uint8Array(32).fill(0x42))).toThrow(/not on the curve/)
    expect(() => assertEd25519PublicKey(new Uint8Array(31))).toThrow(PeerSyncError)
  })
})

describe('assertX25519PublicKey', () => {
  it('rejects u >= p and accepts generated keys', () => {
    const uEqualsP = hex(`ed${'ff'.repeat(30)}7f`)
    const uEqualsPPlus9 = hex(`f6${'ff'.repeat(30)}7f`)
    expect(isLowOrderX25519PublicKey(uEqualsP)).toBe(true)
    expect(() => assertX25519PublicKey(uEqualsP)).toThrow(PeerSyncError)
    expect(isLowOrderX25519PublicKey(uEqualsPPlus9)).toBe(false)
    expect(() => assertX25519PublicKey(uEqualsPPlus9)).toThrow(/non-canonical/)
    for (let index = 0; index < 8; index += 1) {
      assertX25519PublicKey(x25519PublicKeyFromPrivate(Uint8Array.from(randomBytes(32))))
    }
  })
})
