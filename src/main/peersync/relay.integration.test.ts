import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inviteIdFromNonce } from './keys'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import {
  beginPairingResponder,
  buildPairingMsg1,
  finishPairingInitiator,
  finishPairingResponder,
  openFrame,
  sealFrame
} from './handshake'
import { OpaqueRelay } from './relay/server'
import { PeerSyncService } from './service'

const dirs: string[] = []
const running: PeerSyncService[] = []
const relays: OpaqueRelay[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  await Promise.all(relays.splice(0).map((relay) => relay.stop().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function memoryBox(): IdentitySecretBox {
  return {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
}

interface Booted {
  service: PeerSyncService
  identity: PeerSyncIdentity
  dir: string
}

async function boot(options: {
  name: string
  relayUrl?: string
  dir?: string
  identity?: PeerSyncIdentity
  port?: number
  advertise?: boolean
  flushDelayMs?: number
  allowTestFrames?: boolean
  onRelaySend?: () => void
}): Promise<Booted> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'peersync-relay-e2e-'))
  if (!options.dir) dirs.push(dir)
  const identity = options.identity ?? PeerSyncIdentity.open(dir, memoryBox())
  const service = new PeerSyncService({
    directory: dir,
    identity,
    bindHosts: ['127.0.0.1'],
    advertiseHosts: options.advertise === false ? [] : [options.name],
    port: options.port ?? 0,
    allowLoopback: true,
    resolveHost: async (host) => (host === 'a.local' || host === 'b.local' ? ['127.0.0.1'] : ['8.8.8.8']),
    relayEnabled: Boolean(options.relayUrl),
    relayUrl: options.relayUrl,
    connectTimeoutMs: 400,
    flushDelayMs: options.flushDelayMs,
    allowTestFrames: options.allowTestFrames,
    onRelaySend: options.onRelaySend
  })
  running.push(service)
  await service.start()
  return { service, identity, dir }
}

async function identitiesWhereAliceIsSmaller(): Promise<{ aliceDir: string; bobDir: string; alice: PeerSyncIdentity; bob: PeerSyncIdentity }> {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const aliceDir = mkdtempSync(join(tmpdir(), 'peersync-relay-e2e-'))
    const bobDir = mkdtempSync(join(tmpdir(), 'peersync-relay-e2e-'))
    dirs.push(aliceDir, bobDir)
    const alice = PeerSyncIdentity.open(aliceDir, memoryBox())
    const bob = PeerSyncIdentity.open(bobDir, memoryBox())
    if (alice.peerId < bob.peerId) return { aliceDir, bobDir, alice, bob }
    alice.destroy()
    bob.destroy()
  }
  throw new Error('could not mint alice.peerId < bob.peerId')
}

