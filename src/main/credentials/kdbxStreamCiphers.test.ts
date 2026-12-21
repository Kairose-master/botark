import { createCipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ChaCha20Stream, Salsa20Stream } from './kdbxStreamCiphers'

describe('ChaCha20Stream', () => {
  it('matches RFC 8439 section 2.4.2 encryption test vector (counter = 1)', () => {
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
    const nonce = Buffer.from('000000000000004a00000000', 'hex')
    const plaintext = Buffer.from(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
      'utf8'
    )
    const expectedHex =
      '6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0b' +
      'f91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d8' +
      '07ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab7793736' +
      '5af90bbf74a35be6b40b8eedf2785e42874d'
    const stream = new ChaCha20Stream(key, nonce, 1)
    const encrypted = stream.xor(plaintext)
    expect(encrypted.toString('hex')).toBe(expectedHex)
    const decryptStream = new ChaCha20Stream(key, nonce, 1)
    const decrypted = decryptStream.xor(encrypted)
    expect(decrypted.toString('utf8')).toBe(plaintext.toString('utf8'))
  })

  it('matches Node OpenSSL chacha20 when starting at counter 0 across block boundaries and chunked reads', () => {
    const key = Buffer.from('1c9240a5eb55d38af333888604f6b5f0473917c1402b80099dca5cbc207075c0', 'hex')
    const nonce = Buffer.from('000000000102030405060708', 'hex')
    const iv16 = Buffer.concat([Buffer.from([0, 0, 0, 0]), nonce])
    const plaintext = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) & 0xff))
    const cipher = createCipheriv('chacha20', key, iv16)
    const expected = Buffer.concat([cipher.update(plaintext), cipher.final()])

    const stream = new ChaCha20Stream(key, nonce, 0)
    const partA = stream.xor(plaintext.subarray(0, 13))
    const partB = stream.xor(plaintext.subarray(13, 77))
    const partC = stream.xor(plaintext.subarray(77))
    expect(Buffer.concat([partA, partB, partC])).toEqual(expected)
    stream.dispose()
  })

  it('rejects invalid key/nonce sizes and zeroizes internal state on dispose', () => {
    expect(() => new ChaCha20Stream(Buffer.alloc(16), Buffer.alloc(12))).toThrow()
    expect(() => new ChaCha20Stream(Buffer.alloc(32), Buffer.alloc(8))).toThrow()
    const stream = new ChaCha20Stream(Buffer.alloc(32, 0x42), Buffer.alloc(12, 0x24))
    stream.xor(Buffer.alloc(70, 0xff))
    stream.dispose()
    expect(stream.xor(Buffer.alloc(4))).toEqual(Buffer.alloc(4))
  })
})

describe('Salsa20Stream', () => {
  it('matches the published ECRYPT / Go x/crypto Salsa20 reference keystream across non-aligned chunks', () => {
    const key = Buffer.alloc(32)
    key[0] = 0x80
    const nonce = Buffer.alloc(8)
    const stream = new Salsa20Stream(key, nonce)
    const block0 = stream.xor(Buffer.alloc(64))
    expect(block0.toString('hex')).toBe(
      'e3be8fdd8beca2e3ea8ef9475b29a6e7' +
        '003951e1097a5c38d23b7a5fad9f6844' +
        'b22c97559e2723c7cbbd3fe4fc8d9a07' +
        '44652a83e72a9c461876af4d7ef1a117'
    )
    stream.xor(Buffer.alloc(128))
    const block3 = stream.xor(Buffer.alloc(64))
    expect(block3.toString('hex')).toBe(
      '57be81f47b17d9ae7c4ff15429a73e10' +
        'acf250ed3a90a93c711308a74c6216a9' +
        'ed84cd126da7f28e8abf8bb63517e1ca' +
        '98e712f4fb2e1a6aed9fdc73291faa17'
    )
    stream.dispose()
  })
})
