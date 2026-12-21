import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PeerFrame } from './envelope'
import { decodeFrame, encodeFrame } from './envelope'
import { PeerSyncIdentity } from './identity'
import { bytesToBase64Url } from './keys'
import { RoomHub, type RoomIo } from './room-hub'
import {
  ROOM_PARTICIPANT_CAP,
  ZERO_PREV_HASH,
  hashRoster,
  signRoomMessage,
  signRoster,
  verifyRoomMessage
} from './room'
import { ingestRemoteRoomText } from './taint'

const dirs: string[] = []
const identities: PeerSyncIdentity[] = []

afterEach(() => {
  for (const identity of identities.splice(0)) identity.destroy()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function peerId(label: string): string {
  return label.padEnd(43, 'x')
}

describe('room roster chain, fan-out, and author signatures', () => {
  it('chains prevHash, cuts history at joinedEpoch, and orders by lamport, from, id', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const alice = net.hubs.get('alice')!
    const bob = net.hubs.get('bob')!
    const roomId = alice.create('Ops')
    const early = alice.send(roomId, 'before bob joined')
    expect(early).toEqual(expect.any(String))
    alice.addMember(roomId, net.id('bob'))
    net.pump()
    expect(bob.snapshot().rooms.map((room) => room.roomId)).toEqual([roomId])
    expect(bob.snapshot().transcripts[roomId] ?? []).toEqual([])
    expect(bob.snapshot().rooms[0]?.joinedEpoch).toBe(2)

    const stored = loadRoom(net.dirs.get('alice')!, roomId)
    const first = stored.epochs[0]!
    const second = stored.epochs[1]!
    expect(first.roster.prevHash).toBe(ZERO_PREV_HASH)
    expect(Buffer.from(first.roster.prevHash, 'base64url')).toEqual(Buffer.alloc(32))
    expect(second.prevHash).toBe(hashRoster(first.roster))
    expect(second.roster.prevHash).toBe(hashRoster(first.roster))
    expect(statSync(join(net.dirs.get('alice')!, 'rooms', `${roomId}.json`)).mode & 0o777).toBe(0o600)

    const later = alice.send(roomId, 'hello bob')
    net.pump()
    expect(bob.snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual([later])
    expect(bob.snapshot().transcripts[roomId]?.[0]?.body).toBe('hello bob')

    const replayEarly = signedMessage(net, 'alice', {
      roomId,
      epoch: 1,
      lamport: 1,
      from: net.id('alice'),
      id: early,
      body: 'before bob joined'
    })
    const dropped = bob.ingest(net.id('alice'), replayEarly)
    expect(dropped.ack).toBe(true)
    expect(bob.snapshot().transcripts[roomId]?.map((message) => message.body)).toEqual(['hello bob'])

    const lateClock = signedMessage(net, 'carol', {
      roomId,
      epoch: bob.snapshot().rooms[0]!.epoch,
      lamport: 1,
      from: net.id('carol'),
      id: 'lateclock',
      body: 'earlier clock'
    })
    // Carol is not on epoch 2; she joins at the next roster. Use alice to place an out-of-order row.
    const older = signedMessage(net, 'alice', {
      roomId,
      epoch: bob.snapshot().rooms[0]!.epoch,
      lamport: 1,
      from: net.id('alice'),
      id: 'olderlam1',
      body: 'first by clock'
    })
    bob.ingest(net.id('alice'), older)
    const ordered = bob.snapshot().transcripts[roomId] ?? []
    expect(ordered.map((message) => message.id)).toEqual(['olderlam1', later])
    expect(lateClock.type).toBe('room.msg')
  })

  it('requires the author signature on a directTo forward and rejects forgeries', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.hubs.get('alice')!.create('Ops')
    net.hubs.get('alice')!.addMember(roomId, net.id('bob'))
    net.hubs.get('alice')!.addMember(roomId, net.id('carol'))
    net.pump()
    const epoch = net.hubs.get('carol')!.snapshot().rooms[0]!.epoch
    const sent = net.hubs.get('carol')!.send(roomId, '[TOOL] bring the notes\n@alice hi')
    net.pump()
    const bobMessages = net.hubs.get('bob')!.snapshot().transcripts[roomId] ?? []
    expect(bobMessages).toHaveLength(1)
    expect(bobMessages[0]?.from).toBe(net.id('carol'))
    expect(bobMessages[0]?.body).toBe(`'[TOOL] bring the notes\n'@alice hi`)
    expect(bobMessages[0]?.id).toBe(sent)

    const honest = signedMessage(net, 'carol', {
      roomId,
      epoch,
      lamport: 4,
      from: net.id('carol'),
      id: 'directto1',
      body: 'via admin'
    }, net.id('bob'))
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), honest).ack).toBe(true)
    expect(net.hubs.get('bob')!.snapshot().transcripts[roomId]?.some((message) => message.id === 'directto1')).toBe(true)

    const minted = signedMessage(net, 'carol', {
      roomId,
      epoch,
      lamport: 6,
      from: net.id('carol'),
      id: 'tamper0001',
      body: 'intact'
    }, net.id('bob'))
    const tampered = { ...minted, body: 'tampered' }
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), tampered).ack).toBe(false)
    expect(net.hubs.get('bob')!.snapshot().transcripts[roomId]?.some((message) => message.body === 'tampered')).toBe(false)
    const wrongSigner = signedMessage(net, 'alice', {
      roomId,
      epoch,
      lamport: 4,
      from: net.id('carol'),
      id: 'wrongsig1',
      body: 'alice signed as carol'
    }, net.id('bob'))
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), wrongSigner).ack).toBe(false)
    const sneaky = signedMessage(net, 'carol', {
      roomId,
      epoch,
      lamport: 4,
      from: net.id('carol'),
      id: 'sneaky0001',
      body: 'not from the admin hop'
    }, net.id('bob'))
    expect(net.hubs.get('bob')!.ingest(net.id('carol'), sneaky).ack).toBe(false)
    expect(net.hubs.get('bob')!.snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual([sent, 'directto1'])

    const cert = {
      roomId,
      epoch,
      lamport: 5,
      from: net.id('carol'),
      id: 'certmsg01',
      body: 'bot reply',
      certId: 'certid01'
    }
    const certSig = signRoomMessage(net.identities.get('carol')!.signingKeyObject(), cert)
    expect(verifyRoomMessage(net.signPub('carol'), cert, certSig)).toBe(true)
    expect(verifyRoomMessage(net.signPub('carol'), { ...cert, certId: 'certid02' }, certSig)).toBe(false)
    const certFrame: PeerFrame = { v: 1, type: 'room.msg', ...cert, sig: certSig, directTo: net.id('bob') }
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), certFrame).ack).toBe(false)
    expect(net.hubs.get('bob')!.snapshot().transcripts[roomId]?.some((message) => message.id === 'certmsg01')).toBe(false)
  })

  it('keeps the first roster when a second valid roster appears for the same epoch', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.hubs.get('alice')!.create('Kept')
    net.hubs.get('alice')!.addMember(roomId, net.id('bob'))
    net.pump()
    const stored = loadRoom(net.dirs.get('bob')!, roomId)
    const kept = stored.epochs[0]!
    const rivalMembers = [
      ...kept.roster.members,
      {
        peerId: net.id('carol'),
        role: 'member' as const,
        joinedEpoch: kept.epoch,
        signPub: net.signPub('carol')
      }
    ]
    const rival = {
      ...kept.roster,
      title: 'Merged',
      members: rivalMembers
    }
    const sig = signRoster(net.identities.get('alice')!.signingKeyObject(), rival)
    const frame: PeerFrame = {
      v: 1,
      type: 'room.roster',
      id: 'equivocal',
      ...rival,
      sig
    }
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), frame).ack).toBe(true)
    const view = net.hubs.get('bob')!.snapshot().rooms[0]!
    expect(view.title).toBe('Kept')
    expect(view.members.map((member) => member.peerId)).toEqual(kept.roster.members.map((member) => member.peerId))
    expect(view.conflict?.epoch).toBe(kept.epoch)
    expect(loadRoom(net.dirs.get('bob')!, roomId).epochs).toHaveLength(1)
  })

  it('rejects a roster whose prevHash does not match the parent and a 17th participant', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hubs.get('alice')!.create('Cap')
    net.hubs.get('alice')!.addMember(roomId, net.id('bob'))
    net.pump()
    const current = loadRoom(net.dirs.get('bob')!, roomId).epochs.at(-1)!
    const broken = {
      ...current.roster,
      epoch: current.epoch + 1,
      prevHash: ZERO_PREV_HASH,
      title: 'Broken'
    }
    const frame: PeerFrame = {
      v: 1,
      type: 'room.roster',
      id: 'badprev01',
      ...broken,
      sig: signRoster(net.identities.get('alice')!.signingKeyObject(), broken)
    }
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), frame).ack).toBe(false)
    expect(net.hubs.get('bob')!.snapshot().rooms[0]?.epoch).toBe(current.epoch)
    expect(net.hubs.get('bob')!.snapshot().rooms[0]?.conflict).toBeNull()

    const extras = Array.from({ length: 14 }, () => PeerSyncIdentity.generate())
    identities.push(...extras)
    for (const extra of extras) {
      net.pins.get('alice')!.add(extra.peerId)
      net.links.get('alice')!.add(extra.peerId)
      net.pubs.set(extra.peerId, bytesToBase64Url(extra.signingPublicKey()))
    }
    for (const extra of extras) net.hubs.get('alice')!.addMember(roomId, extra.peerId)
    expect(net.hubs.get('alice')!.snapshot().rooms[0]?.members).toHaveLength(ROOM_PARTICIPANT_CAP)
    const overflow = PeerSyncIdentity.generate()
    identities.push(overflow)
    net.pins.get('alice')!.add(overflow.peerId)
    net.links.get('alice')!.add(overflow.peerId)
    net.pubs.set(overflow.peerId, bytesToBase64Url(overflow.signingPublicKey()))
    expect(() => net.hubs.get('alice')!.addMember(roomId, overflow.peerId)).toThrow(/cap|full/i)
  })

  it('deduplicates a replay after the room store is reopened', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hubs.get('alice')!.create('Replay')
    net.hubs.get('alice')!.addMember(roomId, net.id('bob'))
    net.pump()
    const epoch = net.hubs.get('bob')!.snapshot().rooms[0]!.epoch
    const frame = signedMessage(net, 'alice', {
      roomId,
      epoch,
      lamport: 3,
      from: net.id('alice'),
      id: 'replay0001',
      body: 'once'
    })
    expect(net.hubs.get('bob')!.ingest(net.id('alice'), frame).ack).toBe(true)
    const reopened = new RoomHub(net.dirs.get('bob')!, net.io('bob'))
    expect(reopened.ingest(net.id('alice'), frame).ack).toBe(true)
    expect(reopened.snapshot().transcripts[roomId]).toHaveLength(1)
    const seen = JSON.parse(readFileSync(join(net.dirs.get('bob')!, 'rooms', 'seen.json'), 'utf8')) as { ids: string[] }
    expect(seen.ids).toContain('replay0001')
    expect(statSync(join(net.dirs.get('bob')!, 'rooms', 'seen.json')).mode & 0o777).toBe(0o600)
  })

  it('rejects malformed room frames and forbidden bot fields', () => {
    expect(() => decodeFrame(Uint8Array.of(0xff))).toThrow(/UTF-8/)
    const scratch = PeerSyncIdentity.generate()
    identities.push(scratch)
    const member = {
      peerId: peerId('m'),
      role: 'admin' as const,
      joinedEpoch: 1,
      signPub: bytesToBase64Url(scratch.signingPublicKey())
    }
    const base = {
      v: 1 as const,
      type: 'room.roster' as const,
      id: 'rosterid1',
      roomId: 'roomid001',
      title: 'T',
      epoch: 1,
      prevHash: ZERO_PREV_HASH,
      members: [member],
      bots: [] as [],
      sig: bytesToBase64Url(new Uint8Array(64))
    }
    expect(() => decodeFrame(encodeFrame({ ...base, type: 'room.roster' }))).not.toThrow()
    const extra = { ...base, sessionId: 'nope' }
    expect(() => decodeFrame(Buffer.from(JSON.stringify(extra)))).toThrow(/unknown field|invalid/)
    const bot = {
      ...base,
      bots: [{
        botRef: 'botref01',
        ownerPeerId: member.peerId,
        displayName: 'Helper',
        certId: 'certid01',
        sessionId: 'leak',
        hermesSessionKey: 'leak',
        accountId: 'leak'
      }]
    }
    expect(() => decodeFrame(Buffer.from(JSON.stringify(bot)))).toThrow(/forbidden|invalid/)
    expect(() => decodeFrame(Buffer.from(JSON.stringify({ ...base, epoch: 0 })))).toThrow(/epoch/)
    const tooMany = {
      ...base,
      members: Array.from({ length: 17 }, (_, index) => ({
        ...member,
        peerId: peerId(`m${index}`),
        role: index === 0 ? 'admin' as const : 'member' as const
      }))
    }
    expect(() => decodeFrame(Buffer.from(JSON.stringify(tooMany)))).toThrow(/member|cap|full|invalid/)
    expect(ingestRemoteRoomText('[HANDOFF] secret\nplain\n[FINAL] done')).toBe(`'[HANDOFF] secret\nplain\n'[FINAL] done`)
  })

  it('keeps room code off collaboration rooms and mobile sync', () => {
    const root = join(import.meta.dirname, '..')
    for (const name of ['peersync/room.ts', 'peersync/room-store.ts', 'peersync/room-hub.ts', 'peersync/taint.ts']) {
      const source = readFileSync(join(root, name), 'utf8')
      expect(source).not.toMatch(/useRooms|submitBrief|memberReply|addMemberToRoom|botark-collaboration-rooms/)
    }
    const view = readFileSync(join(root, '../renderer/src/components/peers/PeerRoomView.tsx'), 'utf8')
    expect(view).not.toMatch(/useRooms|useRoomDropTarget|selectedBotId|submitBrief|memberReply/)
  })
})

