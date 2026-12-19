import { createHash, createHmac } from 'node:crypto'
import { concat } from './bytes'
import { CipherState } from './cipherState'

function hmac(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac('sha256', key).update(data).digest())
}

/** Noise HKDF with two 32-byte outputs (HMAC-SHA256). */
function hkdf2(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(ck, ikm)
  const out1 = hmac(temp, Uint8Array.of(1))
  const out2 = hmac(temp, concat(out1, Uint8Array.of(2)))
  return [out1, out2]
}

function protocolHash(name: string): Uint8Array {
  const bytes = new TextEncoder().encode(name)
  if (bytes.length <= 32) {
    const padded = new Uint8Array(32)
    padded.set(bytes)
    return padded
  }
  return new Uint8Array(createHash('sha256').update(bytes).digest())
}

export class SymmetricState {
  private h: Uint8Array
  private ck: Uint8Array
  private cs = new CipherState()

  constructor(protocolName: string, prologue: Uint8Array) {
    const hashed = protocolHash(protocolName)
    this.h = hashed
    this.ck = new Uint8Array(hashed)
    this.mixHash(prologue)
  }

  hasKey(): boolean {
    return this.cs.hasKey()
  }

  mixHash(data: Uint8Array): void {
    this.h = new Uint8Array(createHash('sha256').update(concat(this.h, data)).digest())
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf2(this.ck, ikm)
    this.ck.fill(0)
    this.ck = ck
    this.cs.destroy()
    this.cs = new CipherState(k)
    k.fill(0)
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cs.encryptWithAd(this.h, plaintext)
    this.mixHash(ciphertext)
    return ciphertext
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cs.decryptWithAd(this.h, ciphertext)
    this.mixHash(ciphertext)
    return plaintext
  }

  /** Spec order: [initiator→responder, responder→initiator]. */
  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, new Uint8Array(0))
    const pair: [CipherState, CipherState] = [new CipherState(k1), new CipherState(k2)]
    k1.fill(0)
    k2.fill(0)
    this.ck.fill(0)
    this.cs.destroy()
    return pair
  }

  handshakeHash(): Uint8Array {
    return new Uint8Array(this.h)
  }
}
