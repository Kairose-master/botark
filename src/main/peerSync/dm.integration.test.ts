import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerSyncService } from './service'
import type { IdentityVault } from './identity'

const dirs: string[] = []
const running: PeerSyncService[] = []

class MemoryVault implements IdentityVault {
  constructor(readonly map = new Map<string, string>()) {}

  async encryptionAvailable(): Promise<boolean> {
    return true
  }

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null
  }

  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value)
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address !== 'string' ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function make(port: number): PeerSyncService {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-dm-'))
  dirs.push(dir)
  const service = new PeerSyncService({
    dataDir: dir,
    vault: new MemoryVault(),
    hosts: ['127.0.0.1'],
    port,
    handshakeTimeoutMs: 4_000,
    acceptTimeoutMs: 20_000,
    rekeyEvery: 2
  })
  running.push(service)
  return service
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > 8_000) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('two-instance human DM', () => {
  it('resumes a paired peer and delivers an offline DM once', async () => {
    const ada = make(await freePort())
    const bea = make(await freePort())
    await ada.setEnabled(true, 'Ada')
    await bea.setEnabled(true, 'Bea')
    const uri = (await ada.createInvite()).inviteUri ?? ''
    await bea.acceptInvite(uri)
    const adaPeer = ada.getState().pendingSas!.peerId
    const beaPeer = bea.getState().pendingSas!.peerId
    await ada.confirmSas(adaPeer)
    await bea.confirmSas(beaPeer)
    await waitFor(
      () => ada.getState().peers.some((peer) => peer.peerId === adaPeer && peer.status === 'paired' && peer.online)
        && bea.getState().peers.some((peer) => peer.peerId === beaPeer && peer.status === 'paired' && peer.online),
      'pairing'
    )

    const live = await ada.sendDm(adaPeer, 'while connected')
    await waitFor(polled(async () => (await bea.listDm(beaPeer)).length >= 1), 'first delivery')
    const first = await bea.listDm(beaPeer)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({
      id: live.id,
      direction: 'in',
      origin: 'remote_peer',
      tainted: true,
      text: 'while connected'
    })
    await waitFor(polled(async () => {
      const rows = await ada.listDm(adaPeer)
      return rows[0]?.status === 'delivered' || rows[0]?.status === 'read'
    }), 'ack')

    await bea.stop()
    await waitFor(() => !ada.hasLiveSession(adaPeer), 'ada sees bea leave')
    const queued = await ada.sendDm(adaPeer, 'while offline')
    expect(queued.status === 'queued' || queued.status === 'sent').toBe(true)

    await bea.setEnabled(true, 'Bea')
    await ada.reconnect(adaPeer)
    await bea.reconnect(beaPeer)
    await waitFor(polled(async () => (await bea.listDm(beaPeer)).length >= 2), 'offline delivery')
    const delivered = await bea.listDm(beaPeer)
    expect(delivered.map((row) => row.text)).toEqual(['while connected', 'while offline'])
    expect(delivered.filter((row) => row.id === queued.id)).toHaveLength(1)
    expect(delivered.every((row) => row.tainted && row.origin === 'remote_peer')).toBe(true)

    await ada.reconnect(adaPeer)
    await bea.reconnect(beaPeer)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const again = await bea.listDm(beaPeer)
    expect(again).toHaveLength(2)
    expect(new Set(again.map((row) => row.id)).size).toBe(2)
  })
})

function polled(check: () => Promise<boolean>): () => boolean {
  let matched = false
  let pending = false
  return () => {
    if (!pending && !matched) {
      pending = true
      void check().then((ok) => {
        matched = matched || ok
        pending = false
      }).catch(() => {
        pending = false
      })
    }
    return matched
  }
}
