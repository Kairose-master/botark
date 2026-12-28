import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { PeerSyncStateView } from '@shared/peerSync'
import { decodeInvite } from './invite'
import { inviteIdFromNonce } from './keys'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { PeerFiles } from './files'
import { PeerSyncService } from './service'
import { buildPairingMsg1, buildReconnectMsg1, reconnectPrologue } from './handshake'
import { encodeHandshakeBody, encodeUtf8, LOCAL_HELLO } from './envelope'
import { signHandshakeHash } from './handshake'
import { NoiseIKInitiator } from '../crypto/noise/index'
import { OUTBOX_BUFFER_CAP, PEER_SYNC_MAX_PAYLOAD } from './limits'
import { initiatedBySmaller, keepExistingSocket } from './tiebreak'
import { HandshakeAdmission, InviteStrikes } from './strike'

const dirs: string[] = []
const running: PeerSyncService[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function memoryBox(): IdentitySecretBox {
  return {
    encrypt(plaintext) {
      return new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext]))
    },
    decrypt(ciphertext) {
      return new Uint8Array(ciphertext.subarray(1))
    }
  }
}

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-dm-'))
  dirs.push(dir)
  return dir
}

async function boot(name: string, port = 0, bufferedAmount?: () => number): Promise<{
  service: PeerSyncService
  identity: PeerSyncIdentity
  dir: string
  states: PeerSyncStateView[]
}> {
  const dir = directory()
  const identity = PeerSyncIdentity.open(dir, memoryBox())
  const states: PeerSyncStateView[] = []
  const service = new PeerSyncService({
    onState: (state) => states.push(state),
    directory: dir,
    identity,
    bindHosts: ['127.0.0.1'],
    advertiseHosts: [name],
    port,
    allowLoopback: true,
    resolveHost: async (host) => (host === 'a.local' || host === 'b.local' ? ['127.0.0.1'] : ['8.8.8.8']),
    bufferedAmount
  })
  running.push(service)
  await service.start()
  return { service, identity, dir, states }
}

