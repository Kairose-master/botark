import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PeerEnvelope } from '@shared/peerSync'
import { loadOrCreateIdentity, type IdentityVault, type LocalIdentity } from '../identity'
import { ingestPeerEnvelope } from '../taint'
import { RoomManager, type PairedPeer, type RoomManagerDeps } from './roomManager'

class MemoryVault implements IdentityVault {
  constructor(readonly map = new Map<string, string>()) {}
  async encryptionAvailable(): Promise<boolean> { return true }
  async get(key: string): Promise<string | null> { return this.map.get(key) ?? null }
  async set(key: string, value: string): Promise<void> { this.map.set(key, value) }
}

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function person(name: string): Promise<{ identity: LocalIdentity; vault: MemoryVault }> {
  const vault = new MemoryVault()
  const identity = await loadOrCreateIdentity(vault, name)
  if (!identity) throw new Error('identity')
  return { identity, vault }
}

function paired(identity: LocalIdentity): PairedPeer {
  return {
    peerId: identity.peerId,
    idPub: identity.document.idPub,
    staticPub: identity.document.staticPub,
    displayName: identity.document.displayName,
    createdAt: identity.document.createdAt,
    updatedAt: identity.document.createdAt
  }
}

function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      void check().then((ok) => {
        if (ok) resolve()
        else if (Date.now() - started > 4_000) reject(new Error(`timed out waiting for ${label}`))
        else setTimeout(tick, 15)
      }).catch(reject)
    }
    tick()
  })
}

