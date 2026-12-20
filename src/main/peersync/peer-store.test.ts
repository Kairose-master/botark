import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerSyncIdentity } from './identity'
import { INVITE_TTL_MS, InviteReplayGuard, createInvite } from './invite'
import { bytesToBase64Url, peerIdFromPublicKey } from './keys'
import { PEER_STORE_FILE_NAME, PEER_STORE_MAX, PeerStore } from './peer-store'

const dirs: string[] = []
const T = 1_760_000_000_000

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-store-'))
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

describe('PeerStore', () => {
  it('pairs from an invite and reloads the pinned peer', () => {
    const dir = tempDir()
    const alice = publicKey()
    const store = new PeerStore(dir)
    const { token, invite } = createInvite({
      publicKey: alice,
      label: 'Ada',
      endpoints: ['10.0.0.8:4000'],
      now: T
    })
    const record = store.pairFromInvite(token, { now: T })
    expect(record).toMatchObject({
      peerId: invite.peerId,
      staticPublicKey: bytesToBase64Url(alice),
      label: 'Ada',
      endpoints: ['10.0.0.8:4000'],
      status: 'paired'
    })
    const reloaded = new PeerStore(dir)
    expect(reloaded.getPeer(record.peerId)).toEqual(store.getPeer(record.peerId))
    expect(reloaded.getPeerByPublicKey(alice)?.peerId).toBe(record.peerId)
  })

  it('rejects a pinned-key conflict and does not trust a swapped key', () => {
    const dir = tempDir()
    const alice = publicKey()
    const bob = publicKey()
    const store = new PeerStore(dir)
    const id = store.addPeer({ publicKey: alice, label: 'Alice', now: T }).peerId
    expect(() => store.addPeer({ publicKey: alice, label: 'Other', now: T + 1 })).toThrow(
      expect.objectContaining({ code: 'peer-exists' })
    )
    expect(store.getPeer(id)?.staticPublicKey).toBe(bytesToBase64Url(alice))
    expect(store.getPeer(id)?.label).toBe('Alice')

    const path = join(dir, PEER_STORE_FILE_NAME)
    const file = JSON.parse(readFileSync(path, 'utf8')) as { peers: Array<{ staticPublicKey: string }> }
    file.peers[0]!.staticPublicKey = bytesToBase64Url(bob)
    writeFileSync(path, JSON.stringify(file))
    const quarantined = new PeerStore(dir)
    expect(quarantined.listPeers()).toEqual([])
    expect(quarantined.getPeer(peerIdFromPublicKey(alice))).toBeNull()
    expect(quarantined.getPeer(peerIdFromPublicKey(bob))).toBeNull()
  })

  it('blocks re-pair of a revoked peer unless restoreRevoked is set', () => {
    const dir = tempDir()
    const alice = publicKey()
    const store = new PeerStore(dir)
    const id = store.addPeer({ publicKey: alice, label: 'Alice', now: T }).peerId
    expect(store.revokePeer(id, T + 10).status).toBe('revoked')
    expect(() => store.addPeer({ publicKey: alice, now: T + 11 })).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    const restored = store.addPeer({
      publicKey: alice,
      label: 'Alice again',
      restoreRevoked: true,
      now: T + 20
    })
    expect(restored).toMatchObject({
      peerId: id,
      staticPublicKey: bytesToBase64Url(alice),
      status: 'paired',
      createdAt: T
    })
    expect(new PeerStore(dir).getPeer(id)?.status).toBe('paired')
  })

  it('clamps updatedAt when the clock rolls back and still reloads', () => {
    const dir = tempDir()
    const alice = publicKey()
    const store = new PeerStore(dir)
    const id = store.addPeer({ publicKey: alice, endpoints: ['10.0.0.8:9'], now: T }).peerId
    expect(store.updateEndpoints(id, ['10.1.1.1:9'], T - 5_000).updatedAt).toBe(T)
    expect(store.revokePeer(id, T - 10_000).updatedAt).toBe(T)
    expect(store.addPeer({ publicKey: alice, restoreRevoked: true, now: T - 20_000 }).updatedAt).toBe(T)
    const reloaded = new PeerStore(dir)
    expect(reloaded.getPeer(id)?.status).toBe('paired')
    expect(reloaded.getPeer(id)?.updatedAt).toBe(T)
    expect(readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('does not burn an invite when the store is full', () => {
    const dir = tempDir()
    const store = new PeerStore(dir)
    for (let i = 0; i < PEER_STORE_MAX; i += 1) store.addPeer({ publicKey: publicKey(), now: T })
    const alice = publicKey()
    const { token, invite } = createInvite({ publicKey: alice, now: T })
    const replay = new InviteReplayGuard({ directory: dir })
    expect(() => store.pairFromInvite(token, { replay, now: T })).toThrow(expect.objectContaining({ code: 'store-full' }))
    expect(replay.wasConsumed(invite.nonce, T)).toBe(false)
    store.removePeer(store.listPeers()[0]!.peerId)
    expect(store.pairFromInvite(token, { replay, now: T }).peerId).toBe(invite.peerId)
    expect(replay.wasConsumed(invite.nonce, T)).toBe(true)
  })

  it('checks invite expiry against the store clock', () => {
    const dir = tempDir()
    const { token } = createInvite({ publicKey: publicKey(), now: T })
    const store = new PeerStore(dir, { now: () => T + INVITE_TTL_MS })
    expect(() => store.pairFromInvite(token)).toThrow(expect.objectContaining({ code: 'invite-expired' }))
    expect(store.listPeers()).toEqual([])
  })

  it('quarantines a corrupt store instead of trusting it', () => {
    const dir = tempDir()
    const path = join(dir, PEER_STORE_FILE_NAME)
    writeFileSync(path, '{')
    expect(new PeerStore(dir).listPeers()).toEqual([])
    expect(readdirSync(dir).some((name) => name.startsWith(`${PEER_STORE_FILE_NAME}.corrupt-`))).toBe(true)
  })
})
