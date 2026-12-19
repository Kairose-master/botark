/**
 * Noise CipherState for AES-256-GCM.
 * Nonce is a big-endian u64 at IV bytes 4..11. The value 2^64-1 is reserved for Rekey().
 */
import { createCipheriv, createDecipheriv } from 'node:crypto'

const TAG_LENGTH = 16
const REKEY_NONCE = 0xffffffffffffffffn

export class CipherState {
  private key: Uint8Array | null = null
  private n = 0
  /** Next nonce that has not been consumed. A lower `n` is reuse. */
  private issued = 0
  private poisoned = false

  constructor(key?: Uint8Array) {
    if (key) this.key = new Uint8Array(key)
  }

  hasKey(): boolean {
    return this.key !== null
  }

  private iv(): Buffer {
    if (this.n < this.issued) {
      this.poisoned = true
      throw new Error('CipherState: nonce reuse')
    }
    if (this.n >= Number.MAX_SAFE_INTEGER) {
      this.poisoned = true
      throw new Error('CipherState: nonce exhausted')
    }
    const iv = Buffer.alloc(12)
    iv.writeBigUInt64BE(BigInt(this.n), 4)
    this.n += 1
    this.issued = this.n
    return iv
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.poisoned) throw new Error('CipherState: poisoned')
    if (!this.key) return plaintext
    try {
      const cipher = createCipheriv('aes-256-gcm', this.key, this.iv())
      cipher.setAAD(ad)
      return new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]))
    } catch (error) {
      this.poisoned = true
      throw error
    }
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.poisoned) throw new Error('CipherState: poisoned')
    if (!this.key) return ciphertext
    try {
      if (ciphertext.length < TAG_LENGTH) throw new Error('CipherState: ciphertext too short')
      const decipher = createDecipheriv('aes-256-gcm', this.key, this.iv())
      decipher.setAAD(ad)
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LENGTH))
      return new Uint8Array(
        Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_LENGTH)), decipher.final()])
      )
    } catch (error) {
      this.poisoned = true
      throw error
    }
  }

  /**
   * Noise Rekey(): k = ENCRYPT(k, 2^64-1, zerolen, 32 zero bytes), tag discarded.
   * `n` is left unchanged. Both sides that share `k` derive the same next key.
   */
  rekey(): void {
    if (this.poisoned) throw new Error('CipherState: poisoned')
    if (!this.key) throw new Error('CipherState: no key')
    try {
      const nonce = Buffer.alloc(12)
      nonce.writeBigUInt64BE(REKEY_NONCE, 4)
      const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
      cipher.setAAD(Buffer.alloc(0))
      const body = Buffer.concat([cipher.update(Buffer.alloc(32)), cipher.final()])
      const next = new Uint8Array(body.subarray(0, 32))
      this.key.fill(0)
      this.key = next
    } catch (error) {
      this.poisoned = true
      throw error
    }
  }

  /** Drop the AES key. Matches the DS Bot cipher teardown: poison, then zero-fill. */
  destroy(): void {
    this.poisoned = true
    if (this.key) {
      this.key.fill(0)
      this.key = null
    }
  }
}
