/**
 * Noise HandshakeState for XX and IK, initiator or responder.
 * Cipher is AES-GCM and the hash is SHA-256 (`Noise_*_25519_AESGCM_SHA256`).
 */
import { concat } from './bytes'
import { CipherState } from './cipherState'
import { SymmetricState } from './symmetricState'
import { dh, generateX25519, type X25519KeyPair } from './x25519'

export type NoisePatternName = 'XX' | 'IK'
export type NoiseRole = 'initiator' | 'responder'

type Token = 'e' | 's' | 'ee' | 'es' | 'se' | 'ss'

interface Pattern {
  name: string
  /** IK hashes the responder static key before the first message. XX has none. */
  preResponderStatic: boolean
  messages: Token[][]
}

const PATTERNS: Record<NoisePatternName, Pattern> = {
  XX: {
    name: 'Noise_XX_25519_AESGCM_SHA256',
    preResponderStatic: false,
    messages: [['e'], ['e', 'ee', 's', 'es'], ['s', 'se']]
  },
  IK: {
    name: 'Noise_IK_25519_AESGCM_SHA256',
    preResponderStatic: true,
    messages: [['e', 'es', 's', 'ss'], ['e', 'ee', 'se']]
  }
}

export interface HandshakeOptions {
  pattern: NoisePatternName
  role: NoiseRole
  prologue?: Uint8Array
  staticKey?: X25519KeyPair
  remoteStatic?: Uint8Array
  /** Consumed in order instead of generating fresh ephemerals. Test vectors only. */
  ephemeralKeys?: X25519KeyPair[]
}

/** PeerSync prologue: the UTF-8 label `botark-peersync` followed by protocol byte 0x01. */
export function peerSyncPrologue(): Uint8Array {
  const label = new TextEncoder().encode('botark-peersync')
  const out = new Uint8Array(label.length + 1)
  out.set(label)
  out[label.length] = 0x01
  return out
}

export class HandshakeState {
  private readonly pattern: Pattern
  private readonly role: NoiseRole
  private readonly ss: SymmetricState
  private readonly queuedEphemeral: X25519KeyPair[]
  private s: X25519KeyPair | null
  private e: X25519KeyPair | null = null
  private rs: Uint8Array | null
  private re: Uint8Array | null = null
  private messageIndex = 0
  private didSplit = false

  constructor(options: HandshakeOptions) {
    this.pattern = PATTERNS[options.pattern]
    this.role = options.role
    this.s = options.staticKey ?? null
    this.rs = options.remoteStatic ? new Uint8Array(options.remoteStatic) : null
    this.queuedEphemeral = [...(options.ephemeralKeys ?? [])]
    this.ss = new SymmetricState(this.pattern.name, options.prologue ?? new Uint8Array(0))
    if (this.pattern.preResponderStatic) {
      if (this.role === 'initiator') {
        if (!this.rs) throw new Error('Noise: IK initiator requires the responder static key')
        this.ss.mixHash(this.rs)
      } else {
        this.ss.mixHash(this.requireLocalStatic(false).pub)
      }
    }
  }

  writeMessage(payload: Uint8Array): Uint8Array {
    this.assertTurn(true)
    const tokens = this.pattern.messages[this.messageIndex]!
    const out = this.process(tokens, payload, true, new Uint8Array(0))
    this.messageIndex += 1
    return out
  }

  readMessage(message: Uint8Array): Uint8Array {
    this.assertTurn(false)
    const tokens = this.pattern.messages[this.messageIndex]!
    const payload = this.process(tokens, new Uint8Array(0), false, message)
    this.messageIndex += 1
    return payload
  }

  /** Returns [initiator→responder, responder→initiator]. */
  split(): [CipherState, CipherState] {
    if (this.messageIndex !== this.pattern.messages.length) throw new Error('Noise: handshake incomplete')
    if (this.didSplit) throw new Error('Noise: split already called')
    this.didSplit = true
    return this.ss.split()
  }

  remoteStatic(): Uint8Array | null {
    return this.rs ? new Uint8Array(this.rs) : null
  }

  handshakeHash(): Uint8Array {
    return this.ss.handshakeHash()
  }

  private assertTurn(writing: boolean): void {
    if (this.didSplit || this.messageIndex >= this.pattern.messages.length) {
      throw new Error('Noise: handshake finished')
    }
    const initiatorTurn = this.messageIndex % 2 === 0
    const myTurn = this.role === 'initiator' ? initiatorTurn : !initiatorTurn
    if (writing !== myTurn) throw new Error('Noise: wrong handshake role for this message')
  }

  private process(tokens: Token[], payload: Uint8Array, writing: boolean, message: Uint8Array): Uint8Array {
    const parts: Uint8Array[] = []
    let offset = 0
    const take = (length: number): Uint8Array => {
      if (offset + length > message.length) throw new Error('Noise: truncated handshake message')
      const slice = message.slice(offset, offset + length)
      offset += length
      return slice
    }

    for (const token of tokens) {
      if (token === 'e') {
        if (writing) {
          this.e = this.takeEphemeral()
          parts.push(this.e.pub)
          this.ss.mixHash(this.e.pub)
        } else {
          const pub = take(32)
          this.re = pub
          this.ss.mixHash(pub)
        }
        continue
      }
      if (token === 's') {
        if (writing) {
          parts.push(this.ss.encryptAndHash(this.requireLocalStatic(true).pub))
        } else {
          const pub = this.ss.decryptAndHash(take(this.ss.hasKey() ? 48 : 32))
          if (pub.length !== 32) throw new Error('Noise: remote static key length')
          this.rs = pub
        }
        continue
      }
      this.ss.mixKey(this.dhFor(token))
    }

    if (writing) {
      parts.push(this.ss.encryptAndHash(payload))
      return concat(...parts)
    }
    return this.ss.decryptAndHash(take(message.length - offset))
  }

  private dhFor(token: 'ee' | 'es' | 'se' | 'ss'): Uint8Array {
    if (token === 'ee') {
      if (!this.e || !this.re) throw new Error('Noise: missing ephemeral for ee')
      return dh(this.e.priv, this.re)
    }
    if (token === 'ss') {
      if (!this.s || !this.rs) throw new Error('Noise: missing static for ss')
      return dh(this.s.priv, this.rs)
    }
    if (token === 'es') {
      if (this.role === 'initiator') {
        if (!this.e || !this.rs) throw new Error('Noise: missing key for es')
        return dh(this.e.priv, this.rs)
      }
      if (!this.s || !this.re) throw new Error('Noise: missing key for es')
      return dh(this.s.priv, this.re)
    }
    if (this.role === 'initiator') {
      if (!this.s || !this.re) throw new Error('Noise: missing key for se')
      return dh(this.s.priv, this.re)
    }
    if (!this.e || !this.rs) throw new Error('Noise: missing key for se')
    return dh(this.e.priv, this.rs)
  }

  private requireLocalStatic(generate: boolean): X25519KeyPair {
    if (!this.s) {
      if (!generate) throw new Error('Noise: local static key required')
      this.s = generateX25519()
    }
    return this.s
  }

  private takeEphemeral(): X25519KeyPair {
    return this.queuedEphemeral.shift() ?? generateX25519()
  }
}
