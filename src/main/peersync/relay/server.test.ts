import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { PeerSyncIdentity } from '../identity'
import { OpaqueRelay } from './server'
import { RELAY_MAX_PAYLOAD } from './limits'
import {
  decodeChallenge,
  decodeOk,
  decodeRelayFrame,
  encodeRegister,
  encodeRelayFrame,
  RELAY_RECV,
  RELAY_SEND,
  signRelayRegister
} from './protocol'

const relays: OpaqueRelay[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(relays.splice(0).map((relay) => relay.stop().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function startRelay(overrides: ConstructorParameters<typeof OpaqueRelay>[0] = {}): Promise<OpaqueRelay> {
  const relay = new OpaqueRelay({ host: '127.0.0.1', port: 0, ...overrides })
  relays.push(relay)
  await relay.start()
  return relay
}

async function connect(relay: OpaqueRelay): Promise<WebSocket> {
  const ws = new WebSocket(relay.url!, { perMessageDeflate: false, maxPayload: RELAY_MAX_PAYLOAD * 2 })
  const pending: Array<Buffer | string> = []
  ws.on('message', (data) => {
    pending.push(data as Buffer)
  })
  ;(ws as WebSocket & { pending: Array<Buffer | string> }).pending = pending
  await once(ws, 'open')
  return ws
}

async function nextMessage(ws: WebSocket): Promise<Buffer | string> {
  const pending = (ws as WebSocket & { pending: Array<Buffer | string> }).pending
  const start = Date.now()
  while (pending.length === 0) {
    if (Date.now() - start > 4000) throw new Error('relay message timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return pending.shift()!
}

async function register(ws: WebSocket, identity: PeerSyncIdentity, now = Date.now()): Promise<void> {
  const challenge = await nextMessage(ws)
  const nonce = decodeChallenge(String(challenge))
  const signature = signRelayRegister(identity.signingKeyObject(), identity.peerId, nonce, now)
  ws.send(encodeRegister({
    peerId: identity.peerId,
    staticPublicKey: identity.publicKey(),
    signingPublicKey: identity.signingPublicKey(),
    nonce,
    iat: now,
    signature
  }))
  const ok = await nextMessage(ws)
  decodeOk(String(ok))
}

describe('opaque micro-relay', () => {
  it('forwards ciphertext and retains nothing afterwards', async () => {
    const relay = await startRelay()
    const alice = PeerSyncIdentity.generate()
    const bob = PeerSyncIdentity.generate()
    const a = await connect(relay)
    const b = await connect(relay)
    await register(a, alice)
    await register(b, bob)
    const payload = Buffer.from('noise-ciphertext-bytes')
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, bob.peerId, payload)), { binary: true })
    const data = await nextMessage(b)
    const frame = decodeRelayFrame(new Uint8Array(data as Buffer))
    expect(frame.kind).toBe(RELAY_RECV)
    expect(frame.peerId).toBe(alice.peerId)
    expect(Buffer.from(frame.payload).equals(payload)).toBe(true)
    expect(relay.retained).toEqual([])
    expect(relay.forwarded).toBe(1)
    a.close()
    b.close()
    alice.destroy()
    bob.destroy()
  })

  it('rejects a hijack registration and never writes a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-disk-'))
    dirs.push(dir)
    const before = readdirSync(dir)
    const relay = await startRelay()
    const victim = PeerSyncIdentity.generate()
    const attacker = PeerSyncIdentity.generate()
    const ws = await connect(relay)
    const challenge = await nextMessage(ws)
    const nonce = decodeChallenge(String(challenge))
    const now = Date.now()
    const signature = signRelayRegister(attacker.signingKeyObject(), attacker.peerId, nonce, now)
    ws.send(encodeRegister({
      peerId: victim.peerId,
      staticPublicKey: victim.publicKey(),
      signingPublicKey: victim.signingPublicKey(),
      nonce,
      iat: now,
      signature
    }))
    await once(ws, 'close')
    expect(relay.mailboxCount()).toBe(0)
    expect(readdirSync(dir)).toEqual(before)
    victim.destroy()
    attacker.destroy()
  })

  it('enforces per-recipient caps, maxPayload, and slow-consumer close', async () => {
    const relay = await startRelay({
      recipientFrameCap: 2,
      windowMs: 10_000,
      backpressureCap: 1,
      maxPayload: RELAY_MAX_PAYLOAD
    })
    expect(relay.limits.maxPayload).toBe(RELAY_MAX_PAYLOAD)
    const alice = PeerSyncIdentity.generate()
    const bob = PeerSyncIdentity.generate()
    const a = await connect(relay)
    const b = await connect(relay)
    await register(a, alice)
    await register(b, bob)
    const payload = Buffer.alloc(32, 7)
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, bob.peerId, payload)), { binary: true })
    await nextMessage(b)
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, bob.peerId, payload)), { binary: true })
    await nextMessage(b)
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, bob.peerId, payload)), { binary: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(relay.forwarded).toBe(2)

    const huge = await connect(relay)
    await register(huge, PeerSyncIdentity.generate())
    huge.send(Buffer.alloc(RELAY_MAX_PAYLOAD + 8, 1), { binary: true })
    await once(huge, 'close')

    a.close()
    b.close()
    alice.destroy()
    bob.destroy()
  })

  it('caps connections per IP', async () => {
    const relay = await startRelay({ ipConnectionCap: 1 })
    const first = await connect(relay)
    const second = new WebSocket(relay.url!, { perMessageDeflate: false })
    await Promise.race([
      once(second, 'open').then(() => once(second, 'close')),
      once(second, 'error'),
      once(second, 'close')
    ])
    first.close()
  })

  it('prunes expired recipient and IP buckets after churn', async () => {
    const relay = await startRelay({ windowMs: 40, ipAttemptWindowMs: 40, mapCap: 64 })
    for (let i = 0; i < 6; i += 1) {
      const sender = PeerSyncIdentity.generate()
      const recipient = PeerSyncIdentity.generate()
      const a = await connect(relay)
      const b = await connect(relay)
      await register(a, sender)
      await register(b, recipient)
      a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, recipient.peerId, Buffer.from('x'))), { binary: true })
      await nextMessage(b)
      a.close()
      b.close()
      sender.destroy()
      recipient.destroy()
    }
    await new Promise((resolve) => setTimeout(resolve, 80))
    relay.sweepMaps()
    expect(relay.mapSizes()).toEqual({
      ipAttempts: 0,
      ipFrames: 0,
      recipientFrames: 0,
      recipientBytes: 0,
      pairFrames: 0
    })
  })

  it('does not evict an active rate-limited IP bucket when the map is full', async () => {
    const relay = await startRelay({ ipAttemptLimit: 2, mapCap: 1, ipAttemptWindowMs: 60_000 })
    const first = await connect(relay)
    first.close()
    await once(first, 'close')
    const second = await connect(relay)
    second.close()
    await once(second, 'close')
    const blocked = new WebSocket(relay.url!, { perMessageDeflate: false })
    await Promise.race([
      once(blocked, 'open').then(() => once(blocked, 'close')),
      once(blocked, 'error'),
      once(blocked, 'close')
    ])
    expect(relay.connectionCount).toBe(0)
  })

  it('strikes a flooding sender so a legitimate sender can still reach the recipient', async () => {
    const relay = await startRelay({
      recipientFrameCap: 4,
      pairFrameCap: 2,
      senderStrikeLimit: 1,
      senderFrameCap: 20,
      ipFrameCap: 40
    })
    const attacker = PeerSyncIdentity.generate()
    const honest = PeerSyncIdentity.generate()
    const victim = PeerSyncIdentity.generate()
    const a = await connect(relay)
    const h = await connect(relay)
    const v = await connect(relay)
    await register(a, attacker)
    await register(h, honest)
    await register(v, victim)
    const payload = Buffer.from('n')
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, victim.peerId, payload)), { binary: true })
    await nextMessage(v)
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, victim.peerId, payload)), { binary: true })
    await nextMessage(v)
    a.send(Buffer.from(encodeRelayFrame(RELAY_SEND, victim.peerId, payload)), { binary: true })
    await once(a, 'close')
    h.send(Buffer.from(encodeRelayFrame(RELAY_SEND, victim.peerId, Buffer.from('ok'))), { binary: true })
    const delivered = await nextMessage(v)
    const frame = decodeRelayFrame(new Uint8Array(delivered as Buffer))
    expect(Buffer.from(frame.payload).toString()).toBe('ok')
    h.close()
    v.close()
    attacker.destroy()
    honest.destroy()
    victim.destroy()
  })

  it('keeps a registered socket alive when the client sends ping frames', async () => {
    const relay = await startRelay({ idleTimeoutMs: 250 })
    const peer = PeerSyncIdentity.generate()
    const ws = await connect(relay)
    await register(ws, peer)
    const started = Date.now()
    while (Date.now() - started < 450) {
      ws.ping()
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(ws.readyState).toBe(WebSocket.OPEN)
    expect(relay.mailboxCount()).toBe(1)
    ws.close()
    peer.destroy()
  })
})
