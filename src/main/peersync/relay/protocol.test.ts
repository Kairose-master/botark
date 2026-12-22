import { describe, expect, it } from 'vitest'
import { PeerSyncIdentity } from '../identity'
import { bytesToBase64Url } from '../keys'
import {
  encodeRegister,
  newChallengeNonce,
  signRelayRegister,
  verifyRegistration
} from './protocol'

function registration(identity: PeerSyncIdentity, nonce: Uint8Array, iat: number, mutate?: (fields: Record<string, unknown>) => void): string {
  const signature = signRelayRegister(identity.signingKeyObject(), identity.peerId, nonce, iat)
  const raw = JSON.parse(encodeRegister({
    peerId: identity.peerId,
    staticPublicKey: identity.publicKey(),
    signingPublicKey: identity.signingPublicKey(),
    nonce,
    iat,
    signature
  })) as Record<string, unknown>
  mutate?.(raw)
  return JSON.stringify(raw)
}

describe('relay registration', () => {
  it('accepts a signature over the issued challenge', () => {
    const identity = PeerSyncIdentity.generate()
    const nonce = newChallengeNonce()
    const now = Date.now()
    const verified = verifyRegistration(registration(identity, nonce, now), nonce, now)
    expect(verified.peerId).toBe(identity.peerId)
    identity.destroy()
  })

  it('rejects a wrong signature, a replayed challenge, a mismatched peerId, and an expired timestamp', () => {
    const identity = PeerSyncIdentity.generate()
    const other = PeerSyncIdentity.generate()
    const nonce = newChallengeNonce()
    const now = Date.now()
    expect(() => verifyRegistration(registration(identity, nonce, now, (raw) => {
      raw.sig = bytesToBase64Url(new Uint8Array(64))
    }), nonce, now)).toThrow(/signature/i)
    expect(() => verifyRegistration(registration(identity, nonce, now), newChallengeNonce(), now)).toThrow(/replayed|mismatched/i)
    expect(() => verifyRegistration(registration(identity, nonce, now, (raw) => {
      raw.peerId = other.peerId
    }), nonce, now)).toThrow(/peerId|match/i)
    expect(() => verifyRegistration(registration(identity, nonce, now - 120_000), nonce, now)).toThrow(/expired/i)
    identity.destroy()
    other.destroy()
  })
})
