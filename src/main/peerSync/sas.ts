import { hkdfSync } from 'node:crypto'

const SAS_INFO = 'botark-peer-sas-v1'

/** First 4 bytes of HKDF-SHA256(handshake hash), as a zero-padded 6-digit code. */
export function deriveSas(handshakeHash: Uint8Array): string {
  if (handshakeHash.length !== 32) throw new Error('SAS input must be the 32-byte Noise handshake hash')
  const okm = Buffer.from(hkdfSync('sha256', handshakeHash, Buffer.alloc(0), Buffer.from(SAS_INFO), 32))
  const code = okm.readUInt32BE(0) % 1_000_000
  return code.toString().padStart(6, '0')
}
