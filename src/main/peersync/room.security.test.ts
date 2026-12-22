import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { KeyObject } from 'node:crypto'
import type { PeerFrame } from './envelope'
import { decodeFrame } from './envelope'
import { PeerFiles } from './files'
import { PeerSyncIdentity } from './identity'
import { bytesToBase64Url } from './keys'
import { RoomHub, type RoomIo } from './room-hub'
import {
  ROOM_PARTICIPANT_CAP,
  ZERO_PREV_HASH,
  hashRoster,
  signRoomLeave,
  signRoomMessage,
  signRoster,
  verifyRoomMessage,
  verifyRosterSignature,
  type RoomRoster
} from './room'
import { displayRemoteRoomText, ingestRemoteRoomText } from './taint'

const scratch: Array<() => void> = []

afterEach(() => {
  for (const cleanup of scratch.splice(0)) cleanup()
})

describe('PR 3a room gates', () => {
  it('chains prevHash and verifies the admin signature', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()

    const epochs = loadEpochs(net.dir('alice'), roomId)
    expect(epochs[0]?.roster.prevHash).toBe(ZERO_PREV_HASH)
    expect(epochs[1]?.prevHash).toBe(hashRoster(epochs[0]!.roster))
    for (const epoch of epochs) {
      expect(verifyRosterSignature(net.signPub('alice'), epoch.roster, epoch.sig)).toBe(true)
    }

    const next = { ...epochs[1]!.roster, epoch: epochs[1]!.epoch + 1, prevHash: ZERO_PREV_HASH, title: 'Broken' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', next, 'badprev01')).disposition).toBe('permanent')
    const forged = { ...epochs[1]!.roster, title: 'Forged' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'bob', forged, 'badsig001')).disposition).toBe('permanent')
    const view = net.hub('bob').snapshot().rooms[0]!
    expect(view.epoch).toBe(epochs[1]!.epoch)
    expect(view.title).toBe('Ops')
    expect(view.conflict).toBeNull()
  })

  it('drops history before joinedEpoch, orders by lamport, and dedups across reopen', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    const early = net.hub('alice').send(roomId, 'before bob joined')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.joinedEpoch).toBe(2)
    expect(net.hub('bob').snapshot().transcripts[roomId] ?? []).toEqual([])

    const later = net.hub('alice').send(roomId, 'hello bob')
    net.pump()
    const older = messageFrame(net, 'alice', {
      roomId,
      epoch: 2,
      lamport: 1,
      from: net.id('alice'),
      id: 'olderlam1',
      body: 'first by clock'
    })
    expect(net.hub('bob').ingest(net.id('alice'), older).disposition).toBe('applied')
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual(['olderlam1', later])

    const earlyFrame = messageFrame(net, 'alice', {
      roomId,
      epoch: 1,
      lamport: 1,
      from: net.id('alice'),
      id: early,
      body: 'before bob joined'
    })
    expect(net.hub('bob').ingest(net.id('alice'), earlyFrame).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.body)).toEqual(['first by clock', 'hello bob'])

    const replay = messageFrame(net, 'alice', {
      roomId,
      epoch: 2,
      lamport: 2,
      from: net.id('alice'),
      id: later,
      body: 'hello bob'
    })
    net.hub('bob').flush()
    const reopened = new RoomHub(net.dir('bob'), net.io('bob'))
    expect(reopened.ingest(net.id('alice'), replay).disposition).toBe('applied')
    expect(reopened.snapshot().transcripts[roomId]).toHaveLength(2)
    expect(seenIds(net.dir('bob'))).toContain(later)
  })

  it('requires the author signature on a directTo forward', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.hub('alice').addMember(roomId, net.id('carol'))
    net.pump()
    const epoch = net.hub('carol').snapshot().rooms[0]!.epoch
    const sent = net.hub('carol').send(roomId, 'via admin')
    net.pump()
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.from)).toEqual([net.id('carol')])

    const tampered = { ...messageFrame(net, 'carol', message(roomId, epoch, net.id('carol'), 'tamper0001', 'intact'), net.id('bob')), body: 'tampered' }
    const wrongSigner = messageFrame(net, 'alice', message(roomId, epoch, net.id('carol'), 'wrongsig1', 'alice signed as carol'), net.id('bob'))
    const nonAdmin = messageFrame(net, 'carol', message(roomId, epoch, net.id('carol'), 'sneaky0001', 'not the admin hop'), net.id('bob'))
    expect(net.hub('bob').ingest(net.id('alice'), tampered).disposition).toBe('permanent')
    expect(net.hub('bob').ingest(net.id('alice'), wrongSigner).disposition).toBe('permanent')
    expect(net.hub('bob').ingest(net.id('carol'), nonAdmin).disposition).toBe('permanent')

    const signed = { roomId, epoch, lamport: 5, from: net.id('carol'), id: 'certmsg01', body: 'bot reply', certId: 'certid01' }
    const certSig = signRoomMessage(net.key('carol'), signed)
    expect(verifyRoomMessage(net.signPub('carol'), { ...signed, certId: 'certid02' }, certSig)).toBe(false)
    const certFrame: PeerFrame = { v: 1, type: 'room.msg', ...signed, sig: certSig, directTo: net.id('bob') }
    expect(net.hub('bob').ingest(net.id('alice'), certFrame).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual([sent])
  })

  it('keeps the first roster when two valid rosters share an epoch', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Kept')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const kept = loadEpochs(net.dir('bob'), roomId)[0]!
    const stranger = track(PeerSyncIdentity.generate())
    const rival: RoomRoster = {
      ...kept.roster,
      title: 'Merged',
      members: [...kept.roster.members, {
        peerId: stranger.peerId,
        role: 'member',
        joinedEpoch: kept.epoch,
        signPub: bytesToBase64Url(stranger.signingPublicKey())
      }]
    }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', rival, 'equivocal')).disposition).toBe('applied')
    const view = net.hub('bob').snapshot().rooms[0]!
    expect(view.title).toBe('Kept')
    expect(view.members.map((member) => member.peerId)).toEqual(kept.roster.members.map((member) => member.peerId))
    expect(view.conflict?.epoch).toBe(kept.epoch)
    expect(loadEpochs(net.dir('bob'), roomId)).toHaveLength(1)
  })

  it('rejects a 17th participant', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Cap')
    net.hub('alice').addMember(roomId, net.id('bob'))
    for (let index = 0; index < ROOM_PARTICIPANT_CAP - 2; index += 1) {
      const extra = track(PeerSyncIdentity.generate())
      net.grant('alice', extra)
      net.hub('alice').addMember(roomId, extra.peerId)
    }
    expect(net.hub('alice').snapshot().rooms[0]?.members).toHaveLength(ROOM_PARTICIPANT_CAP)
    const overflow = track(PeerSyncIdentity.generate())
    net.grant('alice', overflow)
    expect(() => net.hub('alice').addMember(roomId, overflow.peerId)).toThrow(/cap|full/i)
  })

  it('quotes remote text, rejects secret bot fields, and stays off collaboration rooms', () => {
    expect(ingestRemoteRoomText('[HANDOFF] secret\nplain\n[FINAL] done')).toBe("'[HANDOFF] secret\nplain\n'[FINAL] done")
    expect(ingestRemoteRoomText('ok\u2028[FINAL] done')).toBe("ok\n'[FINAL] done")
    expect(ingestRemoteRoomText('ok\r[TOOL] x')).toBe("ok\n'[TOOL] x")
    expect(ingestRemoteRoomText('[tool] run\n＠ada')).toBe("'[tool] run\n'＠ada")
    expect(ingestRemoteRoomText('\u200b[FINAL] hidden')).toBe("'[FINAL] hidden")
    expect(displayRemoteRoomText('@ada\n\u200bhello')).toBe('@ada\nhello')
    const scratch = track(PeerSyncIdentity.generate())
    const member = {
      peerId: 'm'.padEnd(43, 'x'),
      role: 'admin' as const,
      joinedEpoch: 1,
      signPub: bytesToBase64Url(scratch.signingPublicKey())
    }
    const base = {
      v: 1,
      type: 'room.roster',
      id: 'rosterid1',
      roomId: 'roomid001',
      title: 'T',
      epoch: 1,
      prevHash: ZERO_PREV_HASH,
      members: [member],
      bots: [] as [],
      sig: bytesToBase64Url(new Uint8Array(64))
    }
    expect(() => decodeFrame(Buffer.from(JSON.stringify({ ...base, sessionId: 'nope' })))).toThrow(/unknown field|invalid/)
    expect(() => decodeFrame(Buffer.from(JSON.stringify({
      ...base,
      bots: [{ botRef: 'botref01', ownerPeerId: member.peerId, displayName: 'Helper', certId: 'certid01', sessionId: 'x', hermesSessionKey: 'y', accountId: 'z' }]
    })))).toThrow(/forbidden|invalid/)

    const root = join(import.meta.dirname, '..')
    for (const name of ['peersync/room.ts', 'peersync/room-store.ts', 'peersync/room-hub.ts', 'peersync/taint.ts']) {
      expect(readFileSync(join(root, name), 'utf8')).not.toMatch(/useRooms|submitBrief|memberReply|addMemberToRoom|botark-collaboration-rooms/)
    }
    expect(readFileSync(join(root, '../renderer/src/components/peers/PeerRoomView.tsx'), 'utf8')).not.toMatch(/useRooms|useRoomDropTarget|selectedBotId|submitBrief|memberReply/)
  })

  it('keeps fan-out going when one peer outbox is full', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    net.fail(net.id('carol'))
    const roomId = net.hub('alice').create('Ops')
    expect(() => net.hub('alice').addMember(roomId, net.id('carol'))).not.toThrow()
    expect(() => net.hub('alice').addMember(roomId, net.id('bob'))).not.toThrow()
    const sent = net.hub('alice').send(roomId, 'still delivered')
    net.pump()
    expect(net.hub('alice').snapshot().transcripts[roomId]?.some((message) => message.id === sent)).toBe(true)
    expect(net.hub('bob').snapshot().transcripts[roomId]?.some((message) => message.id === sent)).toBe(true)
    expect(net.hub('carol').snapshot().rooms).toEqual([])
  })

  it('forwards once through the admin and still persists when a later peer is saturated', () => {
    const net = network(['alice', 'bob', 'carol', 'dave'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    net.link('alice', 'dave')
    net.fail(net.id('dave'))
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.hub('alice').addMember(roomId, net.id('carol'))
    net.hub('alice').addMember(roomId, net.id('dave'))
    net.pump()
    const before = net.sent.length
    const sent = net.hub('carol').send(roomId, 'via admin')
    expect(net.sent.slice(before).map((item) => item.to)).toEqual(['alice'])
    net.pump()
    expect(net.hub('alice').snapshot().transcripts[roomId]?.some((message) => message.id === sent)).toBe(true)
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual([sent])
  })

  it('rejects a lamport that would brick the room clock', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const epoch = net.hub('bob').snapshot().rooms[0]!.epoch
    const huge = messageFrame(net, 'alice', {
      roomId,
      epoch,
      lamport: Number.MAX_SAFE_INTEGER,
      from: net.id('alice'),
      id: 'maxlamport',
      body: 'brick'
    })
    expect(net.hub('bob').ingest(net.id('alice'), huge).disposition).toBe('permanent')
    const next = net.hub('alice').send(roomId, 'clock still moves')
    net.pump()
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual([next])
  })

  it('rejects a removed member posting at an old epoch', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.hub('alice').addMember(roomId, net.id('carol'))
    net.pump()
    const epoch = net.hub('bob').snapshot().rooms[0]!.epoch
    net.hub('alice').onPeerRevoked(net.id('carol'))
    net.pump()
    const stale = messageFrame(net, 'carol', {
      roomId,
      epoch,
      lamport: 2,
      from: net.id('carol'),
      id: 'oldmember1',
      body: 'after removal'
    })
    expect(net.hub('bob').ingest(net.id('carol'), stale).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().transcripts[roomId]?.some((message) => message.id === 'oldmember1')).toBe(false)
  })

  it('lets a member who missed epochs rejoin when the chain catches up', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    net.hub('alice').onPeerRevoked(net.id('bob'))
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.left).toBe(true)
    net.block('alice', net.id('bob'))
    net.hub('alice').rename(roomId, 'One')
    net.hub('alice').rename(roomId, 'Two')
    net.unblock('alice', net.id('bob'))
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const bob = net.hub('bob').snapshot().rooms[0]!
    const alice = net.hub('alice').snapshot().rooms[0]!
    expect(bob.left).toBe(false)
    expect(bob.title).toBe('Two')
    expect(bob.epoch).toBe(alice.epoch)
    const checkpoint = loadEpochs(net.dir('bob'), roomId).at(-1)!
    expect(checkpoint.epoch).toBeGreaterThan(1)
    expect(checkpoint.prevHash).not.toBe(ZERO_PREV_HASH)
    expect(verifyRosterSignature(net.signPub('alice'), checkpoint.roster, checkpoint.sig)).toBe(true)
  })

  it('drops room frames from a peer that is not mutually accepted', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    net.block('bob', net.id('alice'))
    const frame = messageFrame(net, 'alice', {
      roomId,
      epoch: net.hub('alice').snapshot().rooms[0]!.epoch,
      lamport: 2,
      from: net.id('alice'),
      id: 'unaccepted',
      body: 'too soon'
    })
    expect(net.hub('bob').ingest(net.id('alice'), frame).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().transcripts[roomId] ?? []).toEqual([])
  })

  it('queues a leave for an offline admin and elects a reachable successor', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.hub('alice').addMember(roomId, net.id('carol'))
    net.pump()
    net.fail(net.id('alice'))
    expect(() => net.hub('bob').leave(roomId)).not.toThrow()
    expect(net.hub('bob').snapshot().rooms[0]?.left).toBe(true)
    net.clearFail(net.id('alice'))
    net.block('alice', net.id('carol'))
    net.hub('alice').leave(roomId)
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.members.find((member) => member.role === 'admin')?.peerId).toBe(net.id('bob'))
  })

  it('quarantines a room after equivocation, including across reload', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Kept')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const kept = loadEpochs(net.dir('bob'), roomId)[0]!
    const rival: RoomRoster = { ...kept.roster, title: 'Other' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', rival, 'conflict01')).disposition).toBe('applied')
    expect(net.hub('bob').snapshot().rooms[0]?.conflict?.epoch).toBe(kept.epoch)
    expect(() => net.hub('bob').send(roomId, 'nope')).toThrow(/quarantine|conflict/i)
    expect(() => net.hub('bob').rename(roomId, 'Later')).toThrow(/quarantine|conflict/i)
    const next = { ...kept.roster, epoch: kept.epoch + 1, prevHash: hashRoster(kept.roster), title: 'Next' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', next, 'aftergap1')).disposition).toBe('permanent')
    const message = messageFrame(net, 'alice', {
      roomId,
      epoch: kept.epoch,
      lamport: 1,
      from: net.id('alice'),
      id: 'aftermsg1',
      body: 'after conflict'
    })
    expect(net.hub('bob').ingest(net.id('alice'), message).disposition).toBe('permanent')
    net.hub('bob').flush()
    const reloaded = new RoomHub(net.dir('bob'), net.io('bob'))
    expect(reloaded.snapshot().rooms[0]?.title).toBe('Kept')
    expect(reloaded.snapshot().rooms[0]?.conflict?.epoch).toBe(kept.epoch)
    expect(() => reloaded.send(roomId, 'still no')).toThrow(/quarantine|conflict/i)
  })

  it('invites at a high epoch without sending the rejected prefix', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    for (let step = 0; step < 32; step += 1) net.hub('alice').rename(roomId, `E${step}`)
    expect(net.hub('alice').snapshot().rooms[0]?.epoch).toBe(33)
    const before = net.sent.length
    net.hub('alice').addMember(roomId, net.id('bob'))
    const sent = net.sent.slice(before).filter((item) => item.to === 'bob' && item.type === 'room.roster')
    expect(sent.map((item) => item.epoch)).toEqual([34])
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.epoch).toBe(34)
    expect(net.hub('bob').snapshot().rooms[0]?.joinedEpoch).toBe(34)
  })

  it('retries an epoch gap and resyncs the missing suffix', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const joined = net.hub('bob').snapshot().rooms[0]!.epoch
    net.hub('alice').noteRosterAck(net.id('bob'), roomId, joined)
    net.block('alice', net.id('bob'))
    net.hub('alice').rename(roomId, 'Missed')
    net.unblock('alice', net.id('bob'))
    net.hub('alice').rename(roomId, 'Later')
    const gap = net.sent.filter((item) => item.to === 'bob' && item.type === 'room.roster').at(-1)
    expect(gap?.epoch).toBe(net.hub('alice').snapshot().rooms[0]!.epoch)
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.epoch).toBe(joined)
    net.hub('alice').resync(net.id('bob'))
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.epoch).toBe(net.hub('alice').snapshot().rooms[0]?.epoch)
    expect(net.hub('bob').snapshot().rooms[0]?.title).toBe('Later')
  })

  it('rejects a trust checkpoint whose previous hash is all zeros', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const current = loadEpochs(net.dir('alice'), roomId).at(-1)!.roster
    const forged: RoomRoster = { ...current, epoch: 4, prevHash: ZERO_PREV_HASH, title: 'Zero' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', forged, 'zerohash1')).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().rooms[0]?.epoch).toBe(current.epoch)
  })

  it('does not advance a quarantined room when a member leaves', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    net.grant('alice', net.identity('alice'))
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const kept = loadEpochs(net.dir('alice'), roomId).at(-1)!
    const rival: RoomRoster = { ...kept.roster, title: 'Split' }
    expect(net.hub('alice').ingest(net.id('alice'), rosterFrame(net, 'alice', rival, 'adminconf')).disposition).toBe('applied')
    const epoch = net.hub('alice').snapshot().rooms[0]!.epoch
    const leave = { roomId, epoch, from: net.id('bob'), id: 'leaveconf' }
    const frame: PeerFrame = { v: 1, type: 'room.leave', ...leave, sig: signRoomLeave(net.key('bob'), leave) }
    expect(net.hub('alice').ingest(net.id('bob'), frame).disposition).toBe('permanent')
    expect(net.hub('alice').snapshot().rooms[0]?.epoch).toBe(epoch)
    expect(net.hub('alice').snapshot().rooms[0]?.members.some((member) => member.peerId === net.id('bob'))).toBe(true)
  })

  it('does not reanchor a quarantined room that was left', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    net.hub('bob').leave(roomId)
    const kept = loadEpochs(net.dir('bob'), roomId).at(-1)!
    const rival: RoomRoster = { ...kept.roster, title: 'Split' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', rival, 'leftconf')).disposition).toBe('applied')
    const invite: RoomRoster = {
      ...kept.roster,
      title: 'Back',
      epoch: kept.epoch + 3,
      prevHash: hashRoster(kept.roster),
      members: kept.roster.members.map((member) => member.peerId === net.id('bob')
        ? { ...member, joinedEpoch: kept.epoch + 3 }
        : member)
    }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', invite, 'reanchor1')).disposition).toBe('permanent')
    const bob = net.hub('bob').snapshot().rooms[0]!
    expect(bob.left).toBe(true)
    expect(bob.epoch).toBe(kept.epoch)
    expect(bob.conflict?.epoch).toBe(kept.epoch)
  })

  it('retries only an admin-signed gap roster', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const kept = loadEpochs(net.dir('bob'), roomId).at(-1)!
    const gap: RoomRoster = { ...kept.roster, epoch: kept.epoch + 2, prevHash: hashRoster(kept.roster), title: 'Gap' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', gap, 'validgap1')).disposition).toBe('retry')
    expect(net.hub('bob').ingest(net.id('bob'), rosterFrame(net, 'bob', gap, 'forgedgap')).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().rooms[0]?.epoch).toBe(kept.epoch)
    expect(net.hub('bob').snapshot().rooms[0]?.title).toBe(kept.roster.title)
  })

  it('lets a member leave a quarantined room locally', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Kept')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const kept = loadEpochs(net.dir('bob'), roomId)[0]!
    const rival: RoomRoster = { ...kept.roster, title: 'Other' }
    net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', rival, 'conflict02'))
    expect(net.hub('bob').snapshot().rooms[0]?.conflict?.epoch).toBe(kept.epoch)
    net.hub('bob').leave(roomId)
    expect(net.hub('bob').snapshot().rooms[0]?.left).toBe(true)
  })

  it('adopts the admin clock on a fresh join after a large lamport jump', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('carol'))
    net.pump()
    const epoch = net.hub('alice').snapshot().rooms[0]!.epoch
    for (const [id, lamport] of [['jumpmsg01', 900_000], ['jumpmsg02', 1_800_000]] as const) {
      const frame = messageFrame(net, 'carol', { roomId, epoch, lamport, from: net.id('carol'), id, body: id })
      expect(net.hub('alice').ingest(net.id('carol'), frame).disposition).toBe('applied')
    }
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    net.hub('alice').send(roomId, 'welcome')
    net.pump()
    const bob = net.hub('bob').snapshot()
    expect(bob.transcripts[roomId]?.map((row) => row.body).includes('welcome')).toBe(true)
  })

  it('keeps zero-width joiners in displayed text', () => {
    expect(displayRemoteRoomText('\u{1F469}\u200d\u{1F4BB} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645')).toBe('\u{1F469}\u200d\u{1F4BB} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645')
    expect(displayRemoteRoomText('a\u202eb')).toBe('ab')
  })
})

