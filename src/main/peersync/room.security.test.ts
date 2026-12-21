import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { KeyObject } from 'node:crypto'
import type { PeerFrame } from './envelope'
import { decodeFrame } from './envelope'
import { PeerSyncIdentity } from './identity'
import { bytesToBase64Url } from './keys'
import { RoomHub, type RoomIo } from './room-hub'
import {
  ROOM_PARTICIPANT_CAP,
  ZERO_PREV_HASH,
  hashRoster,
  signRoomMessage,
  signRoster,
  verifyRoomMessage,
  verifyRosterSignature,
  type RoomRoster
} from './room'
import { ingestRemoteRoomText } from './taint'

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
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', next, 'badprev01')).ack).toBe(false)
    const forged = { ...epochs[1]!.roster, title: 'Forged' }
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'bob', forged, 'badsig001')).ack).toBe(false)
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
    expect(net.hub('bob').ingest(net.id('alice'), older).ack).toBe(true)
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual(['olderlam1', later])

    const earlyFrame = messageFrame(net, 'alice', {
      roomId,
      epoch: 1,
      lamport: 1,
      from: net.id('alice'),
      id: early,
      body: 'before bob joined'
    })
    expect(net.hub('bob').ingest(net.id('alice'), earlyFrame).ack).toBe(true)
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.body)).toEqual(['first by clock', 'hello bob'])

    const replay = messageFrame(net, 'alice', {
      roomId,
      epoch: 2,
      lamport: 2,
      from: net.id('alice'),
      id: later,
      body: 'hello bob'
    })
    const reopened = new RoomHub(net.dir('bob'), net.io('bob'))
    expect(reopened.ingest(net.id('alice'), replay).ack).toBe(true)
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
    expect(net.hub('bob').ingest(net.id('alice'), tampered).ack).toBe(false)
    expect(net.hub('bob').ingest(net.id('alice'), wrongSigner).ack).toBe(false)
    expect(net.hub('bob').ingest(net.id('carol'), nonAdmin).ack).toBe(false)

    const signed = { roomId, epoch, lamport: 5, from: net.id('carol'), id: 'certmsg01', body: 'bot reply', certId: 'certid01' }
    const certSig = signRoomMessage(net.key('carol'), signed)
    expect(verifyRoomMessage(net.signPub('carol'), { ...signed, certId: 'certid02' }, certSig)).toBe(false)
    const certFrame: PeerFrame = { v: 1, type: 'room.msg', ...signed, sig: certSig, directTo: net.id('bob') }
    expect(net.hub('bob').ingest(net.id('alice'), certFrame).ack).toBe(false)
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
    expect(net.hub('bob').ingest(net.id('alice'), rosterFrame(net, 'alice', rival, 'equivocal')).ack).toBe(true)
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
})

interface Net {
  hub: (name: string) => RoomHub
  id: (name: string) => string
  dir: (name: string) => string
  key: (name: string) => KeyObject
  signPub: (name: string) => string
  io: (name: string) => RoomIo
  link: (left: string, right: string) => void
  grant: (name: string, identity: PeerSyncIdentity) => void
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
  const ioFor = (name: string): RoomIo => {
    const identity = identities.get(name)!
    return {
      selfId: identity.peerId,
      signPub: pubs.get(identity.peerId)!,
      signingKey: () => identity.signingKeyObject(),
      now: () => 1_700_000_000_000,
      pinnedSignPub: (peerId) => pins.get(name)!.has(peerId) ? pubs.get(peerId) ?? null : null,
      isRevoked: () => false,
      isDeliverable: (peerId) => links.get(name)!.has(peerId),
      supportsRooms: (peerId) => links.get(name)!.has(peerId),
      label: () => null,
      enqueue: (peerId, frame) => {
        const to = byId.get(peerId)
        if (to) queue.push({ to, from: identity.peerId, frame })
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
    dir: (name) => dirs.get(name)!,
    key: (name) => identities.get(name)!.signingKeyObject(),
    signPub: (name) => pubs.get(identities.get(name)!.peerId)!,
    io: ioFor,
    link: (left, right) => {
      allow(left, identities.get(right)!.peerId, pubs.get(identities.get(right)!.peerId)!)
      allow(right, identities.get(left)!.peerId, pubs.get(identities.get(left)!.peerId)!)
    },
    grant: (name, identity) => allow(name, identity.peerId, bytesToBase64Url(identity.signingPublicKey())),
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
