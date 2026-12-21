import { createCipheriv, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  decryptBitwardenCipherString,
  deriveBitwardenMasterKey,
  deriveBitwardenMasterKeyWithKdf,
  deriveBitwardenMasterPasswordHash,
  hkdfExpandSha256,
  stretchBitwardenMasterKey
} from './bitwardenProvider'

/**
 * Official published test vectors copied verbatim from `bitwarden/sdk-internal`
 * (`crates/bitwarden-crypto`), so self-consistent mocks cannot hide KDF drift:
 * - `src/util.rs` -> `test_hkdf_expand`
 * - `src/keys/utils.rs` -> `test_stretch_kdf_key`
 * - `src/keys/master_key.rs` -> `test_make_user_key`, `test_password_hash_pbkdf2`
 */
const OFFICIAL_STRETCH_MASTER_KEY = Buffer.from([
  31, 79, 104, 226, 150, 71, 177, 90, 194, 80, 172, 209, 17, 129, 132, 81, 138, 167,
  69, 167, 254, 149, 2, 27, 39, 197, 64, 42, 22, 195, 86, 75
])

const OFFICIAL_STRETCHED_ENC = Buffer.from([
  111, 31, 178, 45, 238, 152, 37, 114, 143, 215, 124, 83, 135, 173, 195, 23, 142,
  134, 120, 249, 61, 132, 163, 182, 113, 197, 189, 204, 188, 21, 237, 96
])

const OFFICIAL_STRETCHED_MAC = Buffer.from([
  221, 127, 206, 234, 101, 27, 202, 38, 86, 52, 34, 28, 78, 28, 185, 16, 48, 61, 127,
  166, 209, 247, 194, 87, 232, 26, 48, 85, 193, 249, 179, 155
])

const OFFICIAL_USER_KEY_ENC = Buffer.from([
  62, 0, 239, 47, 137, 95, 64, 214, 127, 91, 184, 232, 31, 9, 165, 161, 44, 132, 14,
  195, 206, 154, 127, 59, 24, 27, 225, 136, 239, 113, 26, 30
])

const OFFICIAL_USER_KEY_MAC = Buffer.from([
  152, 76, 225, 114, 185, 33, 111, 65, 159, 68, 83, 103, 69, 109, 86, 25, 49, 74, 66,
  163, 218, 134, 176, 1, 56, 123, 253, 184, 14, 12, 254, 66
])

