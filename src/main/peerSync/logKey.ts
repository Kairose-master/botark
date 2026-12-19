/**
 * One AES-256-GCM key for PeerSync logs. DM, seen, outbox, and rooms share it
 * so two openers cannot mint different keys for the same vault.
 */
import { randomBytes } from 'node:crypto'
import { decodeBase64Url, encodeBase64Url } from '../crypto/primitives'
import { PEER_SYNC_DM_KEY, type IdentityVault } from './identity'

const pending = new WeakMap<IdentityVault, Promise<Uint8Array>>()

async function readOrCreate(vault: IdentityVault): Promise<Uint8Array> {
  const existing = await vault.get(PEER_SYNC_DM_KEY)
  if (existing) {
    try {
      const bytes = decodeBase64Url(existing)
      if (bytes.length === 32) return bytes
    } catch {
      /* Replace an unreadable key rather than writing plaintext. */
    }
  }
  const fresh = new Uint8Array(randomBytes(32))
  await vault.set(PEER_SYNC_DM_KEY, encodeBase64Url(fresh))
  return fresh
}

export function loadPeerLogKey(vault: IdentityVault): Promise<Uint8Array> {
  let job = pending.get(vault)
  if (!job) {
    job = readOrCreate(vault).catch((error: unknown) => {
      pending.delete(vault)
      throw error
    })
    pending.set(vault, job)
  }
  return job
}
