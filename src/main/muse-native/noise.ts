/**
 * Muse compatibility wrapper. The XX initiator and CipherState now live in
 * `src/main/crypto/noise`. Empty prologue and the ephemeral static key on
 * message 3 match the previous Muse client bytes.
 */
import { CipherState, HandshakeState } from '../crypto/noise'

export { CipherState }

const EMPTY = new Uint8Array(0)

/** XX initiator: -> e ; <- e, ee, s, es ; -> s, se */
export class NoiseXXInitiator {
  private readonly hs = new HandshakeState({ pattern: 'XX', role: 'initiator', prologue: EMPTY })
  private phase = 1

  writeMessage1(payload: Uint8Array): Uint8Array {
    if (this.phase !== 1) throw new Error('NoiseXX: writeMessage1 wrong phase')
    const out = this.hs.writeMessage(payload)
    this.phase = 2
    return out
  }

  readMessage2(msg: Uint8Array): Uint8Array {
    if (this.phase !== 2) throw new Error('NoiseXX: readMessage2 wrong phase')
    if (msg.length < 96) throw new Error(`NoiseXX: message 2 too short (${msg.length})`)
    const payload = this.hs.readMessage(msg)
    this.phase = 3
    return payload
  }

  writeMessage3(payload: Uint8Array): Uint8Array {
    if (this.phase !== 3) throw new Error('NoiseXX: writeMessage3 wrong phase')
    const out = this.hs.writeMessage(payload)
    this.phase = 4
    return out
  }

  /** Returns [send, recv]. */
  split(): [CipherState, CipherState] {
    if (this.phase !== 4) throw new Error('NoiseXX: split wrong phase')
    this.phase = 5
    return this.hs.split()
  }

  remoteStatic(): Uint8Array | null {
    return this.hs.remoteStatic()
  }

  handshakeHash(): Uint8Array {
    return this.hs.handshakeHash()
  }
}
