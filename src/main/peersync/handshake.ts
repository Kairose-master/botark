/**
 * Pairing (Noise_IKpsk2) and reconnect (Noise_IK) handshake bodies.
 * The prologue binds the protocol version, the pattern header, and either
 * the invite id or the two peer ids. The raw invite token is only placed
 * inside encrypted msg1 by the caller.
 */
import { hkdfSync, sign, verify, createPublicKey, type KeyObject } from 'node:crypto'
import type { CipherState, CipherStateOptions } from '../crypto/noise/index'
import {
  NoiseIKInitiator,
  NoiseIKResponder,
  NoiseIKpsk2Initiator,
  NoiseIKpsk2Responder
} from '../crypto/noise/index'
import {
  LOCAL_HELLO,
  decodeHandshakeBody,
  encodeHandshakeBody,
  negotiateHello,
  type HandshakeBody
} from './envelope'
import { PeerSyncError } from './errors'
import { PeerSyncIdentity } from './identity'
import {
  assertEd25519PublicKey,
  assertX25519PublicKey,
  bytesToBase64Url,
  peerIdFromPublicKeys,
  safeEqualBytes
} from './keys'

const EMPTY_AD = new Uint8Array(0)

export function pairingPrologue(inviteId: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/.test(inviteId)) {
    throw new PeerSyncError('invite-malformed', 'Invite id is malformed')
  }
  return new TextEncoder().encode(`botark/peer-sync/v1\0IKpsk2\0${inviteId}`)
}

export function reconnectPrologue(peerA: string, peerB: string): Uint8Array {
  const [left, right] = peerA < peerB ? [peerA, peerB] : [peerB, peerA]
  return new TextEncoder().encode(`botark/peer-sync/v1\0IK\0${left}\0${right}`)
}

export function sasCode(handshakeHash: Uint8Array): string {
  const raw = Buffer.from(hkdfSync('sha256', handshakeHash, Buffer.alloc(0), 'botark/peer-sync/sas/v1', 4))
  try {
    return (raw.readUInt32BE(0) % 1_000_000).toString(10).padStart(6, '0')
  } finally {
    raw.fill(0)
  }
}

export function signHandshakeHash(key: KeyObject, handshakeHash: Uint8Array): Uint8Array {
  return new Uint8Array(sign(null, Buffer.from(handshakeHash), key))
}

export function verifyHandshakeHash(signPub: Uint8Array, handshakeHash: Uint8Array, signature: Uint8Array): boolean {
  assertEd25519PublicKey(signPub)
  const publicKey = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: bytesToBase64Url(signPub) },
    format: 'jwk'
  })
  return verify(null, Buffer.from(handshakeHash), publicKey, signature)
}

export interface OpenSession {
  send: CipherState
  recv: CipherState
  sas: string
  remoteStatic: Uint8Array
  remoteSignPub: Uint8Array
  remoteEndpoints: readonly string[]
  peerId: string
  /** Final Noise handshake hash. Both sides derive the same SAS from it. */
  handshakeHash: Uint8Array
  /** Intersection of advertised capabilities. `room.v1` is absent for a PR 2b peer. */
  caps: readonly string[]
}

export interface PairingOpen {
  session: NoiseIKpsk2Responder
  body: HandshakeBody
  /** Pre-payload handshake hash. The signature is over these exact bytes. */
  handshakeHash: Uint8Array
}

export function beginPairingResponder(message: Uint8Array, options: {
  identity: PeerSyncIdentity
  psk: Uint8Array
  inviteId: string
  transportNonce?: CipherStateOptions
}): PairingOpen {
  const session = new NoiseIKpsk2Responder({
    staticKey: options.identity.toStaticKey(),
    psk: options.psk,
    prologue: pairingPrologue(options.inviteId),
    transportNonce: options.transportNonce
  })
  try {
    const read = session.readMessage1(message)
    const body = decodeHandshakeBody(read.payload)
    return { session, body, handshakeHash: read.handshakeHash }
  } catch (error) {
    session.destroy()
    throw error
  }
}

/** Signature check runs only after the invite token has been compared. */
export function assertHandshakeSignature(signPub: Uint8Array, handshakeHash: Uint8Array, signature: Uint8Array): void {
  if (!verifyHandshakeHash(signPub, handshakeHash, signature)) {
    throw new PeerSyncError('handshake', 'Handshake signature is invalid')
  }
}

