import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeBase64Url, encodeBase64Url } from '../crypto/primitives'
import { PEER_SYNC_VAULT_KEY, type IdentityVault } from './identity'
import { PeerSyncService } from './service'

const dirs: string[] = []
const running: PeerSyncService[] = []

class MemoryVault implements IdentityVault {
  constructor(public available = true, readonly map = new Map<string, string>()) {}

  async encryptionAvailable(): Promise<boolean> {
    return this.available
  }

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null
  }

  async set(key: string, value: string): Promise<void> {
    if (!this.available) throw new Error('safeStorage unavailable')
    this.map.set(key, value)
  }
}

function make(vault: MemoryVault, name: string): { service: PeerSyncService; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `peersync-${name}-`))
  dirs.push(dir)
  const service = new PeerSyncService({
    dataDir: dir,
    vault,
    hosts: ['127.0.0.1'],
    port: 0,
    handshakeTimeoutMs: 4_000,
    acceptTimeoutMs: 20_000
  })
  running.push(service)
  return { service, dir }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > 4_000) throw new Error('timed out waiting for pairing')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('two-profile pairing', () => {
  it('pairs over an invite URI only after both desktops confirm the SAS', async () => {
    const vaultA = new MemoryVault()
    const vaultB = new MemoryVault()
    const a = make(vaultA, 'a')
    const b = make(vaultB, 'b')
    await a.service.setEnabled(true, 'Ada')
    await b.service.setEnabled(true, 'Bea')
    expect(a.service.getState().experimental).toBe(true)
    expect(vaultA.map.has(PEER_SYNC_VAULT_KEY)).toBe(true)

    const invited = await a.service.createInvite()
    const uri = invited.inviteUri ?? ''
    expect(uri.startsWith('botark://peer-invite?')).toBe(true)
    await b.service.acceptInvite(uri)

    const sasA = a.service.getState().pendingSas
    const sasB = b.service.getState().pendingSas
    expect(sasA?.sas).toMatch(/^\d{6}$/)
    expect(sasA?.sas).toBe(sasB?.sas)
    expect(sasA?.safetyNumber).toBe(sasB?.safetyNumber)
    expect(a.service.getState().peers[0]?.status).toBe('awaiting_sas')

    await a.service.confirmSas(sasA!.peerId)
    expect(a.service.getState().peers[0]?.status).toBe('awaiting_sas')
    await b.service.confirmSas(sasB!.peerId)
    await waitFor(() => a.service.getState().peers[0]?.status === 'paired' && b.service.getState().peers[0]?.status === 'paired')

    const peersFile = readFileSync(join(a.dir, 'peers.json'), 'utf8')
    const invitesFile = readFileSync(join(a.dir, 'invites.json'), 'utf8')
    const token = new URL(uri).searchParams.get('t') ?? ''
    expect(peersFile).not.toContain(token)
    expect(invitesFile).not.toContain(token)
    expect(peersFile).not.toContain('idSeed')
    expect(peersFile).not.toContain(vaultA.map.get(PEER_SYNC_VAULT_KEY) ?? 'missing-seed')
  })

  it('fails a tampered static key and a different key produces a different SAS', async () => {
    const a = make(new MemoryVault(), 'a')
    const b = make(new MemoryVault(), 'b')
    await a.service.setEnabled(true, 'Ada')
    await b.service.setEnabled(true, 'Bea')
    const uri = (await a.service.createInvite()).inviteUri ?? ''
    const tampered = new URL(uri)
    const staticPub = decodeBase64Url(tampered.searchParams.get('s') ?? '')
    staticPub[0] ^= 0x01
    tampered.searchParams.set('s', encodeBase64Url(staticPub))
    await expect(b.service.acceptInvite(tampered.toString())).rejects.toThrow()
    expect(b.service.getState().peers.some((peer) => peer.status === 'paired')).toBe(false)
    expect(a.service.getState().peers.some((peer) => peer.status === 'paired')).toBe(false)

    const honest = await b.service.acceptInvite(uri)
    const firstSas = honest.pendingSas?.sas
    await a.service.rejectSas(a.service.getState().pendingSas!.peerId)
    await waitFor(() => a.service.getState().pendingSas === null && b.service.getState().pendingSas === null)

    const c = make(new MemoryVault(), 'c')
    await c.service.setEnabled(true, 'Cara')
    const other = (await c.service.createInvite()).inviteUri ?? ''
    await b.service.acceptInvite(other)
    expect(b.service.getState().pendingSas?.sas).not.toBe(firstSas)
  })

  it('revokes the live session and blocks that peer from handshaking again', async () => {
    const vaultA = new MemoryVault()
    const vaultB = new MemoryVault()
    const a = make(vaultA, 'a')
    const b = make(vaultB, 'b')
    await a.service.setEnabled(true, 'Ada')
    await b.service.setEnabled(true, 'Bea')
    const uri = (await a.service.createInvite()).inviteUri ?? ''
    await b.service.acceptInvite(uri)
    const aView = a.service.getState().pendingSas!
    const bView = b.service.getState().pendingSas!
    await a.service.confirmSas(aView.peerId)
    await b.service.confirmSas(bView.peerId)
    await waitFor(() => a.service.getState().peers[0]?.status === 'paired')

    await a.service.revoke(aView.peerId)
    await waitFor(() => b.service.getState().peers[0]?.status === 'revoked_by_peer')
    expect(a.service.getState().peers[0]?.status).toBe('revoked')
    expect(a.service.hasLiveSession(aView.peerId)).toBe(false)
    expect(b.service.hasLiveSession(bView.peerId)).toBe(false)
    expect(JSON.parse(readFileSync(join(a.dir, 'peers.json'), 'utf8')).deny).toContain(aView.peerId)

    const fresh = make(new MemoryVault(true, new Map(vaultB.map)), 'b2')
    await fresh.service.setEnabled(true, 'Bea')
    const next = (await a.service.createInvite()).inviteUri ?? ''
    await expect(fresh.service.acceptInvite(next)).rejects.toThrow()
    expect(fresh.service.getState().peers.some((peer) => peer.status === 'paired')).toBe(false)
    expect(a.service.getState().peers.some((peer) => peer.status === 'paired')).toBe(false)
  })
})
