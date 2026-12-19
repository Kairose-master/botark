import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBase64Url } from '../../crypto/primitives'
import { newEnvelopeId } from '../envelope'
import type { IdentityVault } from '../identity'
import { PeerSyncService } from '../service'
import type { PeerEnvelope } from '@shared/peerSync'

const dirs: string[] = []
const running: PeerSyncService[] = []

class MemoryVault implements IdentityVault {
  constructor(readonly map = new Map<string, string>()) {}
  async encryptionAvailable(): Promise<boolean> { return true }
  async get(key: string): Promise<string | null> { return this.map.get(key) ?? null }
  async set(key: string, value: string): Promise<void> { this.map.set(key, value) }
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
  const dir = mkdtempSync(join(tmpdir(), 'peersync-room-e2e-'))
  dirs.push(dir)
  const service = new PeerSyncService({
    dataDir: dir,
    vault: new MemoryVault(),
    hosts: ['127.0.0.1'],
    port,
    handshakeTimeoutMs: 4_000,
    acceptTimeoutMs: 20_000
  })
  running.push(service)
  return service
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string): Promise<void> {
  const started = Date.now()
  while (true) {
    if (await check()) return
    if (Date.now() - started > 12_000) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

async function pair(inviter: PeerSyncService, guest: PeerSyncService): Promise<{ onInviter: string; onGuest: string }> {
  const uri = (await inviter.createInvite()).inviteUri ?? ''
  await guest.acceptInvite(uri)
  const onInviter = inviter.getState().pendingSas!.peerId
  const onGuest = guest.getState().pendingSas!.peerId
  await inviter.confirmSas(onInviter)
  await guest.confirmSas(onGuest)
  await waitFor(
    () => inviter.getState().peers.some((peer) => peer.peerId === onInviter && peer.online)
      && guest.getState().peers.some((peer) => peer.peerId === onGuest && peer.online),
    'pairing'
  )
  return { onInviter, onGuest }
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('three-profile peer room', () => {
  it('forwards between unpaired members, hides history, and rejects forgeries', async () => {
    const ada = make(await freePort())
    const bea = make(await freePort())
    const cam = make(await freePort())
    await ada.setEnabled(true, 'Ada')
    await bea.setEnabled(true, 'Bea')
    await cam.setEnabled(true, 'Cam')
    const beaLink = await pair(ada, bea)
    const camLink = await pair(ada, cam)

    const created = await ada.createRoom('Pod', [beaLink.onInviter])
    await waitFor(async () => (await bea.listRooms()).some((room) => room.roomId === created.roomId), 'bea joined')
    await bea.sendRoom(created.roomId, 'early')
    await waitFor(async () => ((await ada.getRoom(created.roomId))?.messages.length ?? 0) >= 1, 'early on ada')

    await ada.inviteToRoom(created.roomId, camLink.onInviter)
    await waitFor(async () => (await cam.getRoom(created.roomId))?.epoch === 2, 'cam joined')
    expect((await cam.getRoom(created.roomId))?.messages.map((message) => message.text)).toEqual([])
    const camView = await cam.getRoom(created.roomId)
    expect(camView?.members.find((member) => member.peerId === beaLink.onInviter)?.trust).toBe('via_admin')
    expect(camView?.members.find((member) => member.self)?.trust).toBe('direct')

    await bea.sendRoom(created.roomId, 'together')
    await waitFor(
      async () => ((await cam.getRoom(created.roomId))?.messages.some((message) => message.text === 'together')) ?? false,
      'admin forward'
    )
    expect((await cam.getRoom(created.roomId))?.messages.some((message) => message.text === 'early')).toBe(false)

    await ada.kickFromRoom(created.roomId, camLink.onInviter)
    await waitFor(async () => (await bea.getRoom(created.roomId))?.epoch === 3, 'kick roster')
    await waitFor(async () => (await cam.getRoom(created.roomId))?.left === true, 'cam sees kick')
    await bea.sendRoom(created.roomId, 'after')
    await waitFor(
      async () => ((await ada.getRoom(created.roomId))?.messages.some((message) => message.text === 'after')) ?? false,
      'after kick'
    )
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect((await cam.getRoom(created.roomId))?.messages.some((message) => message.text === 'after')).toBe(false)

    const epoch = (await ada.getRoom(created.roomId))!.epoch
    const before = (await ada.getRoom(created.roomId))!.messages.length
    ada.drainRoomFaults()
    const forgedMsg: PeerEnvelope = {
      v: 1,
      id: newEnvelopeId(),
      type: 'room.msg',
      from: beaLink.onInviter,
      sender: beaLink.onInviter,
      room: created.roomId,
      epoch,
      lamport: 9,
      ts: Date.now(),
      body: { text: 'forged-author', directTo: [] },
      sig: encodeBase64Url(new Uint8Array(64).fill(7))
    }
    const forgedRoster: PeerEnvelope = {
      v: 1,
      id: newEnvelopeId(),
      type: 'room.roster',
      from: camLink.onInviter,
      sender: camLink.onInviter,
      room: created.roomId,
      epoch: epoch + 1,
      lamport: 10,
      ts: Date.now(),
      body: {
        directTo: [],
        roster: {
          room: created.roomId,
          epoch: epoch + 1,
          prevHash: null,
          name: 'Stolen',
          admin: camLink.onInviter,
          members: [],
          bots: [],
          sig: 'forged'
        }
      },
      sig: encodeBase64Url(new Uint8Array(64).fill(8))
    }
    expect(await bea.sendRaw(beaLink.onGuest, forgedMsg)).toBe(true)
    expect(await cam.sendRaw(camLink.onGuest, forgedRoster)).toBe(true)
    let rejected = false
    await waitFor(() => {
      const faults = ada.drainRoomFaults()
      if (faults.includes('sig')) rejected = true
      return rejected
    }, 'forgery')
    const afterForge = await ada.getRoom(created.roomId)
    expect(afterForge?.epoch).toBe(epoch)
    expect(afterForge?.name).toBe('Pod')
    expect(afterForge?.messages).toHaveLength(before)
    expect(afterForge?.messages.some((message) => message.text === 'forged-author')).toBe(false)
  }, 30_000)
})
