import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parsePairingUri } from '@shared/mobileSync'
import { writeJsonAtomic } from '../jsonFile'
import { normalizePeerEndpoint } from './endpoints'
import { PeerSyncError } from './errors'
import { PeerSyncIdentity } from './identity'
import {
  INVITE_LEDGER_FILE_NAME,
  INVITE_REPLAY_RETENTION_MS,
  INVITE_TTL_MS,
  INVITE_TOKEN_MAX_BYTES,
  InviteReplayGuard,
  createInvite,
  decodeInvite,
  encodeInvite
} from './invite'
import { X25519_LOW_ORDER_PUBLIC_KEYS, bytesToBase64Url, inviteIdFromNonce, peerIdFromPublicKey } from './keys'

const dirs: string[] = []
const T = 1_750_000_000_000

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-invite-'))
  dirs.push(dir)
  return dir
}

function publicKey(): Uint8Array {
  const id = PeerSyncIdentity.generate()
  const key = id.publicKey()
  id.destroy()
  return key
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerSync invites', () => {
  it('round-trips a canonical botark://peer-invite token', () => {
    const key = publicKey()
    const nonce = Uint8Array.from(randomBytes(16))
    const { invite, token } = createInvite({
      publicKey: key,
      nonce,
      label: '  Alice & Bob/桌面  ',
      endpoints: ['MY-PC.local:4242', '[FD7A:115C:A1E0::1]:41641', '100.64.1.8:443'],
      now: T,
      ttlMs: INVITE_TTL_MS
    })
    expect(token.startsWith('botark://peer-invite?')).toBe(true)
    expect(token.includes('botark://pair?')).toBe(false)
    expect(parsePairingUri(token)).toBeNull()
    expect(invite.label).toBe('Alice & Bob/桌面')
    expect(invite.peerId).toBe(peerIdFromPublicKey(key))
    expect(invite.endpoints).toEqual([
      'my-pc.local:4242',
      '[fd7a:115c:a1e0::1]:41641',
      '100.64.1.8:443'
    ])
    expect(invite.expiresAt - invite.issuedAt).toBe(INVITE_TTL_MS)
    const decoded = decodeInvite(token, { now: T })
    expect(decoded.publicKey).toEqual(key)
    expect(decoded.nonce).toEqual(nonce)
    expect(decoded.label).toBe(invite.label)
    expect(decoded.endpoints).toEqual(invite.endpoints)
    expect(encodeInvite(decoded)).toBe(token)
    expect(decodeInvite(token, { now: T + INVITE_TTL_MS - 1 }).peerId).toBe(decoded.peerId)
  })

  it('rejects bad versions, keys, expiry, size, and endpoints', () => {
    const key = publicKey()
    const { token, invite } = createInvite({
      publicKey: key,
      label: 'Ada',
      endpoints: ['10.1.2.3:9'],
      now: T
    })
    const cases: Array<{ token: string; code: string }> = [
      { token: '', code: 'invite-malformed' },
      { token: 'not a uri', code: 'invite-malformed' },
      { token: token.replace('botark://peer-invite', 'botark://pair'), code: 'invite-malformed' },
      { token: token.replace('v=1', 'v=2'), code: 'invite-version' },
      { token: token.replace('v=1', 'v=1.5'), code: 'invite-malformed' },
      { token: `${token}&redirect=http://evil`, code: 'invite-malformed' },
      { token: token.replace(/pk=[^&]+/, 'pk='), code: 'invite-malformed' },
      { token: token.replace(/pk=[^&]+/, `pk=${'A'.repeat(43)}`), code: 'public-key' },
      { token: token.replace(/pk=[^&]+/, `pk=${bytesToBase64Url(X25519_LOW_ORDER_PUBLIC_KEYS[1]!)}`), code: 'public-key' },
      { token: token.replace(/pk=[^&]+/, `pk=${bytesToBase64Url(nonCanonical(key))}`), code: 'public-key' },
      { token: withExp(token, invite.issuedAt + INVITE_TTL_MS + 1), code: 'invite-malformed' },
      { token: token.replace(`iat=${T}`, `iat=${T + 5 * 60 * 1000}`), code: 'invite-malformed' },
      { token: `${token}&label=${'x'.repeat(65)}`, code: 'invite-malformed' },
      { token: 'x'.repeat(INVITE_TOKEN_MAX_BYTES + 1), code: 'invite-oversized' }
    ]
    for (const item of cases) {
      let code = ''
      try {
        decodeInvite(item.token, { now: T })
      } catch (error) {
        expect(error).toBeInstanceOf(PeerSyncError)
        code = (error as PeerSyncError).code
      }
      expect(code, item.token.slice(0, 80)).toBe(item.code)
    }

    expect(() => decodeInvite(token, { now: invite.expiresAt })).toThrow(expect.objectContaining({ code: 'invite-expired' }))
    expect(() => decodeInvite(token, { now: T + 30_000 })).not.toThrow()
    expect(() => createInvite({ publicKey: key, now: T, ttlMs: INVITE_TTL_MS + 1 })).toThrow(/10 minutes/)
    expect(() => createInvite({ publicKey: key, label: `${'名'.repeat(65)}`, now: T })).toThrow(expect.objectContaining({ code: 'invite-oversized' }))
    expect(() => createInvite({ publicKey: key, label: 'bad\nlabel', now: T })).toThrow(/forbidden/)
    expect(() => createInvite({ publicKey: key, label: 'hide\u202Etxt', now: T })).toThrow(/forbidden/)
    expect(() => createInvite({ publicKey: new Uint8Array(32), now: T })).toThrow(/all zeros/)
    expect(() => createInvite({ publicKey: X25519_LOW_ORDER_PUBLIC_KEYS[3]!, now: T })).toThrow(/low-order/)
    expect(() => createInvite({ publicKey: key, nonce: new Uint8Array(15), now: T })).toThrow(/nonce/)
  })

  it('accepts LAN and Tailscale hints', () => {
    const key = publicKey()
    const accepted: Array<[string, string]> = [
      ['10.0.0.1:1', '10.0.0.1:1'],
      ['172.16.0.1:65535', '172.16.0.1:65535'],
      ['172.31.255.9:9', '172.31.255.9:9'],
      ['192.168.1.20:12345', '192.168.1.20:12345'],
      ['169.254.10.10:1', '169.254.10.10:1'],
      ['100.64.0.1:443', '100.64.0.1:443'],
      ['100.127.255.1:443', '100.127.255.1:443'],
      ['Printer:12345', 'printer:12345'],
      ['Foo.Bar.local:9', 'foo.bar.local:9'],
      ['A.B.ts.net:443', 'a.b.ts.net:443'],
      ['[FE80::1]:9', '[fe80::1]:9'],
      ['[FC00::1]:9', '[fc00::1]:9'],
      ['[FD7A:115C:A1E0::1]:9', '[fd7a:115c:a1e0::1]:9']
    ]
    for (const [input, expected] of accepted) {
      expect(normalizePeerEndpoint(input)).toBe(expected)
    }
    const first = accepted.slice(0, 8)
    expect(createInvite({
      publicKey: key,
      endpoints: first.map(([input]) => input),
      now: T
    }).invite.endpoints).toEqual(first.map(([, expected]) => expected))
  })

  it('rejects suspicious endpoints one at a time', () => {
    const key = publicKey()
    const rejected = [
      'http://10.0.0.1:9',
      'ws://192.168.1.1:9',
      '192.168.1.1:9/mcp',
      'user@192.168.1.1:9',
      '192.168.1.1:9?x=1',
      '127.0.0.1:9',
      '0.0.0.0:9',
      '8.8.8.8:53',
      '255.255.255.255:9',
      '224.0.0.1:9',
      '100.63.0.1:9',
      '100.128.0.1:9',
      '172.15.0.1:9',
      '172.32.0.1:9',
      'localhost:9',
      'evil.example:443',
      'metadata.google.internal:80',
      '[::1]:9',
      '[2001:db8::1]:9',
      '192.168.0.1:19472',
      '192.168.0.1:0',
      '192.168.0.1:65536',
      '192.168.001.1:1',
      '192.168.0.1',
      '[fe80::1%eth0]:9',
      '10.0.0.1:0443'
    ]
    for (const endpoint of rejected) {
      expect(() => createInvite({ publicKey: key, endpoints: [endpoint], now: T }), endpoint).toThrow(PeerSyncError)
    }
    expect(() => createInvite({
      publicKey: key,
      endpoints: Array.from({ length: 9 }, (_, i) => `10.0.0.${i + 1}:9`),
      now: T
    })).toThrow(/8/)
    expect(() => createInvite({
      publicKey: key,
      endpoints: ['10.0.0.1:9', '10.0.0.1:9'],
      now: T
    })).toThrow(/Duplicate/)
    expect(() => createInvite({
      publicKey: key,
      endpoints: ['Printer:9', 'printer:9'],
      now: T
    })).toThrow(/Duplicate/)
  })

  it('tracks a consumed nonce across reloads and ignores a rewritten token', () => {
    const dir = tempDir()
    const key = publicKey()
    const nonce = Uint8Array.from(randomBytes(16))
    const first = createInvite({ publicKey: key, nonce, label: 'A', endpoints: ['10.9.9.9:9'], now: T })
    const rewritten = createInvite({ publicKey: key, nonce, label: 'B', now: T + 60_000 })
    const guard = new InviteReplayGuard({ directory: dir })
    expect(guard.consume(first.token, T).label).toBe('A')
    expect(guard.wasConsumed(nonce, T)).toBe(true)
    expect(() => guard.consume(first.token, T)).toThrow(expect.objectContaining({ code: 'invite-replay' }))
    expect(() => guard.consume(rewritten.token, T + 60_000)).toThrow(expect.objectContaining({ code: 'invite-replay' }))

    const ledgerPath = join(dir, INVITE_LEDGER_FILE_NAME)
    const disk = readFileSync(ledgerPath, 'utf8')
    expect(disk).toContain(inviteIdFromNonce(nonce))
    expect(disk).not.toContain(bytesToBase64Url(nonce))
    expect(disk).not.toContain(first.token)
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    if (process.platform !== 'win32') expect(statSync(ledgerPath).mode & 0o777).toBe(0o600)

    const reloaded = new InviteReplayGuard({ directory: dir })
    expect(() => reloaded.consume(rewritten.token, T + 60_000)).toThrow(expect.objectContaining({ code: 'invite-replay' }))

    const expired = createInvite({ publicKey: key, now: T, ttlMs: 1000 })
    expect(() => reloaded.consume(expired.token, T + 1000)).toThrow(expect.objectContaining({ code: 'invite-expired' }))

    const later = T + INVITE_REPLAY_RETENTION_MS
    const again = createInvite({ publicKey: key, nonce, now: later })
    const fresh = new InviteReplayGuard({ directory: dir })
    expect(fresh.consume(again.token, later).nonce).toEqual(nonce)
    expect(fresh.wasConsumed(nonce, later)).toBe(true)
  })

  it('fails closed on a corrupt or future ledger and does not record an expired invite', () => {
    const dir = tempDir()
    const path = join(dir, INVITE_LEDGER_FILE_NAME)
    writeFileSync(path, '{')
    expect(() => new InviteReplayGuard({ directory: dir })).toThrow(expect.objectContaining({ code: 'invite-ledger-corrupt' }))
    expect(readFileSync(path, 'utf8')).toBe('{')
    writeJsonAtomic(path, { version: 2, consumed: [] })
    expect(() => new InviteReplayGuard({ directory: dir })).toThrow(expect.objectContaining({ code: 'invite-ledger-version' }))
    expect(readFileSync(path, 'utf8')).toContain('"version": 2')

    const empty = tempDir()
    const key = publicKey()
    const { token } = createInvite({ publicKey: key, now: T, ttlMs: 1000 })
    const guard = new InviteReplayGuard({ directory: empty })
    expect(() => guard.consume(token, T + 1000)).toThrow(expect.objectContaining({ code: 'invite-expired' }))
    expect(readdirSync(empty)).toEqual([])
  })
})

function nonCanonical(key: Uint8Array): Uint8Array {
  const copy = new Uint8Array(key)
  copy[31] = copy[31]! | 0x80
  return copy
}

function withExp(token: string, exp: number): string {
  const url = new URL(token)
  url.searchParams.set('exp', String(exp))
  return `botark://peer-invite?${url.searchParams.toString()}`
}
