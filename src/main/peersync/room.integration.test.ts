import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PeerFiles } from './files'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { bytesToBase64Url } from './keys'
import { ZERO_PREV_HASH, hashRoster, signRoster, type RoomRoster } from './room'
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
    completeIsolated: async () => 'bot reply',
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

  it('delivers an approved bot reply to a member who joined after the bot', async () => {
    const alice = boot('a.local')
    const bob = boot('b.local')
    const bobId = await pairWith(alice, bob, 'b.local')
    const roomId = alice.createRoom('Ops').roomId
    const { certId } = alice.attachBot(roomId, 'Helper', 'gemini-a')
    alice.addRoomMember(roomId, bobId)
    await waitFor(() => hasRoom(bob, roomId))
    await alice.dispatchBot(roomId, certId)
    const { id } = alice.approveBot(alice.getState().botApprovals[0]!)
    await waitFor(() => bob.getState().roomTranscripts[roomId]?.some((message) => message.id === id) === true)
    expect(bob.getState().roomTranscripts[roomId]?.find((message) => message.id === id)?.botName).toBe('Helper')
  })

  it('delivers DMs queued behind a room frame the peer keeps refusing', async () => {
    const alice = boot('a.local')
    const bob = boot('b.local')
    const bobId = await pairWith(alice, bob, 'b.local')
    const aliceId = bob.getState().peers[0]!.peerId
    const roomId = alice.createRoom('Ops').roomId
    alice.addRoomMember(roomId, bobId)
    await waitFor(() => hasRoom(bob, roomId))
    // Bob is two epochs behind this roster, so he never acks it.
    const { files, options } = alice as unknown as { files: PeerFiles; options: { identity: PeerSyncIdentity } }
    const self = { peerId: aliceId, role: 'admin' as const, joinedEpoch: 1, signPub: bytesToBase64Url(options.identity.signingPublicKey()) }
    const parent: RoomRoster = { roomId, title: 'Missing', epoch: 8, prevHash: ZERO_PREV_HASH, members: [self], bots: [] }
    const roster: RoomRoster = { ...parent, title: 'Gap', epoch: 9, prevHash: hashRoster(parent) }
    const frame = { v: 1, type: 'room.roster', id: 'gaproster1', ...roster, sig: signRoster(options.identity.signingKeyObject(), roster) }
    files.enqueue({ id: frame.id, peerId: bobId, body: JSON.stringify(frame), createdAt: 1, channel: 'room-roster' })
    // Queued together, as they are after both desktops were offline.
    const dms = ['queueddm1', 'queueddm2']
    for (const id of dms) files.enqueue({ id, peerId: bobId, body: id, createdAt: 1 })
    alice.flush(bobId)
    await waitFor(() => bob.getState().transcripts[aliceId]?.length === 2)
    expect(bob.getState().transcripts[aliceId]?.map((message) => message.id)).toEqual(dms)
    await waitFor(() => files.listOutbox().length === 1)
    expect(files.listOutbox()[0]?.id).toBe('gaproster1')
  })
})

async function pairWith(host: PeerSyncService, guest: PeerSyncService, guestHost: string): Promise<string> {
  await host.start()
  await guest.start()
  await guest.pair(host.rotateInvite().inviteToken!)
  const guestId = peerId(host, guestHost)
  host.accept(guestId)
  guest.accept(guest.getState().peers[0]!.peerId)
  const ready = (service: PeerSyncService) => service.getState().peers.every((peer) => peer.status === 'paired' && peer.remoteAccepted && peer.connected)
  await waitFor(() => ready(host) && ready(guest))
  return guestId
}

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
