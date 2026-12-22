/**
 * Regressions found while reviewing PR 3b: frames that can never be accepted
 * yet hold up everything behind them, certificates that never reach a member,
 * and admin handoffs that strand one.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { signBotCert, type BotCert } from './bot-cert'
import { BotCertStore, MAX_REMOTE_CERTS_PER_OWNER, type IssuedBot } from './bot-cert-store'
import type { PeerFrame } from './envelope'
import { PeerFiles, type OutboxItem } from './files'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { bytesToBase64Url } from './keys'
import { OutboundApprovalGate } from './outbound-approval'
import { signBotRoomMessage, type RoomRoster } from './room'
import { RoomHub, type RoomIngest, type RoomIo } from './room-hub'
import { PeerSyncService } from './service'

const NOW = 1_700_000_000_000
const scratch: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of scratch.splice(0).reverse()) await cleanup()
})

describe('PR 3b outbox lanes', () => {
  const peer = 'p'.repeat(43)
  const row = (id: string, type: string, roomId: string, epoch?: number, extra: object = {}): OutboxItem => ({
    id,
    peerId: peer,
    body: JSON.stringify({ v: 1, type, id, roomId, ...(epoch ? { epoch } : {}), ...extra }),
    createdAt: 1,
    channel: type === 'room.roster' ? 'room-roster' : 'room'
  })
  const files = () => new PeerFiles(tempDir())

  it('lets a DM and another room past a roster the peer keeps refusing, but not the same room', () => {
    const box = files()
    box.enqueue(row('roster06', 'room.roster', 'roomroom01', 6))
    box.enqueue(row('message6', 'room.msg', 'roomroom01', 6))
    box.enqueue({ id: 'dmbehind1', peerId: peer, body: 'hi', createdAt: 1 })
    box.enqueue(row('otherroom', 'room.msg', 'roomroom02', 1))
    expect(drain(box, peer, ['roster06'], 4)).toEqual(['roster06', 'dmbehind1', 'otherroom', 'roster06'])
    expect(box.listOutbox().map((item) => item.id)).toEqual(['roster06', 'message6'])
    box.acknowledge(peer, 'roster06')
    expect(box.nextOutbox(peer)?.id).toBe('message6')
  })

  it('lets a certificate past the bot message that is waiting for it', () => {
    const box = files()
    box.enqueue(row('botmsg001', 'room.msg', 'roomroom01', 2, { certId: 'certcert1', hop: 1 }))
    box.enqueue(row('certcert1', 'bot.cert', 'roomroom01'))
    expect(drain(box, peer, ['botmsg001'], 2)).toEqual(['botmsg001', 'certcert1'])
  })

  it('keeps DMs in order when an ack is late', () => {
    const box = files()
    box.enqueue({ id: 'dmfirst01', peerId: peer, body: '1', createdAt: 1 })
    box.enqueue({ id: 'dmsecond1', peerId: peer, body: '2', createdAt: 1 })
    expect(drain(box, peer, ['dmfirst01'], 3)).toEqual(['dmfirst01', 'dmfirst01', 'dmfirst01'])
  })
})

describe('PR 3b certificates', () => {
  it('gives a member who joins later the certificates of bots already in the room', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.room('alice', ['bob'])
    const bot = net.bot('alice', roomId)
    net.hub('alice').addMember(roomId, net.id('carol'))
    net.pump()
    const reply = net.reply('alice', roomId, bot, 1)
    net.pump()
    expect(net.last('carol', reply)).toBe('applied')
  })

  it('does not let another member replace a certificate by reusing its id', () => {
    const net = network(['alice', 'bob', 'mallory'])
    net.link('alice', 'bob')
    net.link('alice', 'mallory')
    const roomId = net.room('alice', ['bob', 'mallory'])
    const bot = net.bot('alice', roomId)
    const victim = net.bot('bob', roomId, 'alice')
    const forged: BotCert = { ...bot.cert, certId: victim.cert.certId, ownerPeerId: net.id('mallory') }
    const outcome = net.hub('alice').ingest(net.id('mallory'), certFrame(forged, signBotCert(net.key('mallory'), forged)))
    expect(outcome.disposition).toBe('permanent')
    expect(net.store('alice').getPublic(victim.cert.certId)?.cert.ownerPeerId).toBe(net.id('bob'))
  })

  it('makes room for a new certificate by dropping ones no longer on the roster', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.room('alice', ['bob'])
    for (let index = 0; index < MAX_REMOTE_CERTS_PER_OWNER + 2; index += 1) {
      const bot = net.bot('alice', roomId)
      const reply = net.reply('alice', roomId, bot, 1)
      net.pump()
      expect(net.last('bob', reply)).toBe('applied')
      net.hub('alice').revokeBotCert(roomId, bot.cert.certId)
      net.pump()
    }
  })

  it('refuses to admit more bots for one owner than members can store', () => {
    const net = network(['alice'])
    const roomId = net.room('alice', [])
    for (let index = 0; index < MAX_REMOTE_CERTS_PER_OWNER; index += 1) net.bot('alice', roomId)
    expect(() => net.bot('alice', roomId)).toThrow(/bots/)
  })

  it('refuses a bot message from an owner who is no longer in the room', () => {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    const roomId = net.room('alice', ['bob', 'carol'])
    const bot = net.bot('bob', roomId, 'alice')
    const epoch = net.view('alice').epoch
    net.hub('bob').leave(roomId)
    net.pump()
    const message = {
      roomId, epoch, lamport: 5, from: net.id('bob'), id: 'ghostmsg1', body: 'still here', certId: bot.cert.certId, hop: 1
    }
    const frame: PeerFrame = {
      v: 1, type: 'room.msg', ...message, sig: signBotRoomMessage(net.store('bob').signingKey(bot.cert.certId)!, message)
    }
    expect(net.hub('alice').ingest(net.id('bob'), frame).disposition).toBe('permanent')
  })

  it('stops sending bot frames that no receiver can accept any more', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.room('alice', ['bob'])
    const bot = net.bot('alice', roomId)
    const frame = certFrame(bot.cert, bot.sig)
    expect(net.hub('alice').botFrameLive(frame)).toBe(true)
    net.clock.now = bot.cert.exp
    expect(net.hub('alice').botFrameLive(frame)).toBe(false)
    net.clock.now = NOW
    net.hub('alice').revokeBotCert(roomId, bot.cert.certId)
    expect(net.hub('alice').botFrameLive(frame)).toBe(false)
  })
})

describe('PR 3b hop limit and prompt', () => {
  it('counts hops since the last human message, across a restart', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.room('alice', ['bob'])
    const bot = net.bot('alice', roomId)
    for (let hop = 1; hop <= 3; hop += 1) net.reply('alice', roomId, bot, hop)
    expect(net.hub('alice').nextBotHop(roomId)).toBe(4)
    net.pump()
    net.hub('bob').send(roomId, 'a person speaks')
    net.pump()
    expect(net.hub('alice').nextBotHop(roomId)).toBe(1)
    net.hub('alice').flush()
    expect(new RoomHub(net.dir('alice'), net.io('alice')).nextBotHop(roomId)).toBe(1)
  })

  it('bounds the transcript that goes into one prompt and keeps the newest text', () => {
    const net = network(['alice'])
    const roomId = net.room('alice', [])
    for (let index = 0; index < 300; index += 1) net.hub('alice').send(roomId, `${index}:${'x'.repeat(1000)}`)
    const prompt = net.hub('alice').promptMessages(roomId)
    const bytes = prompt.reduce((sum, message) => sum + Buffer.byteLength(message.body, 'utf8'), 0)
    expect(bytes).toBeLessThanOrEqual(64 * 1024)
    expect(prompt.at(-1)?.body.startsWith('299:')).toBe(true)
  })

  it('applies the hop limit when several approvals are waiting', async () => {
    const service = open({ completeIsolated: async () => 'ok' })
    const roomId = service.createRoom('Solo').roomId
    const { certId } = service.attachBot(roomId, 'Helper', 'gemini-a')
    for (let index = 0; index < 4; index += 1) await service.dispatchBot(roomId, certId)
    const waiting = service.getState().botApprovals
    expect(waiting).toHaveLength(4)
    for (const approval of waiting.slice(0, 3)) service.approveBot(approval)
    expect(() => service.approveBot(waiting[3]!)).toThrow(/hop/)
    expect(service.getState().botApprovals).toHaveLength(1)
    service.sendRoom(roomId, 'go on')
    service.approveBot(waiting[3]!)
    expect(service.getState().botApprovals).toEqual([])
  })

  it('forgets a reply once it is denied, used, or expired', () => {
    let now = 0
    const gate = new OutboundApprovalGate(() => now, 10)
    const make = () => gate.create({ roomId: 'roomid001', rosterEpoch: 1, certId: 'certid001', displayName: 'H', body: 'b', hop: 1 })
    gate.deny(make().approvalId)
    gate.take(make())
    make()
    now = 10
    gate.list()
    expect(gate.size).toBe(0)
  })
})

describe('admin handoff', () => {
  it('lets the new admin deliver the handoff the old admin could not', () => {
    const { net, next, late, roomId } = handoff()
    net.drop = (from, to) => from === 'alice' && to === late
    net.hub('alice').leave(roomId)
    net.pump()
    expect(net.view(late).epoch).toBe(net.view(next).epoch)
    net.hub(next).rename(roomId, 'After')
    net.pump()
    expect(net.view(late).title).toBe('After')
  })

  it('retries, and does not ack away, a new admin roster that arrives before the handoff', () => {
    const { net, next, late, roomId } = handoff()
    net.drop = (_from, to) => to === late
    net.hub('alice').leave(roomId)
    net.pump()
    net.hub(next).rename(roomId, 'After')
    net.pump()
    const [handed, renamed] = epochsOf(net.dir(next), roomId).slice(-2)
    const early = rosterFrame(renamed!, 'renamed01')
    expect(net.hub(late).ingest(net.id(next), early).disposition).toBe('retry')
    expect(net.hub(late).ingest(net.id(next), rosterFrame(handed!, 'handoff01')).disposition).toBe('applied')
    expect(net.hub(late).ingest(net.id(next), early).disposition).toBe('applied')
    expect(net.view(late).title).toBe('After')
  })

  it('still refuses a handoff the old admin did not sign', () => {
    const { net, next, late, roomId } = handoff()
    net.drop = (_from, to) => to === late
    net.hub('alice').leave(roomId)
    net.pump()
    const handed = epochsOf(net.dir(next), roomId).at(-1)!
    const forged = { ...handed, roster: { ...handed.roster, title: 'Mine now' } }
    expect(net.hub(late).ingest(net.id(next), rosterFrame(forged, 'forged001')).disposition).toBe('permanent')
  })

  function handoff() {
    const net = network(['alice', 'bob', 'carol'])
    net.link('alice', 'bob')
    net.link('alice', 'carol')
    net.link('bob', 'carol')
    const roomId = net.room('alice', ['bob', 'carol'])
    const [next, late] = net.id('bob') < net.id('carol') ? ['bob', 'carol'] : ['carol', 'bob']
    return { net, roomId, next: next!, late: late! }
  }
})

/** Send up to `limit` frames the way the pump does. `refused` ids never get an ack. */
function drain(box: PeerFiles, peer: string, refused: string[], limit: number): string[] {
  const sent: string[] = []
  while (sent.length < limit) {
    const next = box.nextOutbox(peer)
    if (!next) break
    sent.push(next.id)
    box.markInflight(peer, next.id)
    if (refused.includes(next.id)) box.deferInflight(peer, next.id)
    else box.acknowledge(peer, next.id)
  }
  return sent
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-3b-'))
  scratch.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function open(options: { completeIsolated: () => Promise<string> }): PeerSyncService {
  const directory = tempDir()
  const box: IdentitySecretBox = {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
  const service = new PeerSyncService({ directory, identity: PeerSyncIdentity.open(directory, box), ...options })
  scratch.push(async () => { await service.stop() })
  return service
}

function certFrame(cert: BotCert, sig: string): PeerFrame {
  return { v: 1, type: 'bot.cert', id: cert.certId, ...cert, sig }
}

interface SavedEpoch { sig: string; roster: RoomRoster }

function rosterFrame(epoch: SavedEpoch, id: string): PeerFrame {
  return { v: 1, type: 'room.roster', id, ...epoch.roster, sig: epoch.sig }
}

function epochsOf(dir: string, roomId: string): SavedEpoch[] {
  const raw = JSON.parse(readFileSync(join(dir, 'rooms', `${roomId}.json`), 'utf8')) as { room: { epochs: SavedEpoch[] } }
  return raw.room.epochs
}

function network(names: string[]) {
  const clock = { now: NOW }
  const nodes = new Map(names.map((name) => {
    const identity = PeerSyncIdentity.generate()
    scratch.push(() => identity.destroy())
    const dir = tempDir()
    return [name, { identity, dir, store: new BotCertStore(dir, { flushDelayMs: 0, now: () => clock.now }), links: new Set<string>() }]
  }))
  const node = (name: string) => nodes.get(name)!
  const pub = (name: string) => bytesToBase64Url(node(name).identity.signingPublicKey())
  const nameOf = (peerId: string) => names.find((name) => node(name).identity.peerId === peerId)!
  const queue: Array<{ from: string; to: string; frame: PeerFrame }> = []
  const results = new Map<string, RoomIngest['disposition']>()
  const io = (name: string): RoomIo => {
    const self = node(name)
    const linked = (peerId: string) => self.links.has(peerId)
    return {
      selfId: self.identity.peerId,
      signPub: pub(name),
      signingKey: () => self.identity.signingKeyObject(),
      now: () => clock.now,
      pinnedSignPub: (peerId) => linked(peerId) ? pub(nameOf(peerId)) : null,
      isRevoked: () => false,
      isDeliverable: linked,
      supportsRooms: linked,
      supportsBots: linked,
      lookupCert: (certId) => self.store.getPublic(certId),
      listCerts: () => self.store.listPublic(),
      saveCert: (cert, sig, ownerSignPub, keep) => self.store.saveRemote(cert, sig, ownerSignPub, keep),
      label: () => null,
      enqueue: (peerId, frame) => { queue.push({ from: name, to: nameOf(peerId), frame }) }
    }
  }
  const hubs = new Map(names.map((name) => [name, new RoomHub(node(name).dir, io(name), { flushDelayMs: 0 })]))
  const hub = (name: string) => hubs.get(name)!
  const id = (name: string) => node(name).identity.peerId
  const key = (name: string): KeyObject => node(name).identity.signingKeyObject()
  const net = {
    clock,
    hub,
    id,
    key,
    io,
    dir: (name: string) => node(name).dir,
    store: (name: string) => node(name).store,
    view: (name: string) => hub(name).snapshot().rooms[0]!,
    last: (name: string, frameId: string) => results.get(`${name}:${frameId}`),
    drop: (_from: string, _to: string): boolean => false,
    link: (left: string, right: string) => {
      node(left).links.add(id(right))
      node(right).links.add(id(left))
    },
    pump: () => {
      while (queue.length > 0) {
        const item = queue.shift()!
        if (net.drop(item.from, item.to)) continue
        results.set(`${item.to}:${item.frame.type === 'pair.accept' || item.frame.type === 'pair.revoke' || item.frame.type === 'error' || item.frame.type === 'relay.hint' ? '' : item.frame.id}`,
          hub(item.to).ingest(id(item.from), item.frame).disposition)
      }
    },
    room: (admin: string, members: string[]) => {
      const roomId = hub(admin).create('Ops')
      for (const member of members) hub(admin).addMember(roomId, id(member))
      net.pump()
      return roomId
    },
    bot: (owner: string, roomId: string, admin = owner): IssuedBot => {
      const issued = node(owner).store.issue({
        roomId, ownerPeerId: id(owner), ownerKey: key(owner), displayName: 'Helper', accountId: 'gemini-a', now: clock.now
      })
      hub(owner).publishCert(issued.cert, issued.sig)
      net.pump()
      hub(admin).admitBot(roomId, issued.botRef, issued.cert.certId)
      net.pump()
      return issued
    },
    reply: (owner: string, roomId: string, bot: IssuedBot, hop: number) => hub(owner).publishBotReply({
      roomId,
      body: 'noted',
      hop,
      cert: bot.cert,
      certSig: bot.sig,
      botKey: node(owner).store.signingKey(bot.cert.certId)!,
      approvalEpoch: hub(owner).snapshot().rooms[0]!.epoch
    })
  }
  return net
}
