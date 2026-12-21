import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  CipherState,
  NoiseIKInitiator,
  NoiseIKResponder,
  NoiseIKpsk2Initiator,
  NoiseIKpsk2Responder,
  type NoiseStaticKeyPair
} from './index'

const EMPTY = new Uint8Array(0)
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

function pairFromRaw(privRaw: Uint8Array): NoiseStaticKeyPair {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(privRaw)]),
    format: 'der',
    type: 'pkcs8'
  })
  const jwk = privateKey.export({ format: 'jwk' })
  if (typeof jwk.x !== 'string' || typeof jwk.d !== 'string') throw new Error('X25519 export failed')
  return {
    privateKey: new Uint8Array(Buffer.from(jwk.d, 'base64url')),
    publicKey: new Uint8Array(Buffer.from(jwk.x, 'base64url'))
  }
}

function freshPair(): NoiseStaticKeyPair {
  const { privateKey } = generateKeyPairSync('x25519')
  const jwk = privateKey.export({ format: 'jwk' })
  if (typeof jwk.d !== 'string') throw new Error('X25519 export failed')
  return pairFromRaw(new Uint8Array(Buffer.from(jwk.d, 'base64url')))
}

function publicRaw(pair: NoiseStaticKeyPair): Uint8Array {
  return pair.publicKey as Uint8Array
}

function finish(
  initWrite: (payload: Uint8Array) => Uint8Array,
  initRead: (message: Uint8Array) => { payload: Uint8Array; handshakeHash: Uint8Array },
  initSplit: () => [CipherState, CipherState],
  initHash: () => Uint8Array,
  respRead: (message: Uint8Array) => { payload: Uint8Array; handshakeHash: Uint8Array },
  respWrite: (payload: Uint8Array) => Uint8Array,
  respSplit: () => [CipherState, CipherState],
  respHash: () => Uint8Array,
  respRemote: () => Uint8Array | null,
  initStatic: NoiseStaticKeyPair
) {
  const msg1 = initWrite(Uint8Array.of(1, 2, 3))
  const read1 = respRead(msg1)
  expect(read1.payload).toEqual(Uint8Array.of(1, 2, 3))
  expect(read1.handshakeHash).toHaveLength(32)
  const msg2 = respWrite(Uint8Array.of(4, 5))
  const read2 = initRead(msg2)
  expect(read2.payload).toEqual(Uint8Array.of(4, 5))
  expect(Buffer.from(initHash()).equals(Buffer.from(respHash()))).toBe(true)
  const remote = respRemote()
  expect(remote).toEqual(publicRaw(initStatic))
  const [initSend, initRecv] = initSplit()
  const [respSend, respRecv] = respSplit()
  const a = initSend.encryptWithAd(EMPTY, Uint8Array.of(9))
  expect(respRecv.decryptWithAd(EMPTY, a)).toEqual(Uint8Array.of(9))
  const b = respSend.encryptWithAd(EMPTY, Uint8Array.of(8))
  expect(initRecv.decryptWithAd(EMPTY, b)).toEqual(Uint8Array.of(8))
  return { initSend, respSend }
}

