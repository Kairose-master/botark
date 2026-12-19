import { describe, expect, it } from 'vitest'
import { NoiseXXInitiator } from '../../muse-native/noise'
import vectors from './cacophony-vectors.json'
import { CipherState } from './cipherState'
import { fromHex, toHex } from './bytes'
import { HandshakeState, peerSyncPrologue } from './handshakeState'
import { x25519FromPrivate, type X25519KeyPair } from './x25519'

interface VectorMessage {
  payload: string
  ciphertext: string
}

interface NoiseVector {
  protocol_name: string
  init_prologue: string
  init_static: string
  init_ephemeral: string
  init_remote_static?: string
  resp_prologue: string
  resp_static: string
  resp_ephemeral: string
  handshake_hash: string
  messages: VectorMessage[]
}

const EMPTY = new Uint8Array(0)

function pair(raw: string): X25519KeyPair {
  return x25519FromPrivate(fromHex(raw))
}

function runVector(vector: NoiseVector): void {
  const pattern = vector.protocol_name.includes('_XX_') ? 'XX' : 'IK'
  const prologue = fromHex(vector.init_prologue)
  expect(toHex(fromHex(vector.resp_prologue))).toBe(toHex(prologue))
  const initStatic = pair(vector.init_static)
  const respStatic = pair(vector.resp_static)
  if (vector.init_remote_static) {
    expect(toHex(respStatic.pub)).toBe(vector.init_remote_static)
  }
  const initiator = new HandshakeState({
    pattern,
    role: 'initiator',
    prologue,
    staticKey: initStatic,
    remoteStatic: pattern === 'IK' ? respStatic.pub : undefined,
    ephemeralKeys: [pair(vector.init_ephemeral)]
  })
  const responder = new HandshakeState({
    pattern,
    role: 'responder',
    prologue,
    staticKey: respStatic,
    ephemeralKeys: [pair(vector.resp_ephemeral)]
  })

  const handshakeMessages = pattern === 'XX' ? 3 : 2
  for (let index = 0; index < handshakeMessages; index += 1) {
    const message = vector.messages[index]!
    const payload = fromHex(message.payload)
    const expected = fromHex(message.ciphertext)
    if (index % 2 === 0) {
      const written = initiator.writeMessage(payload)
      expect(toHex(written)).toBe(toHex(expected))
      expect(toHex(responder.readMessage(written))).toBe(toHex(payload))
    } else {
      const written = responder.writeMessage(payload)
      expect(toHex(written)).toBe(toHex(expected))
      expect(toHex(initiator.readMessage(written))).toBe(toHex(payload))
    }
  }

  expect(toHex(initiator.handshakeHash())).toBe(vector.handshake_hash)
  expect(toHex(responder.handshakeHash())).toBe(vector.handshake_hash)
  expect(toHex(initiator.remoteStatic()!)).toBe(toHex(respStatic.pub))
  expect(toHex(responder.remoteStatic()!)).toBe(toHex(initStatic.pub))

  const [iSend, iRecv] = initiator.split()
  const [rRecv, rSend] = responder.split()
  for (let index = handshakeMessages; index < vector.messages.length; index += 1) {
    const message = vector.messages[index]!
    const payload = fromHex(message.payload)
    const expected = fromHex(message.ciphertext)
    if (index % 2 === 0) {
      const written = iSend.encryptWithAd(EMPTY, payload)
      expect(toHex(written)).toBe(toHex(expected))
      expect(toHex(rRecv.decryptWithAd(EMPTY, written))).toBe(toHex(payload))
    } else {
      const written = rSend.encryptWithAd(EMPTY, payload)
      expect(toHex(written)).toBe(toHex(expected))
      expect(toHex(iRecv.decryptWithAd(EMPTY, written))).toBe(toHex(payload))
    }
  }
}