describe('PR 3a roster resync ordering', () => {
  it('slots a missing roster ahead of a queued message that needs it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-files-'))
    scratch.push(() => rmSync(dir, { recursive: true, force: true }))
    const files = new PeerFiles(dir)
    const peer = 'p'.repeat(43)
    const roomId = 'roomroom01'
    const row = (id: string, channel: 'room' | 'room-roster', type: string, epoch: number) => ({
      id,
      peerId: peer,
      body: JSON.stringify({ v: 1, type, id, roomId, epoch }),
      createdAt: 1,
      channel
    })
    files.enqueue(row('roster03', 'room-roster', 'room.roster', 3))
    files.enqueue(row('message3', 'room', 'room.msg', 3))
    files.enqueue({ id: 'dmrow0001', peerId: peer, body: 'hi', createdAt: 1 })
    expect([...files.queuedRosterEpochs(peer, roomId)]).toEqual([3])
    files.enqueueRosterInOrder(row('roster02', 'room-roster', 'room.roster', 2))
    files.enqueueRosterInOrder(row('roster04', 'room-roster', 'room.roster', 4))
    expect(files.listOutbox().map((item) => item.id)).toEqual(['roster02', 'roster03', 'message3', 'dmrow0001', 'roster04'])
    files.enqueue(row('message5', 'room', 'room.msg', 5))
    files.enqueueRosterInOrder(row('roster05', 'room-roster', 'room.roster', 5))
    expect(files.listOutbox().map((item) => item.id).slice(-2)).toEqual(['roster05', 'message5'])
  })
})