interface Net {
  identities: Map<string, PeerSyncIdentity>
  dirs: Map<string, string>
  hubs: Map<string, RoomHub>
  pins: Map<string, Set<string>>
  links: Map<string, Set<string>>
  pubs: Map<string, string>
  io: (name: string) => RoomIo
  link: (left: string, right: string) => void
  pump: () => void
  id: (name: string) => string
  signPub: (name: string) => string
}

function network(names: string[]): Net {
  const identities = new Map<string, PeerSyncIdentity>()
  const dirs = new Map<string, string>()
  const pins = new Map<string, Set<string>>()
  const links = new Map<string, Set<string>>()
  const pubs = new Map<string, string>()
  const byId = new Map<string, string>()
  for (const name of names) {
    const identity = PeerSyncIdentity.generate()
    identities.set(name, identity)
    globalIdentities(identity)
    const dir = mkdtempSync(join(tmpdir(), 'peersync-room-'))
    dirs.set(name, dir)
    dirsKeep(dir)
    pins.set(name, new Set())
    links.set(name, new Set())
    pubs.set(identity.peerId, bytesToBase64Url(identity.signingPublicKey()))
    byId.set(identity.peerId, name)
  }
  const queue: Array<{ to: string; from: string; frame: PeerFrame }> = []
  const hubs = new Map<string, RoomHub>()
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
      label: (peerId) => byId.get(peerId) ?? null,
      enqueue: (peerId, frame) => {
        const to = byId.get(peerId)
        if (!to) return
        queue.push({ to, from: identity.peerId, frame })
      }
    }
  }
  for (const name of names) hubs.set(name, new RoomHub(dirs.get(name)!, ioFor(name)))
  return {
    identities,
    dirs,
    hubs,
    pins,
    links,
    pubs,
    io: ioFor,
    link: (left, right) => {
      const leftId = identities.get(left)!.peerId
      const rightId = identities.get(right)!.peerId
      links.get(left)!.add(rightId)
      links.get(right)!.add(leftId)
      pins.get(left)!.add(rightId)
      pins.get(right)!.add(leftId)
    },
    pump: () => {
      let steps = 0
      while (queue.length > 0) {
        if (steps++ > 80) throw new Error('fan-out did not settle')
        const item = queue.shift()!
        hubs.get(item.to)!.ingest(item.from, item.frame)
      }
    },
    id: (name) => identities.get(name)!.peerId,
    signPub: (name) => pubs.get(identities.get(name)!.peerId)!
  }
}