export function finishPairingResponder(
  opened: PairingOpen,
  options: { identity: PeerSyncIdentity; localEndpoints: readonly string[] }
): { reply: Uint8Array; session: OpenSession } {
  try {
    assertHandshakeSignature(opened.body.signPub, opened.handshakeHash, opened.body.signature)
  } catch (error) {
    opened.session.destroy()
    throw error
  }
  const remoteStatic = opened.session.remoteStatic()
  if (!remoteStatic) {
    opened.session.destroy()
    throw new PeerSyncError('handshake', 'Handshake did not produce a remote static key')
  }
  assertX25519PublicKey(remoteStatic)
  const negotiated = negotiateHello(LOCAL_HELLO, opened.body.hello)
  const peerId = peerIdFromPublicKeys(remoteStatic, opened.body.signPub)
  const reply = opened.session.writeMessage2((hash) => encodeHandshakeBody({
    hello: LOCAL_HELLO,
    signPub: options.identity.signingPublicKey(),
    signature: signHandshakeHash(options.identity.signingKeyObject(), hash),
    endpoints: [...options.localEndpoints]
  }))
  const handshakeHash = opened.session.handshakeHash()
  const [send, recv] = opened.session.split()
  opened.session.destroy()
  return {
    reply,
    session: {
      send,
      recv,
      sas: sasCode(handshakeHash),
      remoteStatic,
      remoteSignPub: opened.body.signPub,
      remoteEndpoints: opened.body.endpoints,
      peerId,
      handshakeHash,
      caps: negotiated.caps
    }
  }
}

export function finishPairingInitiator(
  session: NoiseIKpsk2Initiator,
  message2: Uint8Array,
  options: { responderStatic: Uint8Array; responderSignPub: Uint8Array }
): OpenSession {
  try {
    const read = session.readMessage2(message2)
    const body = decodeHandshakeBody(read.payload)
    if (body.token) throw new PeerSyncError('handshake', 'Responder handshake must not carry a token')
    if (!safeEqualBytes(body.signPub, options.responderSignPub)) {
      throw new PeerSyncError('peer-pinned', 'Responder signing key does not match the invite')
    }
    if (!verifyHandshakeHash(body.signPub, read.handshakeHash, body.signature)) {
      throw new PeerSyncError('handshake', 'Handshake signature is invalid')
    }
    const negotiated = negotiateHello(LOCAL_HELLO, body.hello)
    const handshakeHash = session.handshakeHash()
    const [send, recv] = session.split()
    const peerId = peerIdFromPublicKeys(options.responderStatic, options.responderSignPub)
    session.destroy()
    return {
      send,
      recv,
      sas: sasCode(handshakeHash),
      remoteStatic: new Uint8Array(options.responderStatic),
      remoteSignPub: new Uint8Array(options.responderSignPub),
      remoteEndpoints: body.endpoints,
      peerId,
      handshakeHash,
      caps: negotiated.caps
    }
  } catch (error) {
    session.destroy()
    throw error
  }
}

export function buildPairingMsg1(options: {
  identity: PeerSyncIdentity
  responderStatic: Uint8Array
  psk: Uint8Array
  inviteId: string
  token: Uint8Array
  localEndpoints: readonly string[]
  transportNonce?: CipherStateOptions
}): { message: Uint8Array; session: NoiseIKpsk2Initiator } {
  const session = new NoiseIKpsk2Initiator({
    staticKey: options.identity.toStaticKey(),
    remoteStatic: options.responderStatic,
    expectedRemoteStatic: options.responderStatic,
    psk: options.psk,
    prologue: pairingPrologue(options.inviteId),
    transportNonce: options.transportNonce
  })
  const message = session.writeMessage1((hash) => encodeHandshakeBody({
    hello: LOCAL_HELLO,
    signPub: options.identity.signingPublicKey(),
    signature: signHandshakeHash(options.identity.signingKeyObject(), hash),
    token: options.token,
    endpoints: [...options.localEndpoints]
  }))
  return { message, session }
}

export function beginReconnectResponder(message: Uint8Array, options: {
  identity: PeerSyncIdentity
  /** Reused across peer attempts so the local static key is imported once. */
  staticKey?: import('../crypto/noise/index').NoiseStaticKeyPair
  expectedRemoteStatic: Uint8Array
  remotePeerId: string
  transportNonce?: CipherStateOptions
}): { session: NoiseIKResponder; body: HandshakeBody } {
  const session = new NoiseIKResponder({
    staticKey: options.staticKey ?? options.identity.toStaticKey(),
    expectedRemoteStatic: options.expectedRemoteStatic,
    prologue: reconnectPrologue(options.identity.peerId, options.remotePeerId),
    transportNonce: options.transportNonce
  })
  try {
    const read = session.readMessage1(message)
    const body = decodeHandshakeBody(read.payload)
    if (body.token) throw new PeerSyncError('handshake', 'Reconnect handshake must not carry a token')
    const remoteStatic = session.remoteStatic()
    if (!remoteStatic || !safeEqualBytes(remoteStatic, options.expectedRemoteStatic)) {
      throw new PeerSyncError('peer-pinned', 'Reconnect static key does not match the pin')
    }
    if (!verifyHandshakeHash(body.signPub, read.handshakeHash, body.signature)) {
      throw new PeerSyncError('handshake', 'Handshake signature is invalid')
    }
    const peerId = peerIdFromPublicKeys(remoteStatic, body.signPub)
    if (peerId !== options.remotePeerId) {
      throw new PeerSyncError('peer-pinned', 'Reconnect peer id does not match the pin')
    }
    negotiateHello(LOCAL_HELLO, body.hello)
    return { session, body }
  } catch (error) {
    session.destroy()
    throw error
  }
}

