import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PeerFrame } from './envelope'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { PeerSyncService } from './service'
import { signRoomMessage } from './room'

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

function boot(name: string, port = 0): { service: PeerSyncService; identity: PeerSyncIdentity; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-room-net-'))
  dirs.push(dir)
  const identity = PeerSyncIdentity.open(dir, memoryBox())
  const service = new PeerSyncService({
    directory: dir,
    identity,
    bindHosts: ['127.0.0.1'],
    advertiseHosts: [name],
    port,
    allowLoopback: true,
    allowTestFrames: true,
    resolveHost: async (host) => (host === 'a.local' || host === 'b.local' || host === 'c.local' ? ['127.0.0.1'] : ['8.8.8.8'])
  })
  running.push(service)
  return { service, identity, dir }
}

describe('room fan-out over Noise sessions', () => {
  it('forwards a signed room message through the admin and dedups it after reconnect', async () => {
    const alice = boot('a.local')
    const bob = boot('b.local')
    const carol = boot('c.local')
    await alice.service.start()
    await bob.service.start()
    await carol.service.start()
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    await carol.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobId = alice.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('b.local')))!.peerId
    const carolId = alice.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('c.local')))!.peerId
    const aliceForBob = bob.service.getState().peers[0]!.peerId
    const aliceForCarol = carol.service.getState().peers[0]!.peerId
    alice.service.accept(bobId)
    alice.service.accept(carolId)
    bob.service.accept(aliceForBob)
    carol.service.accept(aliceForCarol)
    await waitFor(() => alice.service.getState().peers.every((peer) => peer.status === 'paired' && peer.remoteAccepted && peer.connected))
    expect(bob.service.getState().peers).toHaveLength(1)

    const roomId = alice.service.createRoom('Ops').roomId
    alice.service.sendRoom(roomId, 'before anyone joined')
    alice.service.addRoomMember(roomId, bobId)
    alice.service.addRoomMember(roomId, carolId)
    await waitFor(() => bob.service.getState().rooms.some((room) => room.roomId === roomId && room.joinedEpoch >= 2))
    await waitFor(() => carol.service.getState().rooms.some((room) => room.roomId === roomId))
    expect(bob.service.getState().roomTranscripts[roomId] ?? []).toEqual([])

    const sent = carol.service.sendRoom(roomId, 'from carol').id
    await waitFor(() => (bob.service.getState().roomTranscripts[roomId] ?? []).some((message) => message.id === sent))
    const delivered = bob.service.getState().roomTranscripts[roomId]?.find((message) => message.id === sent)
    expect(delivered?.from).toBe(carol.identity.peerId)
    expect(delivered?.body).toBe('from carol')

    const forged: PeerFrame = {
      v: 1,
      type: 'room.msg',
      id: 'forgedmsg1',
      roomId,
      epoch: delivered!.epoch,
      lamport: delivered!.lamport + 1,
      from: carol.identity.peerId,
      body: 'forged',
      sig: signRoomMessage(alice.identity.signingKeyObject(), {
        roomId,
        epoch: delivered!.epoch,
        lamport: delivered!.lamport + 1,
        from: carol.identity.peerId,
        id: 'forgedmsg1',
        body: 'forged'
      }),
      directTo: bob.identity.peerId
    }
    alice.service.sendTestFrame(bobId, forged)
    await delay(80)
    expect(bob.service.getState().roomTranscripts[roomId]?.some((message) => message.id === 'forgedmsg1')).toBe(false)

    const replay: PeerFrame = {
      v: 1,
      type: 'room.msg',
      id: sent,
      roomId,
      epoch: delivered!.epoch,
      lamport: delivered!.lamport,
      from: carol.identity.peerId,
      body: 'from carol',
      sig: signRoomMessage(carol.identity.signingKeyObject(), {
        roomId,
        epoch: delivered!.epoch,
        lamport: delivered!.lamport,
        from: carol.identity.peerId,
        id: sent,
        body: 'from carol'
      }),
      directTo: bob.identity.peerId
    }
    alice.service.sendTestFrame(bobId, replay)
    await delay(100)
    expect(bob.service.getState().roomTranscripts[roomId]).toHaveLength(1)

    await bob.service.stop()
    running.splice(running.indexOf(bob.service), 1)
    const reloaded = new PeerSyncService({
      directory: bob.dir,
      identity: PeerSyncIdentity.open(bob.dir, memoryBox()),
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['b.local'],
      port: 0,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1']
    })
    running.push(reloaded)
    expect(reloaded.getState().roomTranscripts[roomId]).toHaveLength(1)
    expect(reloaded.getState().rooms[0]?.title).toBe('Ops')
    const seen = JSON.parse(readFileSync(join(bob.dir, 'rooms', 'seen.json'), 'utf8')) as { ids: string[] }
    expect(seen.ids).toContain(sent)
  }, 20_000)
})

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 8000) throw new Error('timed out waiting for a peer room')
    await delay(20)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