interface Net {
  hub: (name: string) => RoomHub
  id: (name: string) => string
  identity: (name: string) => PeerSyncIdentity
  dir: (name: string) => string
  key: (name: string) => KeyObject
  signPub: (name: string) => string
  io: (name: string) => RoomIo
  link: (left: string, right: string) => void
  grant: (name: string, identity: PeerSyncIdentity) => void
  block: (name: string, peerId: string) => void
  unblock: (name: string, peerId: string) => void
  fail: (peerId: string) => void
  clearFail: (peerId: string) => void
    sent: Array<{ to: string; type: string; epoch?: number }>
  pump: () => void
}

function network(names: string[]): Net {
  const identities = new Map<string, PeerSyncIdentity>()
  const dirs = new Map<string, string>()
  const pubs = new Map<string, string>()
  const pins = new Map<string, Set<string>>()
  const links = new Map<string, Set<string>>()
  const byId = new Map<string, string>()
  for (const name of names) {
    const identity = track(PeerSyncIdentity.generate())
    identities.set(name, identity)
    const dir = mkdtempSync(join(tmpdir(), 'peersync-room-'))
    scratch.push(() => rmSync(dir, { recursive: true, force: true }))
    dirs.set(name, dir)
    pins.set(name, new Set())
    links.set(name, new Set())
    pubs.set(identity.peerId, bytesToBase64Url(identity.signingPublicKey()))
    byId.set(identity.peerId, name)
  }
  const queue: Array<{ to: string; from: string; frame: PeerFrame }> = []
  const blocked = new Set<string>()
  const failing = new Set<string>()
  const sent: Array<{ to: string; type: string; epoch?: number }> = []
  const gate = (name: string, peerId: string) => `${name}\0${peerId}`
  const ioFor = (name: string): RoomIo => {
    const identity = identities.get(name)!
    return {
      selfId: identity.peerId,
      signPub: pubs.get(identity.peerId)!,
      signingKey: () => identity.signingKeyObject(),
      now: () => 1_700_000_000_000,
      pinnedSignPub: (peerId) => pins.get(name)!.has(peerId) ? pubs.get(peerId) ?? null : null,
      isRevoked: () => false,
      isDeliverable: (peerId) => links.get(name)!.has(peerId) === true && !blocked.has(gate(name, peerId)),
      supportsRooms: (peerId) => links.get(name)!.has(peerId) === true,
      supportsBots: (peerId) => links.get(name)!.has(peerId) === true,
      lookupCert: () => null,
      listCerts: () => [],
      saveCert: () => undefined,
      label: () => null,
      enqueue: (peerId, frame) => {
        if (failing.has(peerId)) throw new Error('outbox-full')
        const to = byId.get(peerId)
        if (!to) return
        sent.push({ to, type: frame.type, epoch: frame.type === 'room.roster' ? frame.epoch : undefined })
        queue.push({ to, from: identity.peerId, frame })
      }
    }
  }
  const hubs = new Map(names.map((name) => [name, new RoomHub(dirs.get(name)!, ioFor(name))]))
  const allow = (name: string, peerId: string, signPub: string) => {
    pins.get(name)!.add(peerId)
    links.get(name)!.add(peerId)
    pubs.set(peerId, signPub)
  }
  return {
    hub: (name) => hubs.get(name)!,
    id: (name) => identities.get(name)!.peerId,
    identity: (name) => identities.get(name)!,
    dir: (name) => dirs.get(name)!,
    key: (name) => identities.get(name)!.signingKeyObject(),
    signPub: (name) => pubs.get(identities.get(name)!.peerId)!,
    io: ioFor,
    link: (left, right) => {
      allow(left, identities.get(right)!.peerId, pubs.get(identities.get(right)!.peerId)!)
      allow(right, identities.get(left)!.peerId, pubs.get(identities.get(left)!.peerId)!)
    },
    grant: (name, identity) => allow(name, identity.peerId, bytesToBase64Url(identity.signingPublicKey())),
    block: (name, peerId) => blocked.add(gate(name, peerId)),
    unblock: (name, peerId) => blocked.delete(gate(name, peerId)),
    fail: (peerId) => failing.add(peerId),
    clearFail: (peerId) => failing.delete(peerId),
    sent,
    pump: () => {
      for (let steps = 0; queue.length > 0; steps += 1) {
        if (steps > 80) throw new Error('fan-out did not settle')
        const item = queue.shift()!
        hubs.get(item.to)!.ingest(item.from, item.frame)
      }
    }
  }
}

