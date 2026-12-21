const SIGMA_0 = 0x61707865
const SIGMA_1 = 0x3320646e
const SIGMA_2 = 0x79622d32
const SIGMA_3 = 0x6b206574

function rotl32(value: number, shift: number): number {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  )
}

function chachaQuarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[a] = (x[a]! + x[b]!) >>> 0
  x[d] = rotl32(x[d]! ^ x[a]!, 16)
  x[c] = (x[c]! + x[d]!) >>> 0
  x[b] = rotl32(x[b]! ^ x[c]!, 12)
  x[a] = (x[a]! + x[b]!) >>> 0
  x[d] = rotl32(x[d]! ^ x[a]!, 8)
  x[c] = (x[c]! + x[d]!) >>> 0
  x[b] = rotl32(x[b]! ^ x[c]!, 7)
}

function salsaQuarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[b] = (x[b]! ^ rotl32((x[a]! + x[d]!) >>> 0, 7)) >>> 0
  x[c] = (x[c]! ^ rotl32((x[b]! + x[a]!) >>> 0, 9)) >>> 0
  x[d] = (x[d]! ^ rotl32((x[c]! + x[b]!) >>> 0, 13)) >>> 0
  x[a] = (x[a]! ^ rotl32((x[d]! + x[c]!) >>> 0, 18)) >>> 0
}

/**
 * RFC 8439 ChaCha20 stream cipher. KeePass KDBX4 uses ChaCha20 with an initial block
 * counter of 0 (both for the outer payload cipher and the inner protected-value stream).
 * Implemented in pure TypeScript because Electron's BoringSSL omits ChaCha20 from
 * `node:crypto`. Call `dispose()` to wipe internal key/keystream state.
 */
export class ChaCha20Stream {
  private readonly state = new Uint32Array(16)
  private readonly working = new Uint32Array(16)
  private readonly block = Buffer.alloc(64)
  private blockUsed = 64
  private disposed = false

  constructor(key: Uint8Array, nonce: Uint8Array, initialCounter = 0) {
    if (key.length !== 32 || nonce.length !== 12) {
      throw new Error('ChaCha20 requires a 32-byte key and 12-byte nonce.')
    }
    const s = this.state
    s[0] = SIGMA_0
    s[1] = SIGMA_1
    s[2] = SIGMA_2
    s[3] = SIGMA_3
    for (let i = 0; i < 8; i++) s[4 + i] = readU32LE(key, i * 4)
    s[12] = initialCounter >>> 0
    s[13] = readU32LE(nonce, 0)
    s[14] = readU32LE(nonce, 4)
    s[15] = readU32LE(nonce, 8)
  }

  private generateBlock(): void {
    const x = this.working
    const s = this.state
    x.set(s)
    for (let round = 0; round < 10; round++) {
      chachaQuarterRound(x, 0, 4, 8, 12)
      chachaQuarterRound(x, 1, 5, 9, 13)
      chachaQuarterRound(x, 2, 6, 10, 14)
      chachaQuarterRound(x, 3, 7, 11, 15)
      chachaQuarterRound(x, 0, 5, 10, 15)
      chachaQuarterRound(x, 1, 6, 11, 12)
      chachaQuarterRound(x, 2, 7, 8, 13)
      chachaQuarterRound(x, 3, 4, 9, 14)
    }
    for (let i = 0; i < 16; i++) {
      this.block.writeUInt32LE((x[i]! + s[i]!) >>> 0, i * 4)
    }
    s[12] = (s[12]! + 1) >>> 0
    if (s[12] === 0) s[13] = (s[13]! + 1) >>> 0
  }

  xor(input: Uint8Array): Buffer {
    const out = Buffer.alloc(input.length)
    if (this.disposed) return out
    for (let i = 0; i < input.length; i++) {
      if (this.blockUsed === 64) {
        this.generateBlock()
        this.blockUsed = 0
      }
      out[i] = input[i]! ^ this.block[this.blockUsed]!
      this.blockUsed += 1
    }
    return out
  }

  dispose(): void {
    this.disposed = true
    this.state.fill(0)
    this.working.fill(0)
    this.block.fill(0)
  }
}

/** Salsa20/20 stream cipher used by KDBX inner protected-value streams (`InnerRandomStreamID = 2`). */
export class Salsa20Stream {
  private readonly state = new Uint32Array(16)
  private readonly working = new Uint32Array(16)
  private readonly block = Buffer.alloc(64)
  private blockUsed = 64
  private disposed = false

  constructor(key: Uint8Array, nonce: Uint8Array) {
    if (key.length !== 32 || nonce.length !== 8) {
      throw new Error('Salsa20 requires a 32-byte key and 8-byte nonce.')
    }
    const s = this.state
    s[0] = SIGMA_0
    s[5] = SIGMA_1
    s[10] = SIGMA_2
    s[15] = SIGMA_3
    for (let i = 0; i < 4; i++) {
      s[1 + i] = readU32LE(key, i * 4)
      s[11 + i] = readU32LE(key, 16 + i * 4)
      s[6 + i] = readU32LE(nonce, i * 4)
    }
  }

  private generateBlock(): void {
    const x = this.working
    const s = this.state
    x.set(s)
    for (let round = 0; round < 10; round++) {
      salsaQuarterRound(x, 0, 4, 8, 12)
      salsaQuarterRound(x, 5, 9, 13, 1)
      salsaQuarterRound(x, 10, 14, 2, 6)
      salsaQuarterRound(x, 15, 3, 7, 11)
      salsaQuarterRound(x, 0, 1, 2, 3)
      salsaQuarterRound(x, 5, 6, 7, 4)
      salsaQuarterRound(x, 10, 11, 8, 9)
      salsaQuarterRound(x, 15, 12, 13, 14)
    }
    for (let i = 0; i < 16; i++) {
      this.block.writeUInt32LE((x[i]! + s[i]!) >>> 0, i * 4)
    }
    s[8] = (s[8]! + 1) >>> 0
    if (s[8] === 0) s[9] = (s[9]! + 1) >>> 0
  }

  xor(input: Uint8Array): Buffer {
    const out = Buffer.alloc(input.length)
    if (this.disposed) return out
    for (let i = 0; i < input.length; i++) {
      if (this.blockUsed === 64) {
        this.generateBlock()
        this.blockUsed = 0
      }
      out[i] = input[i]! ^ this.block[this.blockUsed]!
      this.blockUsed += 1
    }
    return out
  }

  dispose(): void {
    this.disposed = true
    this.state.fill(0)
    this.working.fill(0)
    this.block.fill(0)
  }
}