export function finishReconnectResponder(
  session: NoiseIKResponder,
  body: HandshakeBody,
  options: { identity: PeerSyncIdentity; localEndpoints: readonly string[] }
): { reply: Uint8Array; open: OpenSession } {
  const remoteStatic = session.remoteStatic()
  if (!remoteStatic) throw new PeerSyncError('handshake', 'Handshake did not produce a remote static key')
  const reply = session.writeMessage2((hash) => encodeHandshakeBody({
    hello: LOCAL_HELLO,
    signPub: options.identity.signingPublicKey(),
    signature: signHandshakeHash(options.identity.signingKeyObject(), hash),
    endpoints: [...options.localEndpoints]
  }))
  const negotiated = negotiateHello(LOCAL_HELLO, body.hello)
  const handshakeHash = session.handshakeHash()
  const [send, recv] = session.split()
  const peerId = peerIdFromPublicKeys(remoteStatic, body.signPub)
  session.destroy()
  return {
    reply,
    open: {
      send,
      recv,
      sas: sasCode(handshakeHash),
      remoteStatic,
      remoteSignPub: body.signPub,
      remoteEndpoints: body.endpoints,
      peerId,
      handshakeHash,
      caps: negotiated.caps
    }
  }
}

export function buildReconnectMsg1(options: {
  identity: PeerSyncIdentity
  remoteStatic: Uint8Array
  remotePeerId: string
  localEndpoints: readonly string[]
  transportNonce?: CipherStateOptions
}): { message: Uint8Array; session: NoiseIKInitiator } {
  const session = new NoiseIKInitiator({
    staticKey: options.identity.toStaticKey(),
    remoteStatic: options.remoteStatic,
    expectedRemoteStatic: options.remoteStatic,
    prologue: reconnectPrologue(options.identity.peerId, options.remotePeerId),
    transportNonce: options.transportNonce
  })
  const message = session.writeMessage1((hash) => encodeHandshakeBody({
    hello: LOCAL_HELLO,
    signPub: options.identity.signingPublicKey(),
    signature: signHandshakeHash(options.identity.signingKeyObject(), hash),
    endpoints: [...options.localEndpoints]
  }))
  return { message, session }
}

export function finishReconnectInitiator(session: NoiseIKInitiator, message2: Uint8Array, options: {
  remoteStatic: Uint8Array
  remoteSignPub: Uint8Array
  remotePeerId: string
}): OpenSession {
  try {
    const read = session.readMessage2(message2)
    const body = decodeHandshakeBody(read.payload)
    if (body.token) throw new PeerSyncError('handshake', 'Reconnect handshake must not carry a token')
    if (!safeEqualBytes(body.signPub, options.remoteSignPub)) {
      throw new PeerSyncError('peer-pinned', 'Reconnect signing key does not match the pin')
    }
    if (!verifyHandshakeHash(body.signPub, read.handshakeHash, body.signature)) {
      throw new PeerSyncError('handshake', 'Handshake signature is invalid')
    }
    const negotiated = negotiateHello(LOCAL_HELLO, body.hello)
    const handshakeHash = session.handshakeHash()
    const [send, recv] = session.split()
    session.destroy()
    return {
      send,
      recv,
      sas: sasCode(handshakeHash),
      remoteStatic: new Uint8Array(options.remoteStatic),
      remoteSignPub: new Uint8Array(options.remoteSignPub),
      remoteEndpoints: body.endpoints,
      peerId: options.remotePeerId,
      handshakeHash,
      caps: negotiated.caps
    }
  } catch (error) {
    session.destroy()
    throw error
  }
}

export function sealFrame(cipher: CipherState, plaintext: Uint8Array): Uint8Array {
  return cipher.encryptWithAd(EMPTY_AD, plaintext)
}

export function openFrame(cipher: CipherState, ciphertext: Uint8Array): Uint8Array {
  return cipher.decryptWithAd(EMPTY_AD, ciphertext)
}