describe('room manager', () => {
  it('fans out, blocks pre-join history, and keeps lamport order', async () => {
    const ada = await person('Ada')
    const bea = await person('Bea')
    const cam = await person('Cam')
    const online = new Set([ada.identity.peerId, bea.identity.peerId, cam.identity.peerId])
    const nodes = new Map<string, RoomManager>()
    const faults: string[] = []
    const link = (self: LocalIdentity, vault: MemoryVault, known: LocalIdentity[]): RoomManager => {
      const directory = mkdtempSync(join(tmpdir(), 'peersync-room-'))
      dirs.push(directory)
      const deps: RoomManagerDeps = {
        directory,
        vault,
        now: () => Date.now(),
        self: () => self,
        readReceipts: () => false,
        peer: (peerId) => {
          const found = known.find((item) => item.peerId === peerId)
          return found ? paired(found) : null
        },
        isOnline: (peerId) => online.has(peerId),
        featuresOf: (peerId) => online.has(peerId) ? ['dm.v1', 'room.v1'] : [],
        send: async (peerId, envelope) => {
          const target = nodes.get(peerId)
          if (!target || !online.has(peerId)) return false
          const ingested = ingestPeerEnvelope(new TextEncoder().encode(JSON.stringify(envelope)), {
            features: ['dm.v1', 'room.v1']
          })
          if (!ingested.ok) return false
          queueMicrotask(() => {
            void target.handle(self.peerId, ingested.envelope)
          })
          return true
        },
        onRoom: () => undefined,
        onFault: (_roomId, reason) => { faults.push(reason) }
      }
      return new RoomManager(deps)
    }
    const adaMgr = link(ada.identity, ada.vault, [bea.identity, cam.identity])
    const beaMgr = link(bea.identity, bea.vault, [ada.identity])
    const camMgr = link(cam.identity, cam.vault, [ada.identity])
    nodes.set(ada.identity.peerId, adaMgr)
    nodes.set(bea.identity.peerId, beaMgr)
    nodes.set(cam.identity.peerId, camMgr)

    const created = await adaMgr.create('Pod', [bea.identity.peerId])
    await waitFor(async () => (await beaMgr.list()).some((room) => room.roomId === created.roomId), 'bea roster')
    await beaMgr.sendText(created.roomId, 'early')
    await waitFor(async () => ((await adaMgr.get(created.roomId))?.messages.length ?? 0) >= 1, 'early')
    await adaMgr.invite(created.roomId, cam.identity.peerId)
    await waitFor(async () => (await camMgr.get(created.roomId))?.epoch === 2, 'cam join')
    const joined = await camMgr.get(created.roomId)
    expect(joined?.messages.map((message) => message.text)).toEqual([])
    expect(joined?.members.find((member) => member.peerId === bea.identity.peerId)?.trust).toBe('via_admin')
    expect(joined?.members.find((member) => member.peerId === ada.identity.peerId)?.trust).toBe('direct')

    const early = (await adaMgr.get(created.roomId))!.messages[0]!
    const replay: PeerEnvelope = {
      v: 1,
      id: early.id,
      type: 'room.msg',
      from: bea.identity.peerId,
      sender: bea.identity.peerId,
      room: created.roomId,
      epoch: 1,
      lamport: early.lamport,
      ts: early.ts,
      body: { text: early.text, directTo: [ada.identity.peerId] },
      sig: 'not-the-signed-body'
    }
    const stale = ingestPeerEnvelope(new TextEncoder().encode(JSON.stringify({
      ...replay,
      id: 'D'.repeat(26),
      body: { text: 'early', directTo: [] },
      sig: replay.sig
    })), { features: ['room.v1'] })
    if (stale.ok) await camMgr.handle(ada.identity.peerId, stale.envelope)
    expect((await camMgr.get(created.roomId))?.messages).toEqual([])
    expect(faults).toContain('history')

    await beaMgr.sendText(created.roomId, 'second')
    await beaMgr.sendText(created.roomId, 'third')
    await waitFor(async () => ((await camMgr.get(created.roomId))?.messages.length ?? 0) >= 2, 'fan-out')
    const texts = (await camMgr.get(created.roomId))!.messages.map((message) => message.text)
    expect(texts).toEqual(['second', 'third'])
    const lams = (await camMgr.get(created.roomId))!.messages.map((message) => message.lamport)
    expect([...lams].sort((a, b) => a - b)).toEqual(lams)

    const roomDir = join(dirs[0]!, 'rooms', created.roomId)
    const stored = readFileSync(join(roomDir, 'messages.jsonl'), 'utf8')
    expect(stored).not.toContain('second')
    if (process.platform !== 'win32') expect(statSync(join(roomDir, 'messages.jsonl')).mode & 0o777).toBe(0o600)
  })

  it('transfers admin to the next roster member when the admin leaves', async () => {
    const ada = await person('Ada')
    const bea = await person('Bea')
    const cam = await person('Cam')
    const online = new Set([ada.identity.peerId, bea.identity.peerId, cam.identity.peerId])
    const nodes = new Map<string, RoomManager>()
    const wire = (self: LocalIdentity, vault: MemoryVault, known: LocalIdentity[]) => {
      const directory = mkdtempSync(join(tmpdir(), 'peersync-room-'))
      dirs.push(directory)
      const manager = new RoomManager({
        directory,
        vault,
        now: () => Date.now(),
        self: () => self,
        readReceipts: () => false,
        peer: (peerId) => {
          const found = known.find((item) => item.peerId === peerId)
          return found ? paired(found) : null
        },
        isOnline: (peerId) => online.has(peerId),
        featuresOf: () => ['dm.v1', 'room.v1'],
        send: async (peerId, envelope) => {
          const target = nodes.get(peerId)
          if (!target) return false
          const ingested = ingestPeerEnvelope(new TextEncoder().encode(JSON.stringify(envelope)), {
            features: ['room.v1', 'dm.v1']
          })
          if (!ingested.ok) return false
          queueMicrotask(() => { void target.handle(self.peerId, ingested.envelope) })
          return true
        },
        onRoom: () => undefined
      })
      nodes.set(self.peerId, manager)
      return manager
    }
    const adaMgr = wire(ada.identity, ada.vault, [bea.identity, cam.identity])
    const beaMgr = wire(bea.identity, bea.vault, [ada.identity])
    wire(cam.identity, cam.vault, [ada.identity])
    const created = await adaMgr.create('Pod', [bea.identity.peerId, cam.identity.peerId])
    await waitFor(async () => (await beaMgr.get(created.roomId))?.epoch === 1, 'roster')
    await adaMgr.leave(created.roomId)
    await waitFor(async () => (await beaMgr.get(created.roomId))?.adminPeerId === bea.identity.peerId, 'transfer')
    const next = await beaMgr.get(created.roomId)
    expect(next?.selfAdmin).toBe(true)
    expect(next?.members.some((member) => member.peerId === ada.identity.peerId)).toBe(false)
    expect((await adaMgr.get(created.roomId))?.left).toBe(true)
  })
})