async function connect(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/peer-sync/v1`, {
    maxPayload: PEER_SYNC_MAX_PAYLOAD * 4,
    perMessageDeflate: false
  })
  await once(ws, 'open')
  return ws
}

describe('direct human DM', () => {
  it('keeps the token off the HTTP upgrade and blocks DMs until both owners accept', async () => {
    const alice = await boot('a.local')
    const bob = await boot('b.local')
    const invited = alice.service.rotateInvite()
    const token = invited.inviteToken!
    const nonce = decodeInvite(token).nonce
    const secret = Buffer.from(nonce).toString('base64url')
    await bob.service.pair(token)
    const upgrade = alice.service.upgradeLog.map((entry) => entry.raw).join('\n')
    expect(upgrade.includes(secret)).toBe(false)
    expect(upgrade.includes('?')).toBe(false)
    expect(upgrade.includes('/api/mobile/')).toBe(false)
    expect(alice.service.maxPayload).toBe(65536)
    const alicePeer = bob.service.getState().peers[0]!
    const bobPeer = alice.service.getState().peers[0]!
    expect(alicePeer.sas).toMatch(/^\d{6}$/)
    expect(alicePeer.sas).toBe(bobPeer.sas)
    expect(alicePeer.status).toBe('pending')
    expect(() => bob.service.send(alicePeer.peerId, 'too soon')).toThrow(/both owners Accept/)
    bob.service.accept(alicePeer.peerId)
    expect(() => bob.service.send(alicePeer.peerId, 'still soon')).toThrow(/both owners Accept/)
    alice.service.accept(bobPeer.peerId)
    await onceAccepted(bob.service, alicePeer.peerId)
    await onceAccepted(alice.service, bobPeer.peerId)
    const sent = bob.service.send(alicePeer.peerId, 'hello from bob')
    await waitFor(() => alice.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === sent.id) === true)
    expect(alice.service.getState().transcripts[bobPeer.peerId]?.[0]?.body).toBe('hello from bob')
  })

  it('does not count unauthenticated garbage, and five bad decrypted tokens drop the invite', async () => {
    const alice = await boot('a.local')
    const token = alice.service.rotateInvite().inviteToken!
    const port = alice.service.getState().port!
    const garbage = await connect(port)
    garbage.send(Buffer.from(encodeUtf8({ v: 1, type: 'pair' })), { binary: true })
    garbage.send(Buffer.alloc(160, 3), { binary: true })
    await once(garbage, 'close')
    const bob = await boot('b.local')
    await bob.service.pair(token)
    expect(bob.service.getState().peers).toHaveLength(1)
    await bob.service.stop()

    const again = alice.service.rotateInvite().inviteToken!
    const second = decodeInvite(again)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const stranger = PeerSyncIdentity.generate()
      const built = buildPairingMsg1({
        identity: stranger,
        responderStatic: second.staticPublicKey,
        psk: second.nonce,
        inviteId: inviteIdFromNonce(second.nonce),
        token: new Uint8Array(32).fill(9),
        localEndpoints: []
      })
      const ws = await connect(port)
      ws.send(Buffer.from(encodeUtf8({ v: 1, type: 'pair' })), { binary: true })
      ws.send(Buffer.from(built.message), { binary: true })
      await once(ws, 'close')
      built.session.destroy()
      stranger.destroy()
    }
    const late = await boot('b.local')
    await expect(late.service.pair(again)).rejects.toThrow()
    expect(alice.service.getState().inviteToken).toBeNull()
  })

  it('rejects an oversized frame before it becomes a message and dedupes persisted ids', async () => {
    const alice = await boot('a.local', 0)
    expect(alice.service.maxPayload).toBe(PEER_SYNC_MAX_PAYLOAD)
    const port = alice.service.getState().port!
    const ws = await connect(port)
    let delivered = false
    ws.on('message', () => {
      delivered = true
    })
    ws.send(Buffer.alloc(PEER_SYNC_MAX_PAYLOAD + 100), { binary: true })
    const [code] = await once(ws, 'close')
    expect(code).toBe(1009)
    expect(delivered).toBe(false)
    expect(alice.service.getState().peers).toHaveLength(0)

    const left = await boot('a.local')
    const right = await boot('b.local')
    await right.service.pair(left.service.rotateInvite().inviteToken!)
    const rightView = left.service.getState().peers[0]!
    const leftView = right.service.getState().peers[0]!
    left.service.accept(rightView.peerId)
    right.service.accept(leftView.peerId)
    await onceAccepted(right.service, leftView.peerId)
    const sent = left.service.send(rightView.peerId, 'once')
    await waitFor(() => right.service.getState().transcripts[leftView.peerId]?.length === 1)
    const leftPort = left.service.getState().port!
    const rightPort = right.service.getState().port!
    await left.service.stop()
    await right.service.stop()
    const replay = {
      version: 1,
      items: [{ id: sent.id, peerId: rightView.peerId, body: 'once', createdAt: 2 }]
    }
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(left.dir, 'outbox.json'), JSON.stringify(replay), { mode: 0o600 })
    const left2 = new PeerSyncService({
      directory: left.dir,
      identity: left.identity,
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['a.local'],
      port: leftPort,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1']
    })
    const right2 = new PeerSyncService({
      directory: right.dir,
      identity: right.identity,
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['b.local'],
      port: rightPort,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1']
    })
    running.push(left2, right2)
    const leftDials = left.identity.peerId < right.identity.peerId
    if (leftDials) {
      await startRetry(right2)
      await startRetry(left2)
    } else {
      await startRetry(left2)
      await startRetry(right2)
    }
    await waitFor(() => left2.getState().peers.some((peer) => peer.connected) || right2.getState().peers.some((peer) => peer.connected))
    left2.flush()
    right2.flush()
    await waitFor(() => right2.getState().transcripts[leftView.peerId]?.length === 1)
    expect(right2.getState().transcripts[leftView.peerId]).toHaveLength(1)
    expect(readdirSync(left.dir).some((name) => name.includes('mobile-sync') || name.includes('collaboration'))).toBe(false)
  })

  it('keeps a revocation tombstone and the local transcript', async () => {
    const alice = await boot('a.local')
    const bob = await boot('b.local')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobPeer = alice.service.getState().peers[0]!
    const alicePeer = bob.service.getState().peers[0]!
    alice.service.accept(bobPeer.peerId)
    bob.service.accept(alicePeer.peerId)
    await onceAccepted(bob.service, alicePeer.peerId)
    bob.service.send(alicePeer.peerId, 'keep me')
    await waitFor(() => (alice.service.getState().transcripts[bobPeer.peerId]?.length ?? 0) === 1)
    alice.service.revoke(bobPeer.peerId)
    expect(alice.service.getState().peers[0]?.status).toBe('revoked')
    expect(alice.service.getState().transcripts[bobPeer.peerId]?.[0]?.body).toBe('keep me')
    const transcript = join(alice.dir, 'transcripts', `${bobPeer.peerId}.json`)
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(transcript, 'utf8')).messages.length === 1
      } catch {
        return false
      }
    })
    const alicePort = alice.service.getState().port!
    await alice.service.stop()
    const alice2 = new PeerSyncService({
      directory: alice.dir,
      identity: alice.identity,
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['a.local'],
      port: alicePort,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1']
    })
    running.push(alice2)
    await startRetry(alice2)
    const built = buildReconnectMsg1({
      identity: bob.identity,
      remoteStatic: alice.identity.publicKey(),
      remotePeerId: alice.identity.peerId,
      localEndpoints: ['b.local:9']
    })
    const ws = await connect(alicePort)
    ws.send(Buffer.from(encodeUtf8({ v: 1, type: 'reconnect' })), { binary: true })
    ws.send(Buffer.from(built.message), { binary: true })
    await once(ws, 'close')
    built.session.destroy()
    expect(JSON.parse(readFileSync(transcript, 'utf8')).messages).toHaveLength(1)
    expect(alice2.getState().peers[0]?.status).toBe('revoked')
  })

  it('destroys a reconnect whose static key does not match the pin', async () => {
    const alice = await boot('a.local')
    const bob = await boot('b.local')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const stranger = PeerSyncIdentity.generate()
    const session = new NoiseIKInitiator({
      staticKey: stranger.toStaticKey(),
      remoteStatic: alice.identity.publicKey(),
      expectedRemoteStatic: alice.identity.publicKey(),
      prologue: reconnectPrologue(bob.identity.peerId, alice.identity.peerId)
    })
    const message = session.writeMessage1((hash) => encodeHandshakeBody({
      hello: LOCAL_HELLO,
      signPub: stranger.signingPublicKey(),
      signature: signHandshakeHash(stranger.signingKeyObject(), hash),
      endpoints: ['b.local:9']
    }))
    const ws = await connect(alice.service.getState().port!)
    ws.send(Buffer.from(encodeUtf8({ v: 1, type: 'reconnect' })), { binary: true })
    ws.send(Buffer.from(message), { binary: true })
    await once(ws, 'close')
    expect(session.handshakeHash()).toBeInstanceOf(Uint8Array)
    session.destroy()
    stranger.destroy()
    expect(alice.service.getState().peers[0]?.status).toBe('pending')
  })

  it('restores a slot durably without removing another peer or a room frame', () => {
    const dir = directory()
    const files = new PeerFiles(dir)
    const peerId = 'a'.repeat(43)
    const other = 'b'.repeat(43)
    const row = { peerId, body: 'queued', createdAt: 1, id: 'dm' }
    files.enqueue({ ...row, channel: 'room-roster', id: 'control' })
    files.enqueue({ ...row, channel: 'room', id: 'room' })
    files.enqueue({ ...row, peerId: other, id: 'other' })
    for (let i = 0; i < 30; i++) files.enqueue({ ...row, id: String(i) })
    expect(files.dmOutbox(peerId).remaining).toBe(1)
    files.enqueue(row)
    expect(files.dmOutbox(peerId).remaining).toBe(0)
    expect(() => files.enqueue({ ...row, id: 'overflow' })).toThrow(/outbox is full/)
    for (const id of ['control', 'room', 'other']) expect(files.cancelDm(peerId, id, false)).toBe(false)
    expect(files.cancelDm(peerId, row.id, false)).toBe(true)
    expect(files.acknowledge(peerId, row.id)).toBeNull()
    const reopened = new PeerFiles(dir)
    expect(reopened.dmOutbox(peerId).remaining).toBe(1)
    expect(reopened.hasQueued(peerId, row.id)).toBe(false)
    expect(reopened.hasQueued(other, 'other')).toBe(true)
    expect(reopened.hasQueued(peerId, 'control')).toBe(true)
    expect(reopened.hasQueued(peerId, 'room')).toBe(true)
    reopened.enqueue({ ...row, id: 'replacement' })
    expect(reopened.dmOutbox(peerId).remaining).toBe(0)
  })

  it('rejects stale cancellations across socket writes, restarts and ACKs', () => {
    const dir = directory()
    const files = new PeerFiles(dir)
    const peerId = 'a'.repeat(43)
    const row = { peerId, body: 'hello', createdAt: 1, id: 'dm' }
    files.enqueue(row)
    const selected = files.nextOutbox(peerId)!
    expect(files.cancelDm(peerId, row.id, false)).toBe(true)
    expect(files.beginDm(selected)).toBe(false)
    files.enqueue({ ...row, id: 'sent' })
    expect(files.beginDm(files.nextOutbox(peerId)!)).toBe(true)
    expect(files.cancelDm(peerId, 'sent', true)).toBe(false)
    const reopened = new PeerFiles(dir)
    expect(reopened.cancelDm(peerId, 'sent', false)).toBe(false)
    expect(reopened.cancelDm(peerId, 'sent', true)).toBe(true)
    expect(new PeerFiles(dir).nextOutbox(peerId)).toBeNull()
    reopened.enqueue(row)
    reopened.acknowledge(peerId, row.id)
    expect(reopened.cancelDm(peerId, row.id, false)).toBe(false)
  })

  it('never sends a cancelled DM after restart and reconnect', async () => {
    let blocked = false
    const alice = await boot('a.local', 0, () => blocked ? OUTBOX_BUFFER_CAP + 1 : 0)
    const bob = await boot('b.local')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const a = alice.identity.peerId
    const b = bob.identity.peerId
    alice.service.accept(b)
    bob.service.accept(a)
    await onceAccepted(alice.service, b)
    await onceAccepted(bob.service, a)
    blocked = true
    const first = alice.service.send(b, 'cancel me')
    const second = alice.service.send(b, 'keep me')
    expect(alice.service.cancelDm(b, first.id, false)).toBe(true)
    expect(alice.service.getState().peers[0]!.dmOutbox?.remaining).toBe(31)
    const port = alice.service.getState().port!
    await alice.service.stop()
    const restarted = new PeerSyncService({
      directory: alice.dir, identity: alice.identity, bindHosts: ['127.0.0.1'],
      advertiseHosts: ['a.local'], port, allowLoopback: true, resolveHost: async () => ['127.0.0.1']
    })
    running.push(restarted)
    expect(restarted.getState().transcripts[b]?.map(m => m.id)).toEqual([second.id])
    expect(restarted.getState().peers[0]?.dmOutbox?.remaining).toBe(31)
    await startRetry(restarted)
    // Only the smaller peer id dials, so restart that side if it is Bob.
    if (b < a) {
      await bob.service.stop()
      await startRetry(bob.service)
    }
    await waitFor(() => restarted.getState().peers[0]?.dmOutbox?.remaining === 32)
    expect(bob.service.getState().transcripts[a]?.map(m => m.id)).toEqual([second.id])
  })

  it('frees a full queue once the peer acks, and says so without another action', async () => {
    let blocked = false
    const alice = await boot('a.local', 0, () => blocked ? OUTBOX_BUFFER_CAP + 1 : 0)
    const bob = await boot('b.local')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const a = alice.identity.peerId
    const b = bob.identity.peerId
    alice.service.accept(b)
    bob.service.accept(a)
    await onceAccepted(alice.service, b)
    await onceAccepted(bob.service, a)
    blocked = true
    for (let i = 0; i < 32; i++) alice.service.send(b, `queued ${i}`)
    expect(alice.service.getState().peers[0]?.dmOutbox?.remaining).toBe(0)
    expect(() => alice.service.send(b, 'overflow')).toThrow(/outbox is full/)
    expect(alice.service.getState().transcripts[b]).toHaveLength(32)
    alice.states.length = 0
    blocked = false
    await waitFor(() => alice.states.at(-1)?.peers[0]?.dmOutbox?.remaining === 32)
    expect(alice.states.at(-1)?.peers[0]?.dmOutbox?.pending).toEqual([])
    expect(bob.service.getState().transcripts[a]?.map((message) => message.body)).toEqual(Array.from({ length: 32 }, (_, i) => `queued ${i}`))
  })

  it('pauses the outbox while bufferedAmount is over the cap', async () => {
    let blocked = false
    const alice = await boot('a.local', 0, () => (blocked ? OUTBOX_BUFFER_CAP + 1 : 0))
    const bob = await boot('b.local')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobPeer = alice.service.getState().peers[0]!
    const alicePeer = bob.service.getState().peers[0]!
    alice.service.accept(bobPeer.peerId)
    bob.service.accept(alicePeer.peerId)
    await onceAccepted(alice.service, bobPeer.peerId)
    await onceAccepted(bob.service, alicePeer.peerId)
    blocked = true
    const sent = alice.service.send(bobPeer.peerId, 'held')
    await delay(80)
    expect(bob.service.getState().transcripts[alicePeer.peerId]?.some((message) => message.id === sent.id)).toBeFalsy()
    expect(JSON.parse(readFileSync(join(alice.dir, 'outbox.json'), 'utf8')).items).toHaveLength(1)
    blocked = false
    alice.service.flush(bobPeer.peerId)
    await waitFor(() => bob.service.getState().transcripts[alicePeer.peerId]?.some((message) => message.id === sent.id) === true)
  })
})

describe('handshake policy helpers', () => {
  it('counts only decrypted token failures and caps concurrent handshakes', () => {
    const strikes = new InviteStrikes()
    strikes.noteUnauthenticated()
    strikes.noteUnauthenticated()
    expect(strikes.failures).toBe(0)
    expect(strikes.noteBadToken()).toBe(false)
    expect(strikes.noteBadToken()).toBe(false)
    expect(strikes.noteBadToken()).toBe(false)
    expect(strikes.noteBadToken()).toBe(false)
    expect(strikes.noteBadToken()).toBe(true)
    const now = { t: 1_000 }
    const gate = new HandshakeAdmission(() => now.t, 2, 1_000, 1)
    const first = gate.tryAdmit('10.0.0.2')
    expect(first).toEqual(expect.any(Function))
    expect(gate.tryAdmit('10.0.0.2')).toBeNull()
    first!()
    expect(gate.tryAdmit('10.0.0.2')).toEqual(expect.any(Function))
    expect(gate.tryAdmit('10.0.0.3')).toBeNull()
    expect(keepExistingSocket(false, true)).toBe(false)
    expect(keepExistingSocket(true, false)).toBe(true)
    expect(initiatedBySmaller('a', 'b', true)).toBe(true)
    expect(initiatedBySmaller('b', 'a', true)).toBe(false)
  })
})

async function onceAccepted(service: PeerSyncService, peerId: string): Promise<void> {
  await waitFor(() => {
    const peer = service.getState().peers.find((item) => item.peerId === peerId)
    return peer?.status === 'paired' && peer.remoteAccepted === true
  })
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 4000) throw new Error('timed out waiting for peer sync')
    await delay(20)
  }
}

async function startRetry(service: PeerSyncService): Promise<void> {
  let last: unknown
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await service.start()
      return
    } catch (error) {
      last = error
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      await delay(30 * (attempt + 1))
    }
  }
  throw last
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
