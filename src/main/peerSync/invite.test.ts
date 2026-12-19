import { describe, expect, it } from 'vitest'
import { decodeBase64Url, encodeBase64Url } from '../crypto/primitives'
import { buildInviteUri, parseInviteUri, tokenHash } from './invite'
import { deriveSas } from './sas'

const idPub = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const staticPub = Uint8Array.from({ length: 32 }, (_, index) => 255 - index)
const token = Uint8Array.from({ length: 16 }, (_, index) => index + 3)

describe('peer invites', () => {
  it('round-trips the peer-invite URI and stores only a token hash', () => {
    const uri = buildInviteUri({
      idPub,
      staticPub,
      token,
      hosts: [
        { host: '192.168.1.20', port: 19552 },
        { host: '100.64.0.8', port: 19552 }
      ],
      expiresAtSec: 1_700_000_000,
      displayName: 'Ada'
    })
    expect(uri.startsWith('botark://peer-invite?')).toBe(true)
    const parsed = parseInviteUri(uri)
    expect(Buffer.from(parsed.idPub).equals(Buffer.from(idPub))).toBe(true)
    expect(Buffer.from(parsed.staticPub).equals(Buffer.from(staticPub))).toBe(true)
    expect(Buffer.from(parsed.token).equals(Buffer.from(token))).toBe(true)
    expect(parsed.hosts).toEqual([
      { host: '192.168.1.20', port: 19552 },
      { host: '100.64.0.8', port: 19552 }
    ])
    expect(parsed.expiresAtSec).toBe(1_700_000_000)
    expect(parsed.displayName).toBe('Ada')
    expect(tokenHash(token)).toHaveLength(64)
    expect(tokenHash(token)).not.toContain(encodeBase64Url(token))
  })

  it('rejects mobile pairing links, wildcards, and short tokens', () => {
    expect(() => parseInviteUri('botark://pair?v=1')).toThrow(/peer invite/)
    const uri = buildInviteUri({
      idPub,
      staticPub,
      token,
      hosts: [{ host: '127.0.0.1', port: 9 }],
      expiresAtSec: 50,
      displayName: 'Ada'
    })
    const url = new URL(uri)
    url.searchParams.set('h', '0.0.0.0:9')
    expect(() => parseInviteUri(url.toString())).toThrow(/host/)
    url.searchParams.set('h', '127.0.0.1:9')
    url.searchParams.set('t', encodeBase64Url(new Uint8Array(15)))
    expect(() => parseInviteUri(url.toString())).toThrow(/16 bytes/)
    expect(() => decodeBase64Url(url.searchParams.get('t') ?? '')).not.toThrow()
  })
})

describe('pairing SAS', () => {
  it('is a stable zero-padded 6-digit code from the handshake hash', () => {
    const hash = Uint8Array.from({ length: 32 }, (_, index) => index)
    expect(deriveSas(hash)).toBe('847736')
    expect(deriveSas(hash)).toBe(deriveSas(Uint8Array.from(hash)))
    const flipped = new Uint8Array(hash)
    flipped[0] ^= 1
    expect(deriveSas(flipped)).not.toBe(deriveSas(hash))
    expect(deriveSas(hash)).toMatch(/^\d{6}$/)
  })
})
