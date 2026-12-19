import { describe, expect, it } from 'vitest'
import { decodeBase64Url } from '../crypto/primitives'
import {
  PEER_SYNC_VAULT_KEY,
  canonicalIdentityBytes,
  loadOrCreateIdentity,
  peerIdFromPublicKey,
  safetyNumber,
  verifyIdentityDocument,
  type IdentityVault
} from './identity'

function memoryVault(available = true): IdentityVault & { map: Map<string, string>; writes: number } {
  const map = new Map<string, string>()
  return {
    map,
    writes: 0,
    async encryptionAvailable() {
      return available
    },
    async get(key) {
      return map.get(key) ?? null
    },
    async set(key, value) {
      this.writes += 1
      if (!available) throw new Error('safeStorage unavailable')
      map.set(key, value)
    }
  }
}

describe('peer identity', () => {
  it('derives peerId from the first 26 base32 characters of sha256(idPub)', () => {
    const pub = Uint8Array.from({ length: 32 }, (_, index) => index)
    expect(peerIdFromPublicKey(pub)).toBe('MMG42KLGYQZWNEISKRELXMS3J7')
    expect(PEER_SYNC_VAULT_KEY.startsWith('internal.')).toBe(true)
  })

  it('formats a safety number as 12 groups of 5 digits, independent of order', () => {
    const left = new Uint8Array(32).fill(1)
    const right = new Uint8Array(32).fill(2)
    const number = '77731 09012 39039 72654 37041 84850 99933 93824 79322 72415 51467 75117'
    expect(safetyNumber(left, right)).toBe(number)
    expect(safetyNumber(right, left)).toBe(number)
    expect(safetyNumber(left, right).split(' ')).toHaveLength(12)
  })

  it('stores both private keys under the internal vault key and round-trips them', async () => {
    const vault = memoryVault()
    const created = await loadOrCreateIdentity(vault, 'Ada')
    expect(created?.peerId).toMatch(/^[A-Z2-7]{26}$/)
    expect(created?.document.displayName).toBe('Ada')
    expect(vault.map.has(PEER_SYNC_VAULT_KEY)).toBe(true)
    const stored = vault.map.get(PEER_SYNC_VAULT_KEY) ?? ''
    expect(stored).toContain('idSeed')
    expect(stored).toContain('staticSeed')
    expect(JSON.stringify(created)).not.toContain('idSeed')

    const loaded = await loadOrCreateIdentity(vault)
    expect(loaded?.peerId).toBe(created?.peerId)
    expect(loaded?.document.staticPub).toBe(created?.document.staticPub)
    const signature = created!.sign(canonicalIdentityBytes(created!.document))
    expect(verifyIdentityDocument(created!.document, signature, created!.staticPub)).toBe(true)
    const tampered = new Uint8Array(signature)
    tampered[0] ^= 1
    expect(verifyIdentityDocument(created!.document, tampered, created!.staticPub)).toBe(false)
    const wrongStatic = new Uint8Array(created!.staticPub)
    wrongStatic[0] ^= 1
    expect(verifyIdentityDocument(created!.document, signature, wrongStatic)).toBe(false)
  })

  it('does not write plaintext keys when safeStorage is unavailable', async () => {
    const vault = memoryVault(false)
    await expect(loadOrCreateIdentity(vault, 'Ada')).resolves.toBeNull()
    expect(vault.map.size).toBe(0)
    expect(vault.writes).toBe(0)
  })

  it('rejects a renamed document that was not signed again', async () => {
    const vault = memoryVault()
    const identity = (await loadOrCreateIdentity(vault, 'Ada'))!
    const signature = identity.sign(canonicalIdentityBytes(identity.document))
    const renamed = { ...identity.document, displayName: 'Eve' }
    expect(verifyIdentityDocument(renamed, signature, identity.staticPub)).toBe(false)
    expect(decodeBase64Url(identity.document.idPub)).toHaveLength(32)
  })
})