async function flushOfflineOutbox(flushDelayMs?: number): Promise<void> {
  const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
  relays.push(relay)
  await relay.start()
  const ids = await identitiesWhereAliceIsSmaller()
  let sends = 0
  const alice = await boot({
    name: 'a.local',
    relayUrl: relay.url!,
    advertise: false,
    dir: ids.aliceDir,
    identity: ids.alice,
    flushDelayMs
  })
  const bob = await boot({
    name: 'b.local',
    relayUrl: relay.url!,
    advertise: false,
    dir: ids.bobDir,
    identity: ids.bob,
    flushDelayMs,
    onRelaySend: () => {
      sends += 1
    }
  })
  await waitFor(() => alice.service.getState().relay.status === 'registered' && bob.service.getState().relay.status === 'registered')
  await bob.service.pair(alice.service.rotateInvite().inviteToken!)
  const alicePeer = bob.service.getState().peers[0]!
  const bobPeer = alice.service.getState().peers[0]!
  bob.service.accept(alicePeer.peerId)
  alice.service.accept(bobPeer.peerId)
  await waitFor(() => alice.service.getState().peers[0]?.remoteAccepted === true && bob.service.getState().peers[0]?.remoteAccepted === true)
  await alice.service.stop()
  const queued: string[] = []
  for (let i = 0; i < 32; i += 1) queued.push(bob.service.send(alicePeer.peerId, `offline-${i}`).id)
  sends = 0
  const restarted = await boot({
    name: 'a.local',
    relayUrl: relay.url!,
    advertise: false,
    dir: ids.aliceDir,
    identity: ids.alice,
    flushDelayMs
  })
  await waitFor(() => restarted.service.getState().relay.status === 'registered')
  await waitFor(() => queued.every((id) => restarted.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === id) === true), 15000)
  expect(restarted.service.getState().transcripts[bobPeer.peerId]?.filter((message) => message.direction === 'in')).toHaveLength(32)
  expect(relay.mailboxCount()).toBe(2)
  expect(bob.service.getState().relay.status).toBe('registered')
  expect(sends).toBeLessThan(96)
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('PeerSync over the optional micro-relay', () => {
  it('pairs, DMs, and runs a group room through the relay', { timeout: 15000 }, async () => {
    const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
    relays.push(relay)
    await relay.start()
    const alice = await boot({ name: 'a.local', relayUrl: relay.url!, advertise: false })
    const bob = await boot({ name: 'b.local', relayUrl: relay.url!, advertise: false })
    await waitFor(() => alice.service.getState().relay.status === 'registered' && bob.service.getState().relay.status === 'registered')
    const token = alice.service.rotateInvite().inviteToken!
    await bob.service.pair(token)
    const alicePeer = bob.service.getState().peers[0]!
    const bobPeer = alice.service.getState().peers[0]!
    bob.service.accept(alicePeer.peerId)
    alice.service.accept(bobPeer.peerId)
    await waitFor(() => bob.service.getState().peers[0]?.remoteAccepted === true && alice.service.getState().peers[0]?.remoteAccepted === true)
    const sent = bob.service.send(alicePeer.peerId, 'hello through relay')
    await waitFor(() => alice.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === sent.id) === true)
    expect(alice.service.getState().transcripts[bobPeer.peerId]?.[0]?.body).toBe('hello through relay')
    const roomId = alice.service.createRoom('Relay room').roomId
    alice.service.addRoomMember(roomId, bobPeer.peerId)
    await waitFor(() => bob.service.getState().rooms.some((room) => room.roomId === roomId))
    const roomMsg = bob.service.sendRoom(roomId, 'room over relay')
    await waitFor(() => alice.service.getState().roomTranscripts[roomId]?.some((message) => message.id === roomMsg.id) === true)
    expect(relay.retained).toEqual([])
  })

  it('falls back to the relay when the direct endpoint is unreachable', { timeout: 15000 }, async () => {
    const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
    relays.push(relay)
    await relay.start()
    const alice = await boot({ name: 'a.local', relayUrl: relay.url! })
    const bob = await boot({ name: 'b.local', relayUrl: relay.url! })
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobPeer = alice.service.getState().peers[0]!
    const alicePeer = bob.service.getState().peers[0]!
    alice.service.accept(bobPeer.peerId)
    bob.service.accept(alicePeer.peerId)
    await waitFor(() => alice.service.getState().peers[0]?.remoteAccepted === true)
    await alice.service.stop()
    const restarted = await boot({
      name: 'a.local',
      relayUrl: relay.url!,
      dir: alice.dir,
      identity: alice.identity,
      port: 0
    })
    await waitFor(() => restarted.service.getState().relay.status === 'registered')
    await waitFor(() => bob.service.getState().peers[0]?.connected === true && restarted.service.getState().peers[0]?.connected === true, 8000)
    const sent = bob.service.send(alicePeer.peerId, 'after fallback')
    await waitFor(() => restarted.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === sent.id) === true, 8000)
    expect(restarted.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.body === 'after fallback')).toBe(true)
  })

  it('clears relay state on stop and registers again after start', { timeout: 15000 }, async () => {
    const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
    relays.push(relay)
    await relay.start()
    const alice = await boot({ name: 'a.local', relayUrl: relay.url! })
    await waitFor(() => alice.service.getState().relay.status === 'registered')
    await alice.service.stop()
    expect(alice.service.getState().relay.status).toBe('off')
    expect(alice.service.getState().running).toBe(false)
    await alice.service.start()
    await waitFor(() => alice.service.getState().relay.status === 'registered')
    expect(alice.service.getState().relay.error).toBeNull()
  })

  it('upgrades a relay fallback back to a direct socket when the peer is reachable again', { timeout: 20000 }, async () => {
    const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
    relays.push(relay)
    await relay.start()
    let relaySends = 0
    const alice = await boot({ name: 'a.local', relayUrl: relay.url! })
    const bob = await boot({
      name: 'b.local',
      relayUrl: relay.url!,
      onRelaySend: () => {
        relaySends += 1
      }
    })
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobPeer = alice.service.getState().peers[0]!
    const alicePeer = bob.service.getState().peers[0]!
    alice.service.accept(bobPeer.peerId)
    bob.service.accept(alicePeer.peerId)
    await waitFor(() => alice.service.getState().peers[0]?.remoteAccepted === true && bob.service.getState().peers[0]?.connected === true)
    await alice.service.stop()
    const restarted = await boot({
      name: 'a.local',
      relayUrl: relay.url!,
      dir: alice.dir,
      identity: alice.identity,
      port: 0
    })
    await waitFor(() => restarted.service.getState().relay.status === 'registered')
    await waitFor(() => bob.service.getState().peers[0]?.connected === true && restarted.service.getState().peers[0]?.connected === true, 8000)
    await waitFor(() => {
      const endpoint = bob.service.getState().peers[0]?.endpoints[0] ?? ''
      return endpoint.endsWith(`:${restarted.service.getState().port}`)
    }, 8000)
    let direct = false
    const deadline = Date.now() + 8000
    while (!direct && Date.now() < deadline) {
      relaySends = 0
      const sent = bob.service.send(alicePeer.peerId, `back on lan ${Date.now()}`)
      await waitFor(() => restarted.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === sent.id) === true, 2000)
      if (relaySends === 0) direct = true
      else await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(direct).toBe(true)
  })

  it('stays compatible with a peer that has no relay URL', async () => {
    const alice = await boot({ name: 'a.local' })
    const bob = await boot({ name: 'b.local' })
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    expect(alice.service.getState().relay.enabled).toBe(false)
    expect(bob.service.getState().peers).toHaveLength(1)
  })

  it('re-handshakes both sides after a one-bit relay tamper', { timeout: 20000 }, async () => {
    const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
    relays.push(relay)
    await relay.start()
    const alice = await boot({ name: 'a.local', relayUrl: relay.url!, advertise: false })
    const bob = await boot({ name: 'b.local', relayUrl: relay.url!, advertise: false })
    await waitFor(() => alice.service.getState().relay.status === 'registered' && bob.service.getState().relay.status === 'registered')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const alicePeer = bob.service.getState().peers[0]!
    const bobPeer = alice.service.getState().peers[0]!
    bob.service.accept(alicePeer.peerId)
    alice.service.accept(bobPeer.peerId)
    await waitFor(() => alice.service.getState().peers[0]?.remoteAccepted === true && bob.service.getState().peers[0]?.remoteAccepted === true)
    let flipped = false
    relay.tamperPayload = (payload, from) => {
      if (flipped || from !== bob.identity.peerId) return payload
      flipped = true
      const copy = new Uint8Array(payload)
      copy[0] = copy[0]! ^ 0xff
      return copy
    }
    bob.service.send(alicePeer.peerId, 'tampered in flight')
    await waitFor(() => flipped)
    await waitFor(() => alice.service.getState().peers[0]?.connected === true && bob.service.getState().peers[0]?.connected === true, 12000)
    await waitFor(() => alice.service.getState().peers[0]?.remoteAccepted === true && bob.service.getState().peers[0]?.remoteAccepted === true, 8000)
    relay.tamperPayload = null
    const sent = bob.service.send(alicePeer.peerId, 'after rehandshake')
    await waitFor(() => alice.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === sent.id) === true, 8000)
    expect(alice.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.body === 'after rehandshake')).toBe(true)
  })

  it('recovers both sides after an injected relay close', { timeout: 15000 }, async () => {
    const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0 })
    relays.push(relay)
    await relay.start()
    const alice = await boot({ name: 'a.local', relayUrl: relay.url!, advertise: false, allowTestFrames: true })
    const bob = await boot({ name: 'b.local', relayUrl: relay.url!, advertise: false, allowTestFrames: true })
    await waitFor(() => alice.service.getState().relay.status === 'registered' && bob.service.getState().relay.status === 'registered')
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    const alicePeer = bob.service.getState().peers[0]!
    const bobPeer = alice.service.getState().peers[0]!
    bob.service.accept(alicePeer.peerId)
    alice.service.accept(bobPeer.peerId)
    await waitFor(() => alice.service.getState().peers[0]?.remoteAccepted === true && bob.service.getState().peers[0]?.remoteAccepted === true)
    alice.service.injectRelayPeerClose(bob.identity.peerId)
    await waitFor(() => alice.service.getState().peers[0]?.connected === true && bob.service.getState().peers[0]?.connected === true, 1500)
    expect(alice.service.getState().peers[0]?.connected).toBe(true)
    expect(bob.service.getState().peers[0]?.connected).toBe(true)
    expect(alice.service.getState().relay.status).toBe('registered')
    expect(bob.service.getState().relay.status).toBe('registered')
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(alice.service.getState().peers[0]?.connected).toBe(true)
    expect(bob.service.getState().peers[0]?.connected).toBe(true)
    const sent = bob.service.send(alicePeer.peerId, 'after injected close')
    await waitFor(() => alice.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.id === sent.id) === true, 8000)
    expect(alice.service.getState().transcripts[bobPeer.peerId]?.some((message) => message.body === 'after injected close')).toBe(true)
  })

  it('flushes a 32-DM offline outbox over the relay without disconnects', { timeout: 20000 }, async () => {
    await flushOfflineOutbox()
  })

  it('flushes a 32-DM offline outbox over the relay with immediate acks', { timeout: 20000 }, async () => {
    await flushOfflineOutbox(0)
  })

  it('rejects a tampered Noise frame after the relay would have forwarded it', () => {
    const initiator = PeerSyncIdentity.generate()
    const responder = PeerSyncIdentity.generate()
    const nonce = new Uint8Array(32).fill(3)
    const inviteId = inviteIdFromNonce(nonce)
    const built = buildPairingMsg1({
      identity: initiator,
      responderStatic: responder.publicKey(),
      psk: nonce,
      inviteId,
      token: nonce,
      localEndpoints: []
    })
    const opened = beginPairingResponder(built.message, {
      identity: responder,
      psk: nonce,
      inviteId
    })
    const finished = finishPairingResponder(opened, { identity: responder, localEndpoints: [] })
    const initiatorOpen = finishPairingInitiator(built.session, finished.reply, {
      responderStatic: responder.publicKey(),
      responderSignPub: responder.signingPublicKey()
    })
    const sealed = sealFrame(initiatorOpen.send, new TextEncoder().encode('{"v":1,"type":"ack","id":"abcdefgh"}'))
    const tampered = new Uint8Array(sealed)
    tampered[0] = tampered[0]! ^ 0xff
    expect(() => openFrame(finished.session.recv, tampered)).toThrow()
    expect(() => openFrame(finished.session.recv, sealed)).toThrow(/poisoned/)
    initiator.destroy()
    responder.destroy()
  })
})
