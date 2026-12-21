import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { PeerSyncService } from './service'

const dirs: string[] = []
const running: PeerSyncService[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function boot(name: string): PeerSyncService {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-room-net-'))
  dirs.push(dir)
  const box: IdentitySecretBox = {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
  const service = new PeerSyncService({
    directory: dir,
    identity: PeerSyncIdentity.open(dir, box),
    bindHosts: ['127.0.0.1'],
    advertiseHosts: [name],
    port: 0,
    allowLoopback: true,
    resolveHost: async (host) => (host === 'a.local' || host === 'b.local' || host === 'c.local' ? ['127.0.0.1'] : ['8.8.8.8'])
  })
  running.push(service)
  return service
}

describe('room fan-out over Noise sessions', () => {
  it('delivers a member message through the admin when the recipient is not paired with the author', async () => {
    const alice = boot('a.local')
    const bob = boot('b.local')
    const carol = boot('c.local')
    await alice.start()
    await bob.start()
    await carol.start()
    await bob.pair(alice.rotateInvite().inviteToken!)
    await carol.pair(alice.rotateInvite().inviteToken!)
    const bobId = peerId(alice, 'b.local')
    const carolId = peerId(alice, 'c.local')
    alice.accept(bobId)
    alice.accept(carolId)
    bob.accept(bob.getState().peers[0]!.peerId)
    carol.accept(carol.getState().peers[0]!.peerId)
    await waitFor(() => alice.getState().peers.every((peer) => peer.status === 'paired' && peer.remoteAccepted && peer.connected))
    expect(bob.getState().peers).toHaveLength(1)

    const roomId = alice.createRoom('Ops').roomId
    alice.addRoomMember(roomId, bobId)
    alice.addRoomMember(roomId, carolId)
    await waitFor(() => hasRoom(bob, roomId) && hasRoom(carol, roomId))
    const sent = carol.sendRoom(roomId, 'from carol').id
    await waitFor(() => bob.getState().roomTranscripts[roomId]?.some((message) => message.id === sent) === true)
    expect(bob.getState().roomTranscripts[roomId]?.find((message) => message.id === sent)?.from).toBe(carolId)
  })
})

function peerId(service: PeerSyncService, host: string): string {
  return service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith(host)))!.peerId
}

function hasRoom(service: PeerSyncService, roomId: string): boolean {
  return service.getState().rooms.some((room) => room.roomId === roomId)
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 8000) throw new Error('timed out waiting for a peer room')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
