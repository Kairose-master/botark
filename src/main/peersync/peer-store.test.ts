import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { IDENTITY_FILE_NAME, PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { INVITE_LEDGER_FILE_NAME, InviteReplayGuard, createInvite } from './invite'
import { bytesToBase64Url, peerIdFromPublicKey } from './keys'
import { PEER_STORE_FILE_NAME, PeerStore, type PeerRecord } from './peer-store'
import { PeerStore as StoreFromIndex, createInvite as createFromIndex, peerIdFromPublicKey as peerFromIndex } from './index'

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

function xorBox(): IdentitySecretBox {
  return {
    encrypt(plain) {
      const out = new Uint8Array(plain.byteLength)
      for (let i = 0; i < plain.length; i += 1) out[i] = plain[i]! ^ 0x3c
      return out
    },
    decrypt(cipher) {
      const out = new Uint8Array(cipher.byteLength)
      for (let i = 0; i < cipher.length; i += 1) out[i] = cipher[i]! ^ 0x3c
      return out
    }
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerStore', () => {
  it('exports the foundation API from the barrel', () => {
    expect(StoreFromIndex).toBe(PeerStore)
    expect(createFromIndex).toBe(createInvite)
    expect(peerFromIndex).toBe(peerIdFromPublicKey)
  })

  it('persists peers across reloads and keeps the pinned key', () => {
    const dir = tempDir()
    const alice = publicKey()
    const bob = publicKey()
    const store = new PeerStore(dir, { now: () => T })
    expect(store.listPeers()).toEqual([])
    expect(readdirSync(dir)).toEqual([])

    const paired = store.addPeer({
      publicKey: alice,
      label: '  Alice  ',
      endpoints: ['MY-PC.local:9'],
      now: T
    })
    expect(paired).toMatchObject({
      peerId: peerIdFromPublicKey(alice),
      staticPublicKey: bytesToBase64Url(alice),
      label: 'Alice',
      endpoints: ['my-pc.local:9'],
      status: 'paired',
      createdAt: T,
      updatedAt: T,
      lastSeenAt: null
    })
    store.addPeer({ publicKey: bob, now: T })
    const ids = [peerIdFromPublicKey(alice), peerIdFromPublicKey(bob)].sort()
    expect(store.listPeers().map((peer) => peer.peerId)).toEqual(ids)
    expect(store.getPeer(paired.peerId)?.staticPublicKey).toBe(bytesToBase64Url(alice))
    expect(store.getPeerByPublicKey(alice)?.peerId).toBe(paired.peerId)
    expect(store.getPeer('missing')).toBeNull()
    expect(store.getPeerByPublicKey(publicKey())).toBeNull()

    const path = join(dir, PEER_STORE_FILE_NAME)
    expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([])
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    const reloaded = new PeerStore(dir)
    expect(reloaded.getPeer(paired.peerId)).toEqual(store.getPeer(paired.peerId))
    expect(reloaded.listPeers()).toHaveLength(2)

    const first = reloaded.getPeer(paired.peerId)!
    const second = reloaded.getPeer(paired.peerId)!
    expect(first).not.toBe(second)
    ;(first.endpoints as string[]).push('10.9.9.9:9')
    expect(reloaded.getPeer(paired.peerId)?.endpoints).toEqual(['my-pc.local:9'])

    const before = readFileSync(path, 'utf8')
    expect(() => reloaded.addPeer({ publicKey: alice, label: 'Other', now: T + 5 })).toThrow(
      expect.objectContaining({ code: 'peer-exists' })
    )
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(reloaded.getPeer(paired.peerId)?.label).toBe('Alice')
  })

  it('refuses to re-pair a revoked key unless restore is explicit', () => {
    const dir = tempDir()
    const alice = publicKey()
    const store = new PeerStore(dir)
    const id = store.addPeer({ publicKey: alice, label: 'Alice', endpoints: ['10.1.1.1:9'], now: T }).peerId
    const revoked = store.revokePeer(id, T + 10)
    expect(revoked.status).toBe('revoked')
    expect(revoked.staticPublicKey).toBe(bytesToBase64Url(alice))
    expect(revoked.createdAt).toBe(T)
    const frozen = readFileSync(join(dir, PEER_STORE_FILE_NAME), 'utf8')
    expect(store.revokePeer(id, T + 50).updatedAt).toBe(T + 10)
    expect(readFileSync(join(dir, PEER_STORE_FILE_NAME), 'utf8')).toBe(frozen)
    expect(() => store.addPeer({ publicKey: alice, now: T + 11 })).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    expect(() => store.updateEndpoints(id, ['10.2.2.2:9'], T + 12)).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    expect(() => store.touchLastSeen(id, T + 12)).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    expect(store.getPeer(id)?.status).toBe('revoked')

    const restored = store.addPeer({
      publicKey: alice,
      label: 'Alice again',
      endpoints: ['10.8.8.8:4000'],
      restoreRevoked: true,
      now: T + 20
    })
    expect(restored).toMatchObject({
      peerId: id,
      staticPublicKey: bytesToBase64Url(alice),
      label: 'Alice again',
      endpoints: ['10.8.8.8:4000'],
      status: 'paired',
      createdAt: T,
      updatedAt: T + 20
    })
    const seen = store.touchLastSeen(id, T + 30)
    expect(seen.lastSeenAt).toBe(T + 30)
    expect(() => store.touchLastSeen(id, T + 25)).toThrow(expect.objectContaining({ code: 'peer-invalid' }))
    expect(store.getPeer(id)?.lastSeenAt).toBe(T + 30)
    expect(() => store.updateEndpoints(id, ['http://10.8.8.8:4000'], T + 31)).toThrow(PeerSyncError)
    expect(store.getPeer(id)?.endpoints).toEqual(['10.8.8.8:4000'])
    store.updateEndpoints(id, ['192.168.5.5:50'], T + 40)
    store.removePeer(id)
    expect(store.getPeer(id)).toBeNull()
    expect(store.getPeerByPublicKey(alice)).toBeNull()
    expect(() => store.removePeer(id)).toThrow(expect.objectContaining({ code: 'peer-not-found' }))
    const after = new PeerStore(dir)
    expect(after.listPeers()).toEqual([])
  })

  it('pairs from an invite once, and a tampered pin is quarantined', () => {
    const dir = tempDir()
    const alice = publicKey()
    const bob = publicKey()
    const store = new PeerStore(dir)
    const guard = new InviteReplayGuard({ directory: dir })
    const { token, invite } = createInvite({
      publicKey: alice,
      label: 'Ada',
      endpoints: ['10.0.0.8:4000'],
      now: T
    })
    const record = store.pairFromInvite(token, { replay: guard, now: T })
    expect(record.peerId).toBe(invite.peerId)
    expect(record.label).toBe('Ada')
    expect(record.endpoints).toEqual(['10.0.0.8:4000'])
    expect(() => store.pairFromInvite(token, { replay: guard, now: T })).toThrow(expect.objectContaining({ code: 'peer-exists' }))
    store.removePeer(record.peerId)
    expect(() => store.pairFromInvite(token, { replay: guard, now: T })).toThrow(expect.objectContaining({ code: 'invite-replay' }))
    expect(store.listPeers()).toEqual([])

    const guard2 = new InviteReplayGuard({ directory: tempDir() })
    const second = createInvite({ publicKey: alice, label: 'Ada', endpoints: ['10.0.0.8:4000'], now: T })
    const id = store.pairFromInvite(second.token, { replay: guard2, now: T }).peerId
    store.revokePeer(id, T)
    const blocked = createInvite({ publicKey: alice, label: 'Ada', endpoints: ['10.0.0.8:4000'], now: T })
    expect(() => store.pairFromInvite(blocked.token, { replay: guard2, now: T })).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    expect(guard2.wasConsumed(blocked.invite.nonce, T)).toBe(false)
    const kept = store.pairFromInvite(blocked.token, { replay: guard2, restoreRevoked: true, now: T })
    expect(kept.status).toBe('paired')
    expect(kept.staticPublicKey).toBe(bytesToBase64Url(alice))
    expect(guard2.wasConsumed(blocked.invite.nonce, T)).toBe(true)
    store.removePeer(kept.peerId)
    expect(() => store.pairFromInvite(second.token, { replay: guard2, now: T })).toThrow(
      expect.objectContaining({ code: 'invite-replay' })
    )
    store.addPeer({ publicKey: alice, label: 'Ada', now: T })

    const path = join(dir, PEER_STORE_FILE_NAME)
    const file = JSON.parse(readFileSync(path, 'utf8')) as { peers: Array<{ staticPublicKey: string; peerId: string }> }
    file.peers[0]!.staticPublicKey = bytesToBase64Url(bob)
    writeFileSync(path, JSON.stringify(file))
    const quarantined = new PeerStore(dir)
    expect(quarantined.listPeers()).toEqual([])
    expect(quarantined.getPeer(peerIdFromPublicKey(alice))).toBeNull()
    expect(quarantined.getPeer(peerIdFromPublicKey(bob))).toBeNull()
    const corrupt = readdirSync(dir).find((name) => name.includes(`${PEER_STORE_FILE_NAME}.corrupt-`))
    expect(corrupt).toBeDefined()
    expect(readFileSync(join(dir, corrupt!), 'utf8')).toContain(bytesToBase64Url(bob))
  })

  it('keeps a missing file empty, quarantines garbage, and refuses a future version', () => {
    const missing = tempDir()
    expect(new PeerStore(missing).listPeers()).toEqual([])
    expect(readdirSync(missing)).toEqual([])

    const garbage = tempDir()
    const path = join(garbage, PEER_STORE_FILE_NAME)
    writeFileSync(path, '{')
    expect(new PeerStore(garbage).listPeers()).toEqual([])
    expect(readdirSync(garbage).some((name) => name.startsWith(`${PEER_STORE_FILE_NAME}.corrupt-`))).toBe(true)

    const future = tempDir()
    const futurePath = join(future, PEER_STORE_FILE_NAME)
    writeJsonAtomic(futurePath, { version: 2, peers: [{ peerId: 'x' }] })
    const before = readFileSync(futurePath, 'utf8')
    expect(() => new PeerStore(future)).toThrow(expect.objectContaining({ code: 'store-version' }))
    expect(readFileSync(futurePath, 'utf8')).toBe(before)
    expect(readdirSync(future).some((name) => name.includes('corrupt'))).toBe(false)
  })

  it('orders peers by createdAt and shares a directory with the identity and ledger', () => {
    const dir = tempDir()
    const box = xorBox()
    const identity = PeerSyncIdentity.open(dir, box, { createdAt: T })
    const early = publicKey()
    const late = publicKey()
    const store = new PeerStore(dir)
    store.addPeer({ publicKey: late, now: T + 50 })
    store.addPeer({ publicKey: early, now: T + 20 })
    expect(store.listPeers().map((peer: PeerRecord) => peer.peerId)).toEqual([
      peerIdFromPublicKey(early),
      peerIdFromPublicKey(late)
    ])
    const { token } = createInvite({ publicKey: identity.publicKey(), label: 'me', now: T + 60 })
    expect(() => store.pairFromInvite(token, { now: T + 60 })).not.toThrow()
    const names = readdirSync(dir).filter((name) => !name.includes('.tmp') && !name.includes('corrupt'))
    expect(names.sort()).toEqual([IDENTITY_FILE_NAME, PEER_STORE_FILE_NAME].sort())
    for (const name of names) {
      if (process.platform !== 'win32') expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
    }
    expect(readFileSync(join(dir, IDENTITY_FILE_NAME), 'utf8')).not.toContain(
      bytesToBase64Url(identity.toStaticKey().privateKey as Uint8Array)
    )
    identity.destroy()
    expect(readdirSync(dir).includes(INVITE_LEDGER_FILE_NAME)).toBe(false)
  })

  it('rejects low-order keys and a bad public key', () => {
    const store = new PeerStore(tempDir())
    expect(() => store.addPeer({ publicKey: new Uint8Array(32), now: T })).toThrow(expect.objectContaining({ code: 'public-key' }))
    expect(() => store.addPeer({ publicKey: new Uint8Array(31), now: T })).toThrow(expect.objectContaining({ code: 'public-key' }))
    expect(() => store.getPeerByPublicKey(new Uint8Array(32))).toThrow(expect.objectContaining({ code: 'public-key' }))
    expect(store.listPeers()).toEqual([])
  })
})