function message(
  roomId: string,
  epoch: number,
  from: string,
  id: string,
  body: string
): { roomId: string; epoch: number; lamport: number; from: string; id: string; body: string } {
  return { roomId, epoch, lamport: 4, from, id, body }
}

function messageFrame(
  net: Net,
  signer: string,
  body: { roomId: string; epoch: number; lamport: number; from: string; id: string; body: string },
  directTo?: string
): Extract<PeerFrame, { type: 'room.msg' }> {
  return {
    v: 1,
    type: 'room.msg',
    ...body,
    sig: signRoomMessage(net.key(signer), body),
    ...(directTo ? { directTo } : {})
  }
}

function rosterFrame(net: Net, signer: string, roster: RoomRoster, id: string): PeerFrame {
  return { v: 1, type: 'room.roster', id, ...roster, sig: signRoster(net.key(signer), roster) }
}

function loadEpochs(dir: string, roomId: string): Array<{ epoch: number; prevHash: string; sig: string; roster: RoomRoster }> {
  const raw = JSON.parse(readFileSync(join(dir, 'rooms', `${roomId}.json`), 'utf8')) as {
    room: { epochs: Array<{ epoch: number; prevHash: string; sig: string; roster: RoomRoster }> }
  }
  return raw.room.epochs
}

function seenIds(dir: string): string[] {
  const raw = JSON.parse(readFileSync(join(dir, 'rooms', 'seen.json'), 'utf8')) as { ids: string[] }
  return raw.ids
}

function track(identity: PeerSyncIdentity): PeerSyncIdentity {
  scratch.push(() => identity.destroy())
  return identity
}
