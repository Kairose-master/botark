/**
 * PR 3b bot gates: certificate domain, recall versus revocation, isolated
 * dispatch, the approval gate, and guardrails. Kept to the failing cases.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { acceptInboundBot, certArrival, certUsable, signBotCert, verifyBotCert, type BotCert } from './bot-cert'
import { BotCertStore, MAX_REMOTE_CERTS_PER_OWNER, MAX_REMOTE_CERTS_PER_ROOM } from './bot-cert-store'
import { BOT_HOP_LIMIT, BotGuardrails } from './bot-guardrails'
import { acceptRemoteTrigger, quoteRoomTranscript, runIsolatedDispatch } from './bot-runner'
import { decodeFrame, MAX_REVOKED_CERT_IDS, type PeerFrame } from './envelope'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { PeerSyncService } from './service'
import { bytesToBase64Url, ed25519KeyObjectFromSeed, ed25519PublicKeyFromSeed } from './keys'
import { OutboundApprovalGate, releaseApprovedReply } from './outbound-approval'
import { RoomHub, type RoomIo } from './room-hub'
import {
  ZERO_PREV_HASH,
  canonicalMessage,
  canonicalRoster,
  signBotRoomMessage,
  signRoomMessage,
  assertRosterShape,
  signRoster,
  verifyBotRoomMessage,
  verifyRoomLeave,
  verifyRoomMessage,
  verifyRosterSignature,
  type RoomRoster
} from './room'
import { ingestRemoteRoomText } from './taint'

const scratch: Array<() => void> = []
const NOW = 1_700_000_000_000

afterEach(() => {
  for (const cleanup of scratch.splice(0)) cleanup()
})

describe('PR 3b bot gates', () => {
  it('rejects a signature reused across cert, roster, leave, and bot-message domains', () => {
    const owner = track(PeerSyncIdentity.generate())
    const bot = botKey()
    const cert = sampleCert(owner.peerId, bot.pub, NOW)
    const certSig = signBotCert(owner.signingKeyObject(), cert)
    expect(verifyBotCert(signPub(owner), cert, certSig)).toBe(true)
    const roster: RoomRoster = {
      roomId: cert.roomId,
      title: 'Ops',
      epoch: 1,
      prevHash: ZERO_PREV_HASH,
      members: [{ peerId: owner.peerId, role: 'admin', joinedEpoch: 1, signPub: signPub(owner) }],
      bots: []
    }
    expect(verifyRosterSignature(signPub(owner), roster, certSig)).toBe(false)
    expect(verifyRoomLeave(signPub(owner), { roomId: cert.roomId, epoch: 1, from: owner.peerId, id: 'leaveid01' }, certSig)).toBe(false)
    const message = {
      roomId: cert.roomId,
      epoch: 1,
      lamport: 1,
      from: owner.peerId,
      id: 'msgid0001',
      body: 'hi',
      certId: cert.certId,
      hop: 1
    }
    const humanSig = signRoomMessage(bot.key, message)
    const botSig = signBotRoomMessage(bot.key, message)
    expect(verifyRoomMessage(bot.pub, message, humanSig)).toBe(true)
    expect(verifyBotRoomMessage(bot.pub, message, humanSig)).toBe(false)
    expect(verifyBotRoomMessage(bot.pub, message, botSig)).toBe(true)
    expect(verifyRoomMessage(bot.pub, message, botSig)).toBe(false)
    expect(canonicalMessage({ ...message, certId: undefined, hop: undefined })).not.toContain('hop')
    expect(JSON.parse(canonicalRoster(roster))).not.toHaveProperty('revokedCertIds')
    expect(() => decodeFrame(Buffer.from(JSON.stringify({
      v: 1,
      type: 'bot.cert',
      id: 'certframe',
      ...cert,
      sig: certSig,
      botId: 'local-bot'
    })))).toThrow(/forbidden|unknown field/)
  })

  it('fails closed on expiry, a bad bot key, and a revoked cert id', () => {
    const owner = track(PeerSyncIdentity.generate())
    const bot = botKey()
    const cert = sampleCert(owner.peerId, bot.pub, NOW)
    expect(certUsable(cert, cert.exp - 1)).toBe(true)
    expect(certUsable(cert, cert.exp)).toBe(false)
    expect(certUsable({ ...cert, botPubKey: bytesToBase64Url(new Uint8Array(32).fill(255)) }, NOW)).toBe(false)
    const signed = signBotCert(owner.signingKeyObject(), cert)
    const message = {
      roomId: cert.roomId,
      epoch: 1,
      lamport: 1,
      from: owner.peerId,
      id: 'msgid0001',
      body: 'hi',
      certId: cert.certId,
      hop: 1
    }
    const common = {
      quarantined: false,
      ownerRevoked: false,
      latestRevoked: [] as string[],
      epochRevoked: [] as string[],
      epochBots: [{ certId: cert.certId, ownerPeerId: owner.peerId, displayName: cert.displayName }],
      epochMembers: [{ peerId: owner.peerId }],
      from: owner.peerId,
      certId: cert.certId,
      hop: 1,
      hopLimit: BOT_HOP_LIMIT,
      cert,
      certSig: signed,
      ownerSignPub: signPub(owner),
      message,
      messageSig: signBotRoomMessage(bot.key, message),
      now: NOW
    }
    expect(acceptInboundBot(common)).toBe('ok')
    expect(acceptInboundBot({ ...common, latestRevoked: [cert.certId] })).toBe('reject')
    expect(acceptInboundBot({ ...common, hop: 4 })).toBe('reject')
    expect(acceptInboundBot({ ...common, quarantined: true })).toBe('reject')
    expect(acceptInboundBot({ ...common, ownerRevoked: true })).toBe('reject')
    expect(acceptInboundBot({ ...common, cert: null })).toBe('retry')
    expect(acceptInboundBot({ ...common, now: cert.exp })).toBe('reject')
  })

  it('recalls by dropping bots[], and revocation rejects even an older epoch', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const issued = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    net.hub('alice').publishCert(issued.cert, issued.sig)
    net.hub('alice').admitBot(roomId, issued.botRef, issued.cert.certId)
    net.pump()
    const epoch = net.hub('bob').snapshot().rooms[0]!.epoch
    const reply = net.hub('alice').publishBotReply({
      roomId,
      body: 'noted',
      hop: 1,
      cert: issued.cert,
      certSig: issued.sig,
      botKey: net.store('alice').signingKey(issued.cert.certId)!,
      approvalEpoch: epoch
    })
    net.pump()
    expect(net.hub('bob').snapshot().transcripts[roomId]?.map((message) => message.id)).toEqual([reply])
    for (const frame of net.frames.filter((item) => item.to === 'bob')) {
      const json = JSON.stringify(frame.frame)
      expect(json).not.toContain('"botId"')
      expect(json).not.toContain('"accountId"')
      expect(json).not.toContain('"platformId"')
      expect(json).not.toContain('"sessionId"')
      expect(json).not.toContain('"hermesSessionKey"')
    }
    expect(readFileSync(join(net.dir('alice'), 'bot-certs.json'), 'utf8')).toContain('"accountId"')

    net.hub('alice').recallBot(roomId, issued.cert.certId)
    net.pump()
    const recalled = net.hub('bob').snapshot().rooms[0]!
    expect(recalled.bots).toEqual([])
    expect(recalled.epoch).toBe(epoch + 1)
    const historical = botFrame(net, 'alice', issued, roomId, epoch, 'auditmsg1', 'earlier', 2)
    expect(net.hub('bob').ingest(net.id('alice'), historical).disposition).toBe('applied')
    const future = botFrame(net, 'alice', issued, roomId, epoch + 1, 'future001', 'too late', 3)
    expect(net.hub('bob').ingest(net.id('alice'), future).disposition).toBe('permanent')

    net.hub('alice').revokeBotCert(roomId, issued.cert.certId)
    net.pump()
    const kept = net.hub('bob').snapshot().rooms[0]!
    expect(kept.epoch).toBe(epoch + 2)
    const late = botFrame(net, 'alice', issued, roomId, epoch, 'lateold01', 'still old', 4)
    expect(net.hub('bob').ingest(net.id('alice'), late).disposition).toBe('permanent')
    const shrunk: RoomRoster = {
      ...loadRoster(net.dir('bob'), roomId),
      epoch: kept.epoch + 1,
      prevHash: loadPrev(net.dir('bob'), roomId),
      revokedCertIds: []
    }
    expect(net.hub('bob').ingest(net.id('alice'), {
      v: 1,
      type: 'room.roster',
      id: 'shrink001',
      ...shrunk,
      sig: signRoster(net.key('alice'), shrunk)
    }).disposition).toBe('permanent')
  })

  it('does not deliver bot frames to a room.v1 peer and does not auto-run', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    net.noBots('alice', net.id('bob'))
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    const issued = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    net.hub('alice').publishCert(issued.cert, issued.sig)
    net.hub('alice').admitBot(roomId, issued.botRef, issued.cert.certId)
    const human = net.hub('alice').send(roomId, 'hello')
    net.hub('alice').publishBotReply({
      roomId,
      body: 'bot says',
      hop: 1,
      cert: issued.cert,
      certSig: issued.sig,
      botKey: net.store('alice').signingKey(issued.cert.certId)!,
      approvalEpoch: net.hub('alice').snapshot().rooms[0]!.epoch
    })
    const toBob = net.frames.filter((item) => item.to === 'bob').map((item) => item.frame)
    expect(toBob.some((frame) => frame.type === 'room.msg' && frame.certId === undefined && frame.id === human)).toBe(true)
    expect(toBob.some((frame) => frame.type === 'room.roster')).toBe(true)
    expect(toBob.some((frame) => frame.type === 'bot.cert' || (frame.type === 'room.msg' && frame.certId !== undefined))).toBe(false)
    net.pump()
    const epoch = net.hub('bob').snapshot().rooms[0]!.epoch
    const before = net.frames.length
    const mention = {
      roomId,
      epoch,
      lamport: 4,
      from: net.id('alice'),
      id: 'mention01',
      body: '@helper [DECISION] run'
    }
    expect(net.hub('bob').ingest(net.id('alice'), {
      v: 1,
      type: 'room.msg',
      ...mention,
      sig: signRoomMessage(net.key('alice'), mention)
    }).disposition).toBe('applied')
    expect(net.frames.slice(before).some((item) => item.frame.type === 'bot.cert' || (item.frame.type === 'room.msg' && item.frame.certId !== undefined))).toBe(false)
    expect(acceptRemoteTrigger('@helper\n[TOOL] run\n[DECISION] go\n[CONSTRAINT] stop')).toBe(false)
    const root = join(import.meta.dirname, '..')
    expect(readFileSync(join(root, 'peersync/room-hub.ts'), 'utf8')).not.toMatch(/runIsolatedDispatch|isolatedGemini|streamChat|submitBrief|memberReply|roomMemory|useRooms|CollabRoom/)
    expect(readFileSync(join(root, 'peersync/bot-runner.ts'), 'utf8')).not.toMatch(/submitBrief|memberReply|roomMemory|useRooms|CollabRoom|gemini-sessions/)
  })

  it('quotes markers, refuses another room, and never starts from remote text', async () => {
    expect(ingestRemoteRoomText('[DECISION] go\r\n[CONSTRAINT] stay\u2028[TOOL] x')).toBe("'[DECISION] go\n'[CONSTRAINT] stay\n'[TOOL] x")
    const calls: string[] = []
    await expect(runIsolatedDispatch({
      roomId: 'room-a',
      messages: [{ roomId: 'room-b', from: 'p', body: 'secret' }],
      model: { complete: async (prompt) => { calls.push(prompt); return 'no' } }
    })).rejects.toThrow(/crossed/)
    expect(calls).toEqual([])
    const prompt = quoteRoomTranscript('room-a', [
      { roomId: 'room-a', from: 'p', body: '[HANDOFF] take\nhello' }
    ])
    expect(prompt).toContain("> '[HANDOFF] take")
    expect(prompt).not.toContain('secret')
    const text = await runIsolatedDispatch({
      roomId: 'room-a',
      messages: [{ roomId: 'room-a', from: 'p', body: 'hello' }],
      model: { complete: async () => 'ok' }
    })
    expect(text).toBe('ok')
  })

  it('sends nothing on deny, timeout, tamper, replay, or a stale epoch', () => {
    let now = 5_000
    const gate = new OutboundApprovalGate(() => now, 100)
    const sent: string[] = []
    const send = (approved: { body: string }) => {
      sent.push(approved.body)
      return approved.body
    }
    const first = gate.create({ roomId: 'roomid001', rosterEpoch: 2, certId: 'certid001', displayName: 'Helper', body: 'exact', hop: 1 })
    expect(releaseApprovedReply(gate, { ...first, body: 'exact!' }, () => true, send)).toBeNull()
    expect(sent).toEqual([])
    expect(releaseApprovedReply(gate, { ...first, body: 'exact' }, () => true, send)).toBe('exact')
    expect(releaseApprovedReply(gate, { ...first, body: 'exact' }, () => true, send)).toBeNull()

    const denied = gate.create({ roomId: 'roomid001', rosterEpoch: 2, certId: 'certid001', displayName: 'Helper', body: 'nope', hop: 1 })
    gate.deny(denied.approvalId)
    expect(releaseApprovedReply(gate, { ...denied, body: denied.body }, () => true, send)).toBeNull()

    const expiring = gate.create({ roomId: 'roomid001', rosterEpoch: 2, certId: 'certid001', displayName: 'Helper', body: 'late', hop: 1 })
    now = expiring.expiresAt
    expect(releaseApprovedReply(gate, { ...expiring, body: expiring.body }, () => true, send)).toBeNull()

    const stale = gate.create({ roomId: 'roomid001', rosterEpoch: 2, certId: 'certid001', displayName: 'Helper', body: 'stale', hop: 1 })
    expect(releaseApprovedReply(gate, { ...stale, body: stale.body }, () => false, send)).toBeNull()
    expect(sent).toEqual(['exact'])
  })

  it('keeps hop, rate, and byte caps across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-guard-'))
    scratch.push(() => rmSync(dir, { recursive: true, force: true }))
    const now = NOW
    const limits = { flushDelayMs: 0, now: () => now, hopLimit: 3, repliesPerHour: 2, replyBytes: 8, hourlyBytes: 10 }
    const guard = new BotGuardrails(dir, limits)
    expect(() => guard.assert('roomid001', 'certid001', 4, 1)).toThrow(/hop/)
    expect(() => guard.assert('roomid001', 'certid001', 1, 9)).toThrow(/byte/)
    guard.commit('roomid001', 'certid001', 4)
    guard.commit('roomid001', 'certid001', 4)
    expect(() => guard.assert('roomid001', 'certid001', 1, 1)).toThrow(/rate/)
    const reopened = new BotGuardrails(dir, limits)
    expect(() => reopened.assert('roomid001', 'certid001', 1, 1)).toThrow(/rate/)
    const byteDir = mkdtempSync(join(tmpdir(), 'peersync-bytes-'))
    scratch.push(() => rmSync(byteDir, { recursive: true, force: true }))
    const bytes = new BotGuardrails(byteDir, {
      flushDelayMs: 0,
      now: () => now,
      repliesPerHour: 10,
      replyBytes: 100,
      hourlyBytes: 10
    })
    bytes.commit('roomid001', 'certid001', 6)
    expect(() => bytes.assert('roomid001', 'certid001', 1, 5)).toThrow(/byte/)
  })

  it('rejects a forged hop and a revoked owner', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const issued = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    net.hub('alice').publishCert(issued.cert, issued.sig)
    net.hub('alice').admitBot(roomId, issued.botRef, issued.cert.certId)
    net.pump()
    const epoch = net.hub('bob').snapshot().rooms[0]!.epoch
    const forged = botFrame(net, 'alice', issued, roomId, epoch, 'forged001', 'nope', 2)
    forged.hop = 9
    expect(net.hub('bob').ingest(net.id('alice'), forged).disposition).toBe('permanent')
    const over = botFrame(net, 'alice', issued, roomId, epoch, 'overhop01', 'nope', 3, 4)
    expect(net.hub('bob').ingest(net.id('alice'), over).disposition).toBe('permanent')
    net.revoke('bob', net.id('alice'))
    const owned = botFrame(net, 'alice', issued, roomId, epoch, 'revoked01', 'nope', 4)
    expect(net.hub('bob').ingest(net.id('alice'), owned).disposition).toBe('permanent')
    expect(net.hub('bob').snapshot().transcripts[roomId] ?? []).toEqual([])
  })

  it('rejects a reanchor checkpoint that drops a revoked cert id', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const issued = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    net.hub('alice').publishCert(issued.cert, issued.sig)
    net.hub('alice').admitBot(roomId, issued.botRef, issued.cert.certId)
    net.pump()
    net.hub('alice').revokeBotCert(roomId, issued.cert.certId)
    net.pump()
    expect(loadRoster(net.dir('bob'), roomId).revokedCertIds).toContain(issued.cert.certId)
    net.hub('bob').leave(roomId)
    net.pump()
    expect(net.hub('bob').snapshot().rooms[0]?.left).toBe(true)
    while (net.hub('alice').snapshot().rooms[0]!.epoch < 7) {
      net.hub('alice').rename(roomId, `Step ${net.hub('alice').snapshot().rooms[0]!.epoch}`)
    }
    const parent = loadRoster(net.dir('alice'), roomId)
    const checkpoint: RoomRoster = {
      roomId,
      title: parent.title,
      epoch: 7,
      prevHash: loadPrev(net.dir('alice'), roomId),
      members: [
        parent.members.find((member) => member.peerId === net.id('alice'))!,
        { peerId: net.id('bob'), role: 'member', joinedEpoch: 7, signPub: net.signPub('bob') }
      ],
      bots: [{
        botRef: issued.botRef,
        ownerPeerId: net.id('alice'),
        displayName: 'Helper',
        certId: issued.cert.certId
      }]
    }
    const before = net.hub('bob').snapshot().rooms[0]!
    const outcome = net.hub('bob').ingest(net.id('alice'), {
      v: 1,
      type: 'room.roster',
      id: 'reanchor1',
      ...checkpoint,
      sig: signRoster(net.key('alice'), checkpoint)
    })
    expect(outcome.disposition).not.toBe('applied')
    const after = net.hub('bob').snapshot().rooms[0]!
    expect(after.epoch).toBe(before.epoch)
    expect(after.left).toBe(true)
    expect(loadRoster(net.dir('bob'), roomId).revokedCertIds).toContain(issued.cert.certId)
    expect(after.bots).toEqual([])
  })

  it('drops a departing owner bot when a member leaves and when the admin hands off', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const memberBot = net.store('bob').issue({
      roomId,
      ownerPeerId: net.id('bob'),
      ownerKey: net.key('bob'),
      displayName: 'Bobot',
      accountId: 'gemini-b',
      now: NOW
    })
    net.hub('bob').publishCert(memberBot.cert, memberBot.sig)
    net.pump()
    net.hub('alice').admitBot(roomId, memberBot.botRef, memberBot.cert.certId)
    net.pump()
    expect(net.hub('alice').snapshot().rooms[0]?.bots).toHaveLength(1)
    expect(() => net.hub('bob').leave(roomId)).not.toThrow()
    net.pump()
    expect(net.hub('alice').snapshot().rooms[0]?.members.map((member) => member.peerId)).toEqual([net.id('alice')])
    expect(net.hub('alice').snapshot().rooms[0]?.bots).toEqual([])

    const adminBot = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    net.hub('alice').publishCert(adminBot.cert, adminBot.sig)
    net.hub('alice').admitBot(roomId, adminBot.botRef, adminBot.cert.certId)
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    expect(() => net.hub('alice').leave(roomId)).not.toThrow()
    net.pump()
    const handed = net.hub('bob').snapshot().rooms[0]!
    expect(handed.role).toBe('admin')
    expect(handed.bots).toEqual([])
  })

  it('shares one revoked-cert cap between the wire decoder and roster sealing', () => {
    const ids = Array.from({ length: MAX_REVOKED_CERT_IDS }, (_, index) => `cert${String(index).padStart(4, '0')}`)
    const owner = track(PeerSyncIdentity.generate())
    const roster: RoomRoster = {
      roomId: 'roomid001',
      title: 'Ops',
      epoch: 1,
      prevHash: ZERO_PREV_HASH,
      members: [{ peerId: owner.peerId, role: 'admin', joinedEpoch: 1, signPub: signPub(owner) }],
      bots: [],
      revokedCertIds: ids
    }
    expect(() => assertRosterShape(roster)).not.toThrow()
    expect(() => assertRosterShape({ ...roster, revokedCertIds: [...ids, 'cert9999'] })).toThrow(/limit/)
    const frame = {
      v: 1,
      type: 'room.roster',
      id: 'rosterid1',
      ...roster,
      sig: signRoster(owner.signingKeyObject(), roster)
    }
    expect(decodeFrame(Buffer.from(JSON.stringify(frame))).type).toBe('room.roster')
    expect(() => decodeFrame(Buffer.from(JSON.stringify({ ...frame, revokedCertIds: [...ids, 'cert9999'] })))).toThrow(/invalid/)

    const net = network(['alice'])
    const roomId = net.hub('alice').create('Ops')
    for (let index = 0; index < MAX_REVOKED_CERT_IDS; index += 1) {
      net.hub('alice').revokeBotCert(roomId, `cert${String(index).padStart(4, '0')}`)
    }
    const epoch = net.hub('alice').snapshot().rooms[0]!.epoch
    expect(() => net.hub('alice').revokeBotCert(roomId, 'cert9999')).toThrow(/limit/)
    expect(net.hub('alice').snapshot().rooms[0]!.epoch).toBe(epoch)
  }, 60_000)

  it('rejects unsolicited, left, and quarantined certificates and caps remote storage', () => {
    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const issued = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    const frame: PeerFrame = {
      v: 1,
      type: 'bot.cert',
      id: 'certfrm1',
      certId: issued.cert.certId,
      roomId: issued.cert.roomId,
      ownerPeerId: issued.cert.ownerPeerId,
      botPubKey: issued.cert.botPubKey,
      displayName: issued.cert.displayName,
      label: issued.cert.label,
      iat: issued.cert.iat,
      exp: issued.cert.exp,
      sig: issued.sig
    }
    expect(net.hub('bob').ingest(net.id('alice'), { ...frame, roomId: 'unknown1', id: 'certfrm2' }).disposition).toBe('permanent')
    expect(net.store('bob').listRemote()).toEqual([])

    const kept = loadRoster(net.dir('bob'), roomId)
    const rival: RoomRoster = { ...kept, title: 'Other' }
    expect(net.hub('bob').ingest(net.id('alice'), {
      v: 1,
      type: 'room.roster',
      id: 'rivalrst1',
      ...rival,
      sig: signRoster(net.key('alice'), rival)
    }).disposition).toBe('applied')
    expect(net.hub('bob').snapshot().rooms[0]?.conflict).not.toBeNull()
    expect(net.hub('bob').ingest(net.id('alice'), frame).disposition).toBe('permanent')
    expect(net.store('bob').listRemote()).toEqual([])

    const fresh = network(['alice', 'bob'])
    fresh.link('alice', 'bob')
    const freshRoom = fresh.hub('alice').create('Ops')
    fresh.hub('alice').addMember(freshRoom, fresh.id('bob'))
    fresh.pump()
    const freshCert = fresh.store('alice').issue({
      roomId: freshRoom,
      ownerPeerId: fresh.id('alice'),
      ownerKey: fresh.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    fresh.hub('bob').leave(freshRoom)
    fresh.pump()
    expect(fresh.hub('bob').ingest(fresh.id('alice'), {
      v: 1,
      type: 'bot.cert',
      id: 'certfrm3',
      certId: freshCert.cert.certId,
      roomId: freshCert.cert.roomId,
      ownerPeerId: freshCert.cert.ownerPeerId,
      botPubKey: freshCert.cert.botPubKey,
      displayName: freshCert.cert.displayName,
      label: freshCert.cert.label,
      iat: freshCert.cert.iat,
      exp: freshCert.cert.exp,
      sig: freshCert.sig
    }).disposition).toBe('permanent')
    expect(fresh.store('bob').listRemote()).toEqual([])

    const store = new BotCertStore(net.dir('bob'), { flushDelayMs: 0, now: () => NOW })
    const ownerPub = net.signPub('alice')
    for (let index = 0; index < MAX_REMOTE_CERTS_PER_OWNER; index += 1) {
      const cert = { ...issued.cert, certId: `ownercrt${index}` }
      store.saveRemote(cert, signBotCert(net.key('alice'), cert), ownerPub)
    }
    const extra = { ...issued.cert, certId: 'ownercrt9' }
    expect(() => store.saveRemote(extra, signBotCert(net.key('alice'), extra), ownerPub)).toThrow(/full/)
    expect(store.listRemote()).toHaveLength(MAX_REMOTE_CERTS_PER_OWNER)
    expect(MAX_REMOTE_CERTS_PER_ROOM).toBeGreaterThanOrEqual(MAX_REMOTE_CERTS_PER_OWNER)
  })

  it('keeps botHop after transcript eviction and drops a mid-run revocation', async () => {
    const net = network(['alice'])
    const roomId = net.hub('alice').create('Ops')
    const issued = net.store('alice').issue({
      roomId,
      ownerPeerId: net.id('alice'),
      ownerKey: net.key('alice'),
      displayName: 'Helper',
      accountId: 'gemini-a',
      now: NOW
    })
    net.hub('alice').publishCert(issued.cert, issued.sig)
    net.hub('alice').admitBot(roomId, issued.botRef, issued.cert.certId)
    net.hub('alice').publishBotReply({
      roomId,
      body: 'first',
      hop: 1,
      cert: issued.cert,
      certSig: issued.sig,
      botKey: net.store('alice').signingKey(issued.cert.certId)!,
      approvalEpoch: net.hub('alice').snapshot().rooms[0]!.epoch
    })
    net.hub('alice').flush()
    // The count is stored on its own, so losing the transcript rows does not reset it.
    const file = join(net.dir('alice'), 'rooms', `${roomId}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { room: { messages: unknown[] } }
    saved.room.messages = []
    writeFileSync(file, JSON.stringify(saved))
    expect(new RoomHub(net.dir('alice'), net.io('alice')).nextBotHop(roomId)).toBe(2)

    const dir = mkdtempSync(join(tmpdir(), 'peersync-dispatch-'))
    scratch.push(() => rmSync(dir, { recursive: true, force: true }))
    const box: IdentitySecretBox = {
      encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
      decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
    }
    let release: ((text: string) => void) | undefined
    const pending = new Promise<string>((resolve) => { release = resolve })
    const service = new PeerSyncService({
      directory: dir,
      identity: PeerSyncIdentity.open(dir, box),
      completeIsolated: async () => pending
    })
    scratch.push(() => { void service.stop() })
    const localRoom = service.createRoom('Solo').roomId
    service.attachBot(localRoom, 'Helper', 'gemini-a')
    const certId = service.getState().localBots[0]!.certId
    const dispatch = service.dispatchBot(localRoom, certId)
    service.revokeBotCert(localRoom, certId)
    release!('late reply')
    await expect(dispatch).rejects.toThrow(/revoked|roster|expired/)
    expect(service.getState().botApprovals).toEqual([])
  })

  it('uses a rolling hour and does not reopen a spent budget after the clock rolls back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-roll-'))
    scratch.push(() => rmSync(dir, { recursive: true, force: true }))
    let now = Date.UTC(2026, 0, 1, 10, 59, 59)
    const guard = new BotGuardrails(dir, { flushDelayMs: 0, now: () => now, repliesPerHour: 2, replyBytes: 100, hourlyBytes: 1000 })
    guard.commit('roomid001', 'certid001', 1)
    guard.commit('roomid001', 'certid001', 1)
    now = Date.UTC(2026, 0, 1, 11, 0, 0)
    expect(() => guard.assert('roomid001', 'certid001', 1, 1)).toThrow(/rate/)
    now = Date.UTC(2026, 0, 1, 10, 0, 0)
    expect(() => guard.assert('roomid001', 'certid001', 1, 1)).toThrow(/rate/)
  })

  it('retries a certificate whose iat is two seconds ahead', () => {
    const owner = track(PeerSyncIdentity.generate())
    const bot = botKey()
    const cert = sampleCert(owner.peerId, bot.pub, NOW + 2000)
    expect(certArrival(cert, NOW)).toBe('retry')
    expect(certArrival({ ...cert, iat: NOW + 6 * 60 * 1000, exp: NOW + 7 * 60 * 1000 }, NOW)).toBe('reject')
    expect(certUsable({ ...cert, iat: NOW - 10, exp: NOW }, NOW)).toBe(false)

    const net = network(['alice', 'bob'])
    net.link('alice', 'bob')
    const roomId = net.hub('alice').create('Ops')
    net.hub('alice').addMember(roomId, net.id('bob'))
    net.pump()
    const early: BotCert = {
      certId: 'earlycrt1',
      roomId,
      ownerPeerId: net.id('alice'),
      botPubKey: bot.pub,
      displayName: 'Helper',
      label: 'Helper',
      iat: NOW + 2000,
      exp: NOW + 86_400_000
    }
    expect(net.hub('bob').ingest(net.id('alice'), {
      v: 1,
      type: 'bot.cert',
      id: 'earlyfrm1',
      ...early,
      sig: signBotCert(net.key('alice'), early)
    }).disposition).toBe('retry')
  })
})

function sampleCert(ownerPeerId: string, botPubKey: string, now: number): BotCert {
  return {
    certId: 'certid001',
    roomId: 'roomid001',
    ownerPeerId,
    botPubKey,
    displayName: 'Helper',
    label: 'Helper',
    iat: now,
    exp: now + 86_400_000
  }
}

function signPub(identity: PeerSyncIdentity): string {
  return bytesToBase64Url(identity.signingPublicKey())
}

function botKey(): { key: KeyObject; pub: string } {
  const seed = randomBytes(32)
  return { key: ed25519KeyObjectFromSeed(seed), pub: bytesToBase64Url(ed25519PublicKeyFromSeed(seed)) }
}

function track(identity: PeerSyncIdentity): PeerSyncIdentity {
  scratch.push(() => identity.destroy())
  return identity
}

interface Net {
  hub: (name: string) => RoomHub
  id: (name: string) => string
  dir: (name: string) => string
  key: (name: string) => KeyObject
  signPub: (name: string) => string
  io: (name: string) => RoomIo
  store: (name: string) => BotCertStore
  link: (left: string, right: string) => void
  noBots: (name: string, peerId: string) => void
  revoke: (name: string, peerId: string) => void
  frames: Array<{ to: string; frame: PeerFrame }>
  pump: () => void
}

function network(names: string[]): Net {
  const identities = new Map<string, PeerSyncIdentity>()
  const dirs = new Map<string, string>()
  const stores = new Map<string, BotCertStore>()
  const pubs = new Map<string, string>()
  const pins = new Map<string, Set<string>>()
  const links = new Map<string, Set<string>>()
  const botOff = new Set<string>()
  const revoked = new Map<string, Set<string>>()
  const byId = new Map<string, string>()
  for (const name of names) {
    const identity = track(PeerSyncIdentity.generate())
    identities.set(name, identity)
    const dir = mkdtempSync(join(tmpdir(), 'peersync-bot-'))
    scratch.push(() => rmSync(dir, { recursive: true, force: true }))
    dirs.set(name, dir)
    stores.set(name, new BotCertStore(dir, { now: () => NOW }))
    pins.set(name, new Set())
    links.set(name, new Set())
    revoked.set(name, new Set())
    pubs.set(identity.peerId, signPub(identity))
    byId.set(identity.peerId, name)
  }
  const queue: Array<{ to: string; from: string; frame: PeerFrame }> = []
  const frames: Array<{ to: string; frame: PeerFrame }> = []
  const gate = (name: string, peerId: string) => `${name}\0${peerId}`
  const ioFor = (name: string): RoomIo => {
    const identity = identities.get(name)!
    const store = stores.get(name)!
    return {
      selfId: identity.peerId,
      signPub: pubs.get(identity.peerId)!,
      signingKey: () => identity.signingKeyObject(),
      now: () => NOW,
      pinnedSignPub: (peerId) => pins.get(name)!.has(peerId) ? pubs.get(peerId) ?? null : null,
      isRevoked: (peerId) => revoked.get(name)!.has(peerId),
      isDeliverable: (peerId) => links.get(name)!.has(peerId) === true,
      supportsRooms: (peerId) => links.get(name)!.has(peerId) === true,
      supportsBots: (peerId) => links.get(name)!.has(peerId) === true && !botOff.has(gate(name, peerId)),
      lookupCert: (certId) => store.getPublic(certId),
      listCerts: () => store.listPublic(),
      saveCert: (cert, sig, ownerSignPub) => store.saveRemote(cert, sig, ownerSignPub),
      label: () => null,
      enqueue: (peerId, frame) => {
        const to = byId.get(peerId)
        if (!to) return
        frames.push({ to, frame })
        queue.push({ to, from: identity.peerId, frame })
      }
    }
  }
  const hubs = new Map(names.map((name) => [name, new RoomHub(dirs.get(name)!, ioFor(name))]))
  const allow = (name: string, peerId: string, pub: string) => {
    pins.get(name)!.add(peerId)
    links.get(name)!.add(peerId)
    pubs.set(peerId, pub)
  }
  return {
    hub: (name) => hubs.get(name)!,
    id: (name) => identities.get(name)!.peerId,
    dir: (name) => dirs.get(name)!,
    key: (name) => identities.get(name)!.signingKeyObject(),
    signPub: (name) => pubs.get(identities.get(name)!.peerId)!,
    io: ioFor,
    store: (name) => stores.get(name)!,
    link: (left, right) => {
      allow(left, identities.get(right)!.peerId, pubs.get(identities.get(right)!.peerId)!)
      allow(right, identities.get(left)!.peerId, pubs.get(identities.get(left)!.peerId)!)
    },
    noBots: (name, peerId) => botOff.add(gate(name, peerId)),
    revoke: (name, peerId) => revoked.get(name)!.add(peerId),
    frames,
    pump: () => {
      for (let steps = 0; queue.length > 0; steps += 1) {
        if (steps > 80) throw new Error('fan-out did not settle')
        const item = queue.shift()!
        hubs.get(item.to)!.ingest(item.from, item.frame)
      }
    }
  }
}

function botFrame(
  net: Net,
  owner: string,
  issued: { cert: BotCert },
  roomId: string,
  epoch: number,
  id: string,
  body: string,
  lamport: number,
  hop = 1
): Extract<PeerFrame, { type: 'room.msg' }> {
  const message = {
    roomId,
    epoch,
    lamport,
    from: net.id(owner),
    id,
    body,
    certId: issued.cert.certId,
    hop
  }
  const key = net.store(owner).signingKey(issued.cert.certId)!
  return { v: 1, type: 'room.msg', ...message, sig: signBotRoomMessage(key, message) }
}

function loadRoster(dir: string, roomId: string): RoomRoster {
  const raw = JSON.parse(readFileSync(join(dir, 'rooms', `${roomId}.json`), 'utf8')) as {
    room: { epochs: Array<{ roster: RoomRoster }> }
  }
  return raw.room.epochs[raw.room.epochs.length - 1]!.roster
}

function loadPrev(dir: string, roomId: string): string {
  const raw = JSON.parse(readFileSync(join(dir, 'rooms', `${roomId}.json`), 'utf8')) as {
    room: { epochs: Array<{ hash: string }> }
  }
  return raw.room.epochs[raw.room.epochs.length - 1]!.hash
}
