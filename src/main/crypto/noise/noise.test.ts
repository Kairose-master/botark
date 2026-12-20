import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const keyQueue = vi.hoisted(() => ({
  pairs: [] as Array<{ publicKey: KeyObject; privateKey: KeyObject }>
}))

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  const generateKeyPairSync = ((algorithm: 'x25519') => {
    const next = keyQueue.pairs.shift()
    if (next) return next
    return actual.generateKeyPairSync(algorithm)
  }) as typeof actual.generateKeyPairSync
  return { ...actual, generateKeyPairSync }
})

import { CipherState as MuseCipherState, NoiseXXInitiator as MuseNoiseXXInitiator } from '../../muse-native/noise'
import { CipherState, NoiseXXInitiator } from './index'

const EMPTY = new Uint8Array(0)
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

/** Cacophony private keys. Muse uses the empty prologue, so only msg1 matches that vector. */
const INIT_EPHEMERAL = '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a'
const INIT_STATIC = 'e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1'

const PAYLOADS = [
  '4c756477696720766f6e204d69736573',
  '4d757272617920526f746862617264',
  '462e20412e20486179656b',
  '4361726c204d656e676572',
  '4a65616e2d426170746973746520536179',
  '457567656e2042f6686d20766f6e2042617765726b'
].map(hexToBytes)

/** Empty-prologue Noise_XX_25519_AESGCM_SHA256 transcript for the keys above. */
const MUSE_EMPTY = {
  msg1: 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79444c756477696720766f6e204d69736573',
  msg2: '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843757117acceb05bd7a45733bc22015c97a9d0cbaf41b80446d5988ff5127235d77697880c55f0ddbede0fdedcb490242540d01e028ba793fc059f2724a83af0a08b7ddae975d05cc323fead37d341c9',
  msg3: 'c90f1cf77eba4e50edb038991565e36c9758943a989229b6051244dc4fbecb6986b2ce4733a3e5a83a6407dd14033a7ecb6a328ececc9ce6ce84c3cbcf5fcfbe148ee6c8bc5440aa7260af',
  hash: '0cbd8f027cbd096e9449179a68f464e2f0ad47304c2fcc8e2c5d910cba3b7eed',
  respToInit: 'bc3fa77f6aca3e8466d7dc6bea10013e88a6a29add5132b461806c',
  initToResp: '250b01074cdfe0df2ecf8ccbf1737b15a2ddb5b52fd9a396604e9c793cee3b3bb9',
  respToInit2: '449d4d433b3cdc3d02bf6fc881774b9df54366ebcffb9689bb13f14709822cd7ef42bcdb4d'
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex')
}

function keyPairFromSeed(hex: string): { publicKey: KeyObject; privateKey: KeyObject } {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(hex, 'hex')]),
    format: 'der',
    type: 'pkcs8'
  })
  const jwk = privateKey.export({ format: 'jwk' })
  if (typeof jwk.x !== 'string') throw new Error('X25519 public key missing')
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: jwk.x }, format: 'jwk' })
  return { publicKey, privateKey }
}

beforeEach(() => {
  keyQueue.pairs.length = 0
})

describe('Noise_XX_25519_AESGCM_SHA256', () => {
  it('matches the Muse empty-prologue transcript for deterministic keys', () => {
    keyQueue.pairs.push(keyPairFromSeed(INIT_EPHEMERAL), keyPairFromSeed(INIT_STATIC))
    const hs = new NoiseXXInitiator()
    const p1 = PAYLOADS[0]!
    const p2 = PAYLOADS[1]!
    const p3 = PAYLOADS[2]!
    const p4 = PAYLOADS[3]!
    const p5 = PAYLOADS[4]!
    const p6 = PAYLOADS[5]!

    expect(bytesToHex(hs.writeMessage1(p1))).toBe(MUSE_EMPTY.msg1)
    expect(hs.readMessage2(hexToBytes(MUSE_EMPTY.msg2))).toEqual(p2)
    expect(bytesToHex(hs.writeMessage3(p3))).toBe(MUSE_EMPTY.msg3)
    expect(bytesToHex(hs.handshakeHash())).toBe(MUSE_EMPTY.hash)
    expect(keyQueue.pairs).toHaveLength(0)

    const [send, recv] = hs.split()
    expect(recv.decryptWithAd(EMPTY, hexToBytes(MUSE_EMPTY.respToInit))).toEqual(p4)
    expect(bytesToHex(send.encryptWithAd(EMPTY, p5))).toBe(MUSE_EMPTY.initToResp)
    expect(recv.decryptWithAd(EMPTY, hexToBytes(MUSE_EMPTY.respToInit2))).toEqual(p6)
  })

  it('re-exports the Muse initiator and keeps message 1 framing', () => {
    expect(MuseCipherState).toBe(CipherState)
    expect(MuseNoiseXXInitiator).toBe(NoiseXXInitiator)
    const payload = Uint8Array.of(7, 8, 9)
    const msg = new MuseNoiseXXInitiator().writeMessage1(payload)
    expect(msg.length).toBe(32 + payload.length)
    expect(msg.subarray(32)).toEqual(payload)
  })
})
