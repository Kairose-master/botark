import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parsePairingUri } from '@shared/mobileSync'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { PeerSyncIdentity } from './identity'
import {
  INVITE_LEDGER_FILE_NAME,
  INVITE_LEDGER_MAX,
  INVITE_TTL_MS,
  InviteReplayGuard,
  createInvite,
  decodeInvite,
  encodeInvite
} from './invite'
import { X25519_LOW_ORDER_PUBLIC_KEYS, bytesToBase64Url, inviteIdFromNonce, peerIdFromPublicKeys } from './keys'

const dirs: string[] = []
const T = 1_750_000_000_000

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-invite-'))
  dirs.push(dir)
  return dir
}

function keypair(): { staticPublicKey: Uint8Array; signingPublicKey: Uint8Array } {
  const id = PeerSyncIdentity.generate()
  const keys = { staticPublicKey: id.publicKey(), signingPublicKey: id.signingPublicKey() }
  id.destroy()
  return keys
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerSync invites', () => {
  it('round-trips a botark://peer-invite token', () => {
    const keys = keypair()
    const nonce = Uint8Array.from(randomBytes(32))
    const { invite, token } = createInvite({
      ...keys,
      nonce,
      label: 'Ada',
      endpoints: ['192.168.1.20:4242'],
      now: T
    })
    expect(token.startsWith('botark://peer-invite?')).toBe(true)
    expect(token).toContain('spk=')
    expect(parsePairingUri(token)).toBeNull()
    expect(invite.peerId).toBe(peerIdFromPublicKeys(keys.staticPublicKey, keys.signingPublicKey))
    expect(invite.nonce.byteLength).toBe(32)
    expect(invite.endpoints).toEqual(['192.168.1.20:4242'])
    expect(invite.expiresAt - invite.issuedAt).toBe(INVITE_TTL_MS)
    const decoded = decodeInvite(token, { now: T })
    expect(decoded.staticPublicKey).toEqual(keys.staticPublicKey)
    expect(decoded.signingPublicKey).toEqual(keys.signingPublicKey)
    expect(decoded.nonce).toEqual(nonce)
    expect(encodeInvite(decoded)).toBe(token)
  })

  it('rejects an expired invite and an all-zero or low-order public key', () => {
    const keys = keypair()
    const { token, invite } = createInvite({ ...keys, now: T })
    expect(() => decodeInvite(token, { now: invite.expiresAt })).toThrow(expect.objectContaining({ code: 'invite-expired' }))
    expect(() => createInvite({ ...keys, staticPublicKey: new Uint8Array(32), now: T })).toThrow(/all zeros/)
    expect(() => createInvite({ ...keys, staticPublicKey: X25519_LOW_ORDER_PUBLIC_KEYS[3]!, now: T })).toThrow(/low-order/)
    expect(() => createInvite({ ...keys, signingPublicKey: new Uint8Array(32), now: T })).toThrow(/small-order/)
    expect(() => encodeInvite({ ...invite, expiresAt: invite.issuedAt + 999 })).toThrow(PeerSyncError)
  })

  it('rejects invisible label characters and malformed percent-encoding', () => {
    const keys = keypair()
    for (const label of ['ba\u0085d', 'ba\u2028d', 'ba\u200Ed', 'ba\u200Bd', 'ba\uFFFDd']) {
      expect(() => createInvite({ ...keys, label, now: T }), label).toThrow(PeerSyncError)
    }
    const { token } = createInvite({ ...keys, label: 'Ada', now: T })
    expect(() => decodeInvite(token.replace('label=Ada', 'label=%FF'), { now: T })).toThrow(
      expect.objectContaining({ code: 'invite-malformed' })
    )
  })

  it('accepts LAN and Tailscale endpoints and rejects loopback, public, metadata, and port 19472', () => {
    const keys = keypair()
    const { invite } = createInvite({
      ...keys,
      endpoints: ['192.168.1.20:9', '100.64.1.8:443'],
      now: T
    })
    expect(invite.endpoints).toEqual(['192.168.1.20:9', '100.64.1.8:443'])
    expect(createInvite({ ...keys, endpoints: ['printer:9'], now: T }).invite.endpoints).toEqual(['printer:9'])
    for (const endpoint of [
      '127.0.0.1:9',
      '8.8.8.8:53',
      '192.168.0.1:19472',
      '2130706433:9',
      '0x7f000001:9',
      '017700000001:9',
      '0xa9fea9fe:9',
      '127.1:9',
      '169.254.169.254:80',
      '100.100.100.200:80',
      '[fd00:ec2::254]:80'
    ]) {
      expect(() => createInvite({ ...keys, endpoints: [endpoint], now: T }), endpoint).toThrow(PeerSyncError)
    }
  })

  it('blocks a replay of the same nonce, including a rewritten token', () => {
    const dir = tempDir()
    const keys = keypair()
    const nonce = Uint8Array.from(randomBytes(32))
    const first = createInvite({ ...keys, nonce, label: 'A', now: T })
    const rewritten = createInvite({ ...keys, nonce, label: 'B', now: T + 60_000 })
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

  it('evicts the oldest consume when the ledger is full', () => {
    const dir = tempDir()
    const keys = keypair()
    // Seed one short of capacity in a single write instead of 255 sequential
    // sync atomic writes (which hit Windows Defender / NTFS latency in CI).
    const nonces = Array.from({ length: INVITE_LEDGER_MAX }, () => Uint8Array.from(randomBytes(32)))
    const seeded = nonces.slice(0, -1)
    const ledgerPath = join(dir, INVITE_LEDGER_FILE_NAME)
    writeJsonAtomic(
      ledgerPath,
      {
        version: 1,
        consumed: seeded.map((nonce, i) => ({
          id: inviteIdFromNonce(nonce),
          expiresAt: T + i + INVITE_TTL_MS,
          consumedAt: T + i
        }))
      },
      0o600
    )
    const guard = new InviteReplayGuard({ directory: dir })
    const lastSlot = nonces[INVITE_LEDGER_MAX - 1]!
    const fillAt = T + INVITE_LEDGER_MAX - 1
    guard.consume(createInvite({ ...keys, nonce: lastSlot, now: fillAt }).token, fillAt)
    expect(guard.wasConsumed(nonces[0]!, fillAt)).toBe(true)

    const extra = Uint8Array.from(randomBytes(32))
    const at = T + INVITE_LEDGER_MAX
    guard.consume(createInvite({ ...keys, nonce: extra, now: at }).token, at)
    expect(guard.wasConsumed(nonces[0]!, at)).toBe(false)
    expect(guard.wasConsumed(nonces[1]!, at)).toBe(true)
    expect(guard.wasConsumed(lastSlot, at)).toBe(true)
    expect(guard.wasConsumed(extra, at)).toBe(true)
    expect(() => guard.consume(createInvite({ ...keys, nonce: extra, now: at }).token, at)).toThrow(
      expect.objectContaining({ code: 'invite-replay' })
    )

    const disk = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { consumed: Array<{ id: string }> }
    expect(disk.consumed).toHaveLength(INVITE_LEDGER_MAX)
    expect(disk.consumed.some((entry) => entry.id === inviteIdFromNonce(nonces[0]!))).toBe(false)
    const reloaded = new InviteReplayGuard({ directory: dir })
    expect(reloaded.wasConsumed(nonces[0]!, at)).toBe(false)
    expect(reloaded.wasConsumed(nonces[1]!, at)).toBe(true)
    expect(reloaded.wasConsumed(extra, at)).toBe(true)
  })

  it('does not clobber a ledger written by another instance', () => {
    const dir = tempDir()
    const keys = keypair()
    const first = new InviteReplayGuard({ directory: dir })
    const stale = new InviteReplayGuard({ directory: dir })
    const nonceA = Uint8Array.from(randomBytes(32))
    const nonceB = Uint8Array.from(randomBytes(32))
    first.consume(createInvite({ ...keys, nonce: nonceA, now: T }).token, T)
    expect(() => stale.consume(createInvite({ ...keys, nonce: nonceB, now: T }).token, T)).toThrow(
      expect.objectContaining({ code: 'invite-ledger-conflict' })
    )
    const text = readFileSync(join(dir, INVITE_LEDGER_FILE_NAME), 'utf8')
    expect(text).toContain(inviteIdFromNonce(nonceA))
    expect(text).not.toContain(inviteIdFromNonce(nonceB))
    expect(stale.wasConsumed(nonceB, T)).toBe(false)
    const nonceC = Uint8Array.from(randomBytes(32))
    first.consume(createInvite({ ...keys, nonce: nonceC, now: T + 1 }).token, T + 1)
    const reloaded = new InviteReplayGuard({ directory: dir })
    const other = new InviteReplayGuard({ directory: dir })
    expect(reloaded.wasConsumed(nonceA, T + 1)).toBe(true)
    expect(reloaded.wasConsumed(nonceC, T + 1)).toBe(true)
    const nonceD = Uint8Array.from(randomBytes(32))
    reloaded.consume(createInvite({ ...keys, nonce: nonceD, now: T + 2 }).token, T + 2)
    expect(() => other.consume(createInvite({ ...keys, nonce: nonceB, now: T + 2 }).token, T + 2)).toThrow(
      expect.objectContaining({ code: 'invite-ledger-conflict' })
    )
    const finalText = readFileSync(join(dir, INVITE_LEDGER_FILE_NAME), 'utf8')
    expect(finalText).toContain(inviteIdFromNonce(nonceD))
    expect(finalText).not.toContain(inviteIdFromNonce(nonceB))
  })
})