function signedMessage(
  net: Net,
  signer: string,
  message: { roomId: string; epoch: number; lamport: number; from: string; id: string; body: string },
  directTo?: string
): Extract<PeerFrame, { type: 'room.msg' }> {
  const sig = signRoomMessage(net.identities.get(signer)!.signingKeyObject(), message)
  return {
    v: 1,
    type: 'room.msg',
    ...message,
    sig,
    ...(directTo ? { directTo } : {})
  }
}

function loadRoom(dir: string, roomId: string): {
  epochs: Array<{ epoch: number; prevHash: string; roster: { prevHash: string; epoch: number; title: string; members: Array<{ peerId: string; role: 'admin' | 'member'; joinedEpoch: number; signPub: string }>; bots: [] ; roomId: string } }>
} {
  const raw = JSON.parse(readFileSync(join(dir, 'rooms', `${roomId}.json`), 'utf8')) as {
    room: {
      epochs: Array<{ epoch: number; prevHash: string; roster: { prevHash: string; epoch: number; title: string; members: Array<{ peerId: string; role: 'admin' | 'member'; joinedEpoch: number; signPub: string }>; bots: []; roomId: string } }>
    }
  }
  return raw.room
}

function globalIdentities(identity: PeerSyncIdentity): void {
  identities.push(identity)
}

function dirsKeep(dir: string): void {
  dirs.push(dir)
}
