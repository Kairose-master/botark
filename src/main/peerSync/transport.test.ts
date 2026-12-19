import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import WebSocket from 'ws'
import { decodeBase64Url, encodeBase64Url } from '../crypto/primitives'
import { HandshakeState, peerSyncPrologue, x25519FromPrivate } from '../crypto/noise'
import { PeerSyncService } from './service'
import { deriveSas } from './sas'
import { MAX_FRAME_BYTES, assertBindableHost, rankPeerHosts } from './transport'
import type { IdentityVault } from './identity'

const dirs: string[] = []
const running: PeerSyncService[] = []

function vault(): IdentityVault {
  const map = new Map<string, string>()
  return {
    async encryptionAvailable() {
      return true
    },
    async get(key) {
      return map.get(key) ?? null
    },
    async set(key, value) {
      map.set(key, value)
    }
  }
}

function service(now: () => number = () => Date.now(), acceptTimeoutMs = 20_000, autoReconnect = true): PeerSyncService {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-transport-'))
  dirs.push(dir)
  const created = new PeerSyncService({
    dataDir: dir,
    vault: vault(),
    hosts: ['127.0.0.1'],
    port: 0,
    now,
    handshakeTimeoutMs: 8_000,
    acceptTimeoutMs,
    autoReconnect
  })
  running.push(created)
  return created
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((item) => item.stop()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('pairing transport', () => {
  it('ranks LAN ahead of Tailscale and never returns a wildcard or loopback', () => {
    const entry = (address: string): NetworkInterfaceInfo => ({
      address,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: null
    })
    const ranked = rankPeerHosts({
      lo: [entry('127.0.0.1')],
      eth0: [entry('0.0.0.0'), entry('169.254.1.1'), entry('10.1.1.5')],
      tailscale0: [entry('100.64.0.2')],
      en0: [entry('192.168.1.9')]
    })
    expect(ranked).toEqual(['192.168.1.9', '10.1.1.5', '100.64.0.2'])
    expect(() => assertBindableHost('0.0.0.0')).toThrow(/wildcard/)
  })

  it('rejects a wildcard bind and counts five bad tokens against the invite', async () => {
    const host = service()
    await expect(host.setEnabled(true, 'Ada')).resolves.toMatchObject({ enabled: true, experimental: true })
    const state = await host.createInvite()
    const uri = state.inviteUri ?? ''
    const guest = service()
    await guest.setEnabled(true, 'Bea')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const url = new URL(uri)
      url.searchParams.set('t', encodeBase64Url(new Uint8Array(16).fill(attempt + 1)))
      await expect(guest.acceptInvite(url.toString())).rejects.toThrow()
    }
    const invites = readFileSync(join(dirs[0]!, 'invites.json'), 'utf8')
    expect(JSON.parse(invites).invites).toEqual([])
    expect(invites).not.toContain(new URL(uri).searchParams.get('t'))
  })

  it('times out SAS confirmation and a modified static key fails before pairing', async () => {
    let now = 1_700_000_000_000
    const host = service(() => now, 1_000)
    const guest = service(() => now, 1_000)
    await host.setEnabled(true, 'Ada')
    await guest.setEnabled(true, 'Bea')
    const uri = (await host.createInvite()).inviteUri ?? ''
    await guest.acceptInvite(uri)
    const peerId = host.getState().peers[0]?.peerId
    expect(peerId).toBeTruthy()
    expect(host.getState().pendingSas?.sas).toBe(guest.getState().pendingSas?.sas)
    now += 2_000
    await expect(host.confirmSas(peerId!)).rejects.toMatchObject({ code: 'timeout' })

    const again = await host.createInvite()
    const tampered = new URL(again.inviteUri ?? '')
    const staticPub = decodeBase64Url(tampered.searchParams.get('s') ?? '')
    staticPub[0] ^= 1
    tampered.searchParams.set('s', encodeBase64Url(staticPub))
    await expect(guest.acceptInvite(tampered.toString())).rejects.toThrow()
    expect(guest.getState().peers.some((peer) => peer.status === 'paired')).toBe(false)
  })

  it('changes the SAS when the responder static key changes', () => {
    const prologue = peerSyncPrologue()
    const initStatic = x25519FromPrivate(new Uint8Array(32).fill(3))
    const ephemeral = x25519FromPrivate(new Uint8Array(32).fill(8))
    const hashes = [4, 5].map((fill) => {
      const responder = x25519FromPrivate(new Uint8Array(32).fill(fill))
      const left = new HandshakeState({
        pattern: 'IK',
        role: 'initiator',
        prologue,
        staticKey: initStatic,
        remoteStatic: responder.pub,
        ephemeralKeys: [ephemeral]
      })
      const right = new HandshakeState({
        pattern: 'IK',
        role: 'responder',
        prologue,
        staticKey: responder,
        ephemeralKeys: [x25519FromPrivate(new Uint8Array(32).fill(9))]
      })
      right.readMessage(left.writeMessage(new Uint8Array([1])))
      left.readMessage(right.writeMessage(new Uint8Array([2])))
      return deriveSas(left.handshakeHash())
    })
    expect(hashes[0]).toMatch(/^\d{6}$/)
    expect(hashes[0]).not.toBe(hashes[1])
  })

  it('rejects a 5th unauthenticated connection and a frame over 64 KiB', async () => {
    const host = service()
    await host.setEnabled(true, 'Ada')
    const port = host.listeningPort
    const open = (maxPayload = 1024 * 1024) => new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/peer/v1`, { maxPayload })
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error('open timed out'))
      }, 2_000)
      ws.once('open', () => {
        clearTimeout(timer)
        resolve(ws)
      })
      ws.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    const held: WebSocket[] = []
    try {
      for (let i = 0; i < 4; i += 1) held.push(await open())
      await expect(open()).rejects.toThrow()
      const big = held[0]!
      const closed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('oversized frame stayed open')), 2_000)
        big.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      big.send(Buffer.alloc(MAX_FRAME_BYTES + 1))
      await closed
    } finally {
      for (const ws of held) {
        try { ws.close() } catch { /* ignore */ }
      }
    }
  })

  it('keeps the connection initiated by the lexicographically smaller peer id', async () => {
    const ada = service(() => Date.now(), 20_000, false)
    const bea = service(() => Date.now(), 20_000, false)
    await ada.setEnabled(true, 'Ada')
    await bea.setEnabled(true, 'Bea')
    const uri = (await ada.createInvite()).inviteUri ?? ''
    await bea.acceptInvite(uri)
    const adaPeer = ada.getState().pendingSas!.peerId
    const beaPeer = bea.getState().pendingSas!.peerId
    await ada.confirmSas(adaPeer)
    await bea.confirmSas(beaPeer)
    await waitUntil(() => ada.getState().peers.some((peer) => peer.status === 'paired' && peer.online)
      && bea.getState().peers.some((peer) => peer.status === 'paired' && peer.online))
    await waitUntil(() => ada.dialTargets(adaPeer).length > 0 && bea.dialTargets(beaPeer).length > 0)
    ada.sever(adaPeer)
    bea.sever(beaPeer)
    await waitUntil(() => !ada.hasLiveSession(adaPeer) && !bea.hasLiveSession(beaPeer))
    await Promise.all([ada.reconnect(adaPeer), bea.reconnect(beaPeer)])
    const adaId = ada.getState().peerId!
    const beaId = bea.getState().peerId!
    const smaller = adaId < beaId ? adaId : beaId
    await waitUntil(() => ada.connectionInitiator(adaPeer) === smaller && bea.connectionInitiator(beaPeer) === smaller)
    expect(ada.hasLiveSession(adaPeer)).toBe(true)
    expect(bea.hasLiveSession(beaPeer)).toBe(true)
  }, 15_000)
})

async function waitUntil(predicate: () => boolean): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > 6_000) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
