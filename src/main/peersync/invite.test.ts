import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parsePairingUri } from '@shared/mobileSync'
import { PeerSyncError } from './errors'
import { PeerSyncIdentity } from './identity'
import {
  INVITE_LEDGER_FILE_NAME,
  INVITE_TTL_MS,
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
  it('round-trips a botark://peer-invite token', () => {
    const key = publicKey()
    const nonce = Uint8Array.from(randomBytes(16))
    const { invite, token } = createInvite({
      publicKey: key,
      nonce,
      label: 'Ada',
      endpoints: ['192.168.1.20:4242'],
      now: T
    })
    expect(token.startsWith('botark://peer-invite?')).toBe(true)
    expect(parsePairingUri(token)).toBeNull()
    expect(invite.peerId).toBe(peerIdFromPublicKey(key))
    expect(invite.endpoints).toEqual(['192.168.1.20:4242'])
    expect(invite.expiresAt - invite.issuedAt).toBe(INVITE_TTL_MS)
    const decoded = decodeInvite(token, { now: T })
    expect(decoded.publicKey).toEqual(key)
    expect(decoded.nonce).toEqual(nonce)
    expect(encodeInvite(decoded)).toBe(token)
  })

  it('rejects an expired invite and an all-zero or low-order public key', () => {
    const key = publicKey()
    const { token, invite } = createInvite({ publicKey: key, now: T })
    expect(() => decodeInvite(token, { now: invite.expiresAt })).toThrow(expect.objectContaining({ code: 'invite-expired' }))
    expect(() => createInvite({ publicKey: new Uint8Array(32), now: T })).toThrow(/all zeros/)
    expect(() => createInvite({ publicKey: X25519_LOW_ORDER_PUBLIC_KEYS[3]!, now: T })).toThrow(/low-order/)
    expect(() => encodeInvite({ ...invite, expiresAt: invite.issuedAt + 999 })).toThrow(PeerSyncError)
  })

  it('rejects invisible label characters and malformed percent-encoding', () => {
    const key = publicKey()
    for (const label of ['ba\u0085d', 'ba\u2028d', 'ba\u200Ed', 'ba\u200Bd', 'ba\uFFFDd']) {
      expect(() => createInvite({ publicKey: key, label, now: T }), label).toThrow(PeerSyncError)
    }
    const { token } = createInvite({ publicKey: key, label: 'Ada', now: T })
    expect(() => decodeInvite(token.replace('label=Ada', 'label=%FF'), { now: T })).toThrow(
      expect.objectContaining({ code: 'invite-malformed' })
    )
  })

  it('accepts LAN and Tailscale endpoints and rejects loopback, public, and port 19472', () => {
    const key = publicKey()
    const { invite } = createInvite({
      publicKey: key,
      endpoints: ['192.168.1.20:9', '100.64.1.8:443'],
      now: T
    })
    expect(invite.endpoints).toEqual(['192.168.1.20:9', '100.64.1.8:443'])
    expect(createInvite({ publicKey: key, endpoints: ['printer:9'], now: T }).invite.endpoints).toEqual(['printer:9'])
    for (const endpoint of [
      '127.0.0.1:9',
      '8.8.8.8:53',
      '192.168.0.1:19472',
      '2130706433:9',
      '0x7f000001:9',
      '017700000001:9',
      '0xa9fea9fe:9',
      '127.1:9'
    ]) {
      expect(() => createInvite({ publicKey: key, endpoints: [endpoint], now: T }), endpoint).toThrow(PeerSyncError)
    }
  })

  it('blocks a replay of the same nonce, including a rewritten token', () => {
    const dir = tempDir()
    const key = publicKey()
    const nonce = Uint8Array.from(randomBytes(16))
    const first = createInvite({ publicKey: key, nonce, label: 'A', now: T })
    const rewritten = createInvite({ publicKey: key, nonce, label: 'B', now: T + 60_000 })
    const guard = new InviteReplayGuard({ directory: dir })
    expect(guard.consume(first.token, T).label).toBe('A')
    expect(() => guard.consume(first.token, T)).toThrow(expect.objectContaining({ code: 'invite-replay' }))
    expect(() => guard.consume(rewritten.token, T + 60_000)).toThrow(expect.objectContaining({ code: 'invite-replay' }))

    const disk = readFileSync(join(dir, INVITE_LEDGER_FILE_NAME), 'utf8')
    expect(disk).toContain(inviteIdFromNonce(nonce))
    expect(disk).not.toContain(bytesToBase64Url(nonce))
    expect(() => new InviteReplayGuard({ directory: dir }).consume(rewritten.token, T + 60_000)).toThrow(
      expect.objectContaining({ code: 'invite-replay' })
    )
  })
})