describe('Bitwarden official SDK spec vectors (bitwarden/sdk-internal)', () => {
  it('matches util.rs::test_hkdf_expand (64-byte RFC 5869 HKDF-Expand with PRK directly)', () => {
    const prk = Buffer.from([
      23, 152, 120, 41, 214, 16, 156, 133, 71, 226, 178, 135, 208, 255, 66, 101, 189, 70,
      173, 30, 39, 215, 175, 236, 38, 180, 180, 62, 196, 4, 159, 70
    ])
    const expected = Buffer.from([
      6, 114, 42, 38, 87, 231, 30, 109, 30, 255, 104, 129, 255, 94, 92, 108, 124, 145, 215,
      208, 17, 60, 135, 22, 70, 158, 40, 53, 45, 182, 8, 63, 65, 87, 239, 234, 185, 227, 153,
      122, 115, 205, 144, 56, 102, 149, 92, 139, 217, 102, 119, 57, 37, 57, 251, 178, 18, 52,
      94, 77, 132, 215, 239, 100
    ])
    expect(hkdfExpandSha256(prk, 'info', 64)).toEqual(expected)
  })

  it('matches keys/utils.rs::test_stretch_kdf_key (HKDF-Expand-only enc and mac keys)', () => {
    const stretched = stretchBitwardenMasterKey(OFFICIAL_STRETCH_MASTER_KEY)
    expect(stretched.encKey).toEqual(OFFICIAL_STRETCHED_ENC)
    expect(stretched.macKey).toEqual(OFFICIAL_STRETCHED_MAC)
  })

  it('decrypts the official keys/master_key.rs::test_make_user_key 64-byte user key protected by the official stretched keys', () => {
    // Build the EncString independently from the published stretched enc/mac bytes and user key bytes,
    // without calling stretchBitwardenMasterKey to construct the fixture.
    const userKey = Buffer.concat([OFFICIAL_USER_KEY_ENC, OFFICIAL_USER_KEY_MAC])
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', OFFICIAL_STRETCHED_ENC, iv)
    const ct = Buffer.concat([cipher.update(userKey), cipher.final()])
    const mac = createHmac('sha256', OFFICIAL_STRETCHED_MAC).update(Buffer.concat([iv, ct])).digest()
    const protectedKey = `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`

    const stretched = stretchBitwardenMasterKey(OFFICIAL_STRETCH_MASTER_KEY)
    const unwrapped = decryptBitwardenCipherString(protectedKey, stretched.encKey, stretched.macKey)
    expect(unwrapped).toEqual(userKey)
    expect(unwrapped.subarray(0, 32)).toEqual(OFFICIAL_USER_KEY_ENC)
    expect(unwrapped.subarray(32, 64)).toEqual(OFFICIAL_USER_KEY_MAC)
  })

  it('matches keys/master_key.rs::test_password_hash_pbkdf2 email normalization and PBKDF2 derivation', async () => {
    for (const email of ['test@bitwarden.com', 'TEST@bitwarden.com', ' test@bitwarden.com']) {
      const masterKey = await deriveBitwardenMasterKey('asdfasdf', email, 100_000)
      const serverHash = pbkdf2Sync(masterKey, Buffer.from('asdfasdf', 'utf8'), 1, 32, 'sha256').toString('base64')
      expect(serverHash).toBe('wmyadRMyBZOH7P/a/ucTCbSghKgdzDpPqUnu/DAVtSw=')
    }
  })

  it.each(['native', 'wasm'] as const)(
    'matches keys/kdf.rs::test_master_key_derive_argon2 (%s backend)',
    async (backend) => {
      const masterKey = await deriveBitwardenMasterKeyWithKdf(
        '67t9b5g67$%Dh89n',
        'test_key',
        { kdfType: 1, iterations: 4, memoryMiB: 32, parallelism: 2 },
        { backend }
      )
      expect(masterKey).toEqual(
        Buffer.from([
          207, 240, 225, 177, 162, 19, 163, 76, 98, 106, 179, 175, 224, 9, 17, 240, 20, 147,
          237, 47, 246, 150, 141, 184, 62, 225, 131, 242, 51, 53, 225, 242
        ])
      )
    }
  )

  it.each(['native', 'wasm'] as const)(
    'matches keys/master_key.rs::test_password_hash_argon2id (%s backend)',
    async (backend) => {
      const masterKey = await deriveBitwardenMasterKeyWithKdf(
        'asdfasdf',
        'test_salt',
        { kdfType: 1, iterations: 4, memoryMiB: 32, parallelism: 2 },
        { backend }
      )
      try {
        expect(deriveBitwardenMasterPasswordHash(masterKey, 'asdfasdf')).toBe(
          'PR6UjYmjmppTYcdyTiNbAhPJuQQOmynKbdEl1oyi/iQ='
        )
      } finally {
        masterKey.fill(0)
      }
    }
  )

  it('stretches an Argon2id master key with HKDF-Expand and unwraps the official 64-byte make_user_key payload', async () => {
    const masterKey = await deriveBitwardenMasterKeyWithKdf(
      '67t9b5g67$%Dh89n',
      ' Test_Key ',
      { kdfType: 1, iterations: 4, memoryMiB: 32, parallelism: 2 },
      { backend: 'wasm' }
    )
    const stretched = stretchBitwardenMasterKey(masterKey)
    masterKey.fill(0)
    const userKey = Buffer.concat([OFFICIAL_USER_KEY_ENC, OFFICIAL_USER_KEY_MAC])
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', stretched.encKey, iv)
    const ct = Buffer.concat([cipher.update(userKey), cipher.final()])
    const mac = createHmac('sha256', stretched.macKey).update(Buffer.concat([iv, ct])).digest()
    const unwrapped = decryptBitwardenCipherString(
      `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`,
      stretched.encKey,
      stretched.macKey
    )
    expect(unwrapped).toEqual(userKey)
  })
})
