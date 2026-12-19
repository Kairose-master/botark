import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { PeerStore } from './peerStore'
import { tokenHash } from './invite'

const dirs: string[] = []

function freshStore(): PeerStore {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-store-'))
  dirs.push(dir)
  const store = new PeerStore(dir)
  store.load()
  return store
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('peer store', () => {
  it('starts disabled and walks handshaking to paired, then revoke denies the peer', () => {
    const store = freshStore()
    expect(store.enabled).toBe(false)
    store.setEnabled(true)
    const peer = store.beginPeer({
      peerId: 'A'.repeat(26),
      idPub: 'id',
      staticPub: 'static',
      displayName: 'Bea',
      safetyNumber: '00000 00000'
    })
    expect(peer.status).toBe('handshaking')
    expect(() => store.transition(peer.peerId, 'paired')).toThrow(/Cannot move/)
    store.transition(peer.peerId, 'awaiting_sas')
    store.transition(peer.peerId, 'paired')
    store.revoke(peer.peerId, 'revoked')
    store.putInvite({ tokenHash: 'ab'.repeat(32), expiresAtSec: 50, failures: 0, createdAtMs: 1 })
    expect(store.isDenied(peer.peerId)).toBe(true)
    expect(store.statusOf(peer.peerId)).toBe('revoked')
    expect(() => store.transition(peer.peerId, 'paired')).toThrow(/Cannot move/)

    const reloaded = new PeerStore(store.peersPath.replace(/peers\.json$/, ''))
    reloaded.load()
    expect(reloaded.enabled).toBe(true)
    expect(reloaded.isDenied(peer.peerId)).toBe(true)
    expect(reloaded.peers[0]?.status).toBe('revoked')
    if (process.platform !== 'win32') {
      expect(statSync(store.peersPath).mode & 0o777).toBe(0o600)
      expect(statSync(store.invitesPath).mode & 0o777).toBe(0o600)
    }
  })

  it('drops in-progress peers on reload and keeps invite hashes one-time', () => {
    const store = freshStore()
    store.beginPeer({
      peerId: 'B'.repeat(26),
      idPub: 'id',
      staticPub: 'static',
      displayName: 'Bea',
      safetyNumber: '11111 11111'
    })
    store.transition('B'.repeat(26), 'awaiting_sas')
    const token = new Uint8Array(16).fill(7)
    const raw = Buffer.from(token).toString('base64url')
    store.putInvite({
      tokenHash: tokenHash(token),
      expiresAtSec: 2_000_000_000,
      failures: 0,
      createdAtMs: 1
    })
    const disk = readFileSync(store.invitesPath, 'utf8')
    expect(disk).not.toContain(raw)
    expect(store.consumeToken(token, 1_000)).toBe(true)
    expect(store.consumeToken(token, 1_000)).toBe(false)

    const again = new PeerStore(join(store.peersPath, '..'))
    again.load()
    expect(again.peers).toEqual([])
  })

  it('expires an invite and deletes it after five failures', () => {
    const store = freshStore()
    const token = new Uint8Array(16).fill(4)
    store.putInvite({
      tokenHash: tokenHash(token),
      expiresAtSec: 10,
      failures: 0,
      createdAtMs: 1
    })
    expect(store.tokenMatches(token, 11)).toBe(false)
    expect(store.invites).toHaveLength(0)

    const live = new Uint8Array(16).fill(5)
    store.putInvite({
      tokenHash: tokenHash(live),
      expiresAtSec: 100,
      failures: 0,
      createdAtMs: 1
    })
    for (let attempt = 0; attempt < 4; attempt += 1) store.noteFailure(new Uint8Array(16).fill(9), 50)
    expect(store.invites).toHaveLength(1)
    expect(store.invites[0]?.failures).toBe(4)
    store.noteFailure(null, 50)
    expect(store.invites).toHaveLength(0)
    expect(store.tokenMatches(live, 50)).toBe(false)
  })
})
