import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { decodeBase64Url, encodeBase64Url } from '../primitives'

export interface X25519KeyPair {
  priv: KeyObject
  pub: Uint8Array
}

export function generateX25519(): X25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string }
  return { priv: privateKey, pub: decodeBase64Url(jwk.x) }
}

/** Import a raw 32-byte X25519 scalar. The public key is derived, not trusted from the caller. */
export function x25519FromPrivate(raw: Uint8Array): X25519KeyPair {
  if (raw.length !== 32) throw new Error('X25519 private key must be 32 bytes')
  const dummy = encodeBase64Url(new Uint8Array(32))
  const priv = createPrivateKey({
    key: { kty: 'OKP', crv: 'X25519', d: encodeBase64Url(raw), x: dummy },
    format: 'jwk'
  })
  const exported = createPublicKey(priv).export({ format: 'jwk' }) as { x: string }
  return { priv, pub: decodeBase64Url(exported.x) }
}

export function dh(priv: KeyObject, remotePub: Uint8Array): Uint8Array {
  if (remotePub.length !== 32) throw new Error('X25519 public key must be 32 bytes')
  const pub = createPublicKey({
    key: { kty: 'OKP', crv: 'X25519', x: encodeBase64Url(remotePub) },
    format: 'jwk'
  })
  return new Uint8Array(diffieHellman({ privateKey: priv, publicKey: pub }))
}