describe('Noise_IK_25519_AESGCM_SHA256', () => {
  it('completes initiator and responder roles and exchanges transport messages', () => {
    const init = freshPair()
    const resp = freshPair()
    const prologue = new TextEncoder().encode('botark/peer-sync/v1\0IK\0peer')
    const initiator = new NoiseIKInitiator({
      staticKey: init,
      remoteStatic: publicRaw(resp),
      expectedRemoteStatic: publicRaw(resp),
      prologue
    })
    const responder = new NoiseIKResponder({
      staticKey: resp,
      expectedRemoteStatic: publicRaw(init),
      prologue
    })
    finish(
      (p) => initiator.writeMessage1(p),
      (m) => initiator.readMessage2(m),
      () => initiator.split(),
      () => initiator.handshakeHash(),
      (m) => responder.readMessage1(m),
      (p) => responder.writeMessage2(p),
      () => responder.split(),
      () => responder.handshakeHash(),
      () => responder.remoteStatic(),
      init
    )
  })

  it('destroys the responder when the pinned static key does not match', () => {
    const init = freshPair()
    const resp = freshPair()
    const stranger = freshPair()
    const initiator = new NoiseIKInitiator({ staticKey: init, remoteStatic: publicRaw(resp) })
    const responder = new NoiseIKResponder({
      staticKey: resp,
      expectedRemoteStatic: publicRaw(stranger)
    })
    const msg1 = initiator.writeMessage1(EMPTY)
    expect(() => responder.readMessage1(msg1)).toThrow('NoiseIK: remote static key mismatch')
    expect(() => responder.writeMessage2(EMPTY)).toThrow('NoiseIK: destroyed')
    expect(() => responder.handshakeHash()).toThrow('NoiseIK: destroyed')
  })

  it('refuses an initiator pin that disagrees with the pre-message static key', () => {
    const init = freshPair()
    const resp = freshPair()
    const other = freshPair()
    expect(() => new NoiseIKInitiator({
      staticKey: init,
      remoteStatic: publicRaw(resp),
      expectedRemoteStatic: publicRaw(other)
    })).toThrow('NoiseIK: remote static key mismatch')
  })

  it('asks for a new handshake before the nonce can reach 2^53', () => {
    const init = freshPair()
    const resp = freshPair()
    const initiator = new NoiseIKInitiator({
      staticKey: init,
      remoteStatic: publicRaw(resp),
      transportNonce: { rehandshakeAt: 1 }
    })
    const responder = new NoiseIKResponder({ staticKey: resp, transportNonce: { rehandshakeAt: 1 } })
    const msg1 = initiator.writeMessage1(EMPTY)
    responder.readMessage1(msg1)
    const msg2 = responder.writeMessage2(EMPTY)
    initiator.readMessage2(msg2)
    const [send] = initiator.split()
    expect(send.needsRehandshake).toBe(false)
    expect(send.hardLimit).toBeLessThan(2 ** 53)
    send.encryptWithAd(EMPTY, Uint8Array.of(1))
    expect(send.needsRehandshake).toBe(true)
    expect(send.nonce).toBeLessThan(2 ** 53)
  })
})

describe('Noise_IKpsk2_25519_AESGCM_SHA256', () => {
  it('completes both roles when the PSK matches and fails closed when it does not', () => {
    const init = freshPair()
    const resp = freshPair()
    const psk = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
    const prologue = new TextEncoder().encode('botark/peer-sync/v1\0IKpsk2\0invite')
    const initiator = new NoiseIKpsk2Initiator({
      staticKey: init,
      remoteStatic: publicRaw(resp),
      expectedRemoteStatic: publicRaw(resp),
      prologue,
      psk
    })
    const responder = new NoiseIKpsk2Responder({
      staticKey: resp,
      expectedRemoteStatic: publicRaw(init),
      prologue,
      psk: new Uint8Array(psk)
    })
    const { initSend } = finish(
      (p) => initiator.writeMessage1(p),
      (m) => initiator.readMessage2(m),
      () => initiator.split(),
      () => initiator.handshakeHash(),
      (m) => responder.readMessage1(m),
      (p) => responder.writeMessage2(p),
      () => responder.split(),
      () => responder.handshakeHash(),
      () => responder.remoteStatic(),
      init
    )
    expect(initSend.needsRehandshake).toBe(false)

    const wrong = new Uint8Array(32)
    wrong[0] = 9
    const badInit = new NoiseIKpsk2Initiator({
      staticKey: freshPair(),
      remoteStatic: publicRaw(resp),
      prologue,
      psk: wrong
    })
    const badResp = new NoiseIKpsk2Responder({ staticKey: resp, prologue, psk })
    // psk2 is mixed on message 2, so message 1 still decrypts. Message 2 does not.
    const badMsg = badInit.writeMessage1(Uint8Array.of(7))
    expect(badResp.readMessage1(badMsg).payload).toEqual(Uint8Array.of(7))
    const badReply = badResp.writeMessage2(EMPTY)
    expect(() => badInit.readMessage2(badReply)).toThrow()
    expect(() => badInit.split()).toThrow('NoiseIKpsk2: destroyed')
  })

  it('signs the pre-payload handshake hash from either role', () => {
    const init = freshPair()
    const resp = freshPair()
    const psk = new Uint8Array(32).fill(4)
    const initiator = new NoiseIKpsk2Initiator({ staticKey: init, remoteStatic: publicRaw(resp), psk })
    const responder = new NoiseIKpsk2Responder({ staticKey: resp, psk: new Uint8Array(psk) })
    let seen: Uint8Array | null = null
    const msg1 = initiator.writeMessage1((hash) => {
      seen = new Uint8Array(hash)
      return Uint8Array.of(hash[0]!)
    })
    const read1 = responder.readMessage1(msg1)
    expect(read1.handshakeHash).toEqual(seen)
    expect(read1.payload).toEqual(Uint8Array.of(seen![0]!))
  })
})