describe('Noise HandshakeState', () => {
  it.each(vectors as NoiseVector[])('matches the cacophony vector for $protocol_name', (vector) => {
    runVector(vector)
  })

  it('completes XX with an empty prologue and the Muse initiator wrapper', () => {
    const responderStatic = x25519FromPrivate(fromHex('4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893'))
    const responderEphemeral = x25519FromPrivate(fromHex('bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b'))
    const initiator = new NoiseXXInitiator()
    const responder = new HandshakeState({
      pattern: 'XX',
      role: 'responder',
      prologue: EMPTY,
      staticKey: responderStatic,
      ephemeralKeys: [responderEphemeral]
    })
    const message1 = initiator.writeMessage1(new Uint8Array([1, 2, 3]))
    expect(toHex(responder.readMessage(message1))).toBe('010203')
    const message2 = responder.writeMessage(new Uint8Array([4]))
    expect(toHex(initiator.readMessage2(message2))).toBe('04')
    const message3 = initiator.writeMessage3(new Uint8Array([5, 6]))
    expect(toHex(responder.readMessage(message3))).toBe('0506')
    expect(toHex(initiator.handshakeHash())).toBe(toHex(responder.handshakeHash()))
    expect(toHex(initiator.remoteStatic()!)).toBe(toHex(responderStatic.pub))

    const [send, recv] = initiator.split()
    const [rRecv, rSend] = responder.split()
    const ciphertext = send.encryptWithAd(EMPTY, new Uint8Array([9]))
    expect(toHex(rRecv.decryptWithAd(EMPTY, ciphertext))).toBe('09')
    const reply = rSend.encryptWithAd(EMPTY, new Uint8Array([8, 8]))
    expect(toHex(recv.decryptWithAd(EMPTY, reply))).toBe('0808')
  })

  it('rejects a PeerSync prologue mismatch and agrees when both sides use it', () => {
    const responderKey = x25519FromPrivate(new Uint8Array(32).fill(7))
    const initiatorKey = x25519FromPrivate(new Uint8Array(32).fill(3))
    const prologue = peerSyncPrologue()
    expect(prologue[prologue.length - 1]).toBe(0x01)
    expect(new TextDecoder().decode(prologue.subarray(0, prologue.length - 1))).toBe('botark-peersync')

    const goodInit = new HandshakeState({
      pattern: 'IK',
      role: 'initiator',
      prologue,
      staticKey: initiatorKey,
      remoteStatic: responderKey.pub
    })
    const goodResp = new HandshakeState({
      pattern: 'IK',
      role: 'responder',
      prologue,
      staticKey: responderKey
    })
    const message = goodInit.writeMessage(new Uint8Array([1]))
    expect(toHex(goodResp.readMessage(message))).toBe('01')

    const mismatch = new HandshakeState({
      pattern: 'IK',
      role: 'responder',
      prologue: EMPTY,
      staticKey: responderKey
    })
    expect(() => mismatch.readMessage(message)).toThrow()
  })
})

describe('CipherState', () => {
  const key = new Uint8Array(32).fill(9)

  it('rejects a one-byte tamper and then stays poisoned', () => {
    const send = new CipherState(key)
    const recv = new CipherState(key)
    const ciphertext = send.encryptWithAd(EMPTY, new Uint8Array([1, 2, 3, 4]))
    ciphertext[ciphertext.length - 1] ^= 0x01
    expect(() => recv.decryptWithAd(EMPTY, ciphertext)).toThrow()
    expect(() => recv.decryptWithAd(EMPTY, ciphertext)).toThrow(/poisoned/)
    expect(() => recv.encryptWithAd(EMPTY, new Uint8Array([1]))).toThrow(/poisoned/)
  })

  it('rejects nonce reuse', () => {
    const cs = new CipherState(key)
    cs.encryptWithAd(EMPTY, new Uint8Array([1]))
    const hidden = cs as unknown as { n: number }
    hidden.n = 0
    expect(() => cs.encryptWithAd(EMPTY, new Uint8Array([1]))).toThrow(/nonce reuse/)
    expect(() => cs.encryptWithAd(EMPTY, new Uint8Array([1]))).toThrow(/poisoned/)
  })

  it('rekeys both sides to the same key without reusing the message nonce', () => {
    const left = new CipherState(key)
    const right = new CipherState(key)
    const before = left.encryptWithAd(EMPTY, new Uint8Array([1, 2]))
    expect(toHex(right.decryptWithAd(EMPTY, before))).toBe('0102')
    left.rekey()
    right.rekey()
    const after = left.encryptWithAd(EMPTY, new Uint8Array([3, 4, 5]))
    expect(toHex(after)).not.toBe(toHex(before))
    expect(toHex(right.decryptWithAd(EMPTY, after))).toBe('030405')
    const reply = right.encryptWithAd(EMPTY, new Uint8Array([6]))
    expect(toHex(left.decryptWithAd(EMPTY, reply))).toBe('06')
  })
})
