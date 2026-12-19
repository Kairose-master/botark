/**
 * Hand-written bodies for room frames. Unknown fields are dropped.
 * `forwardedFrom.tainted` is forced true: the sender cannot clear it.
 */
import { PEER_ROOM_MEMBER_MAX, PEER_ROOM_TEXT_MAX } from '@shared/peerSync'
import { readBotList } from './roomBots'
import { readRoster, type RoomRoster } from './roster'

const PEER_ID = /^[A-Z2-7]{26}$/

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

export function readDirectTo(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > PEER_ROOM_MEMBER_MAX) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !PEER_ID.test(item) || out.includes(item)) return null
    out.push(item)
  }
  return out
}

function readForward(value: unknown): Record<string, unknown> | null {
  const rec = asRecord(value)
  if (!rec) return null
  if (rec.origin !== 'local_user' && rec.origin !== 'remote_peer') return null
  if (typeof rec.from !== 'string' || !PEER_ID.test(rec.from)) return null
  if (typeof rec.id !== 'string' || !PEER_ID.test(rec.id)) return null
  if (typeof rec.text !== 'string' || rec.text.length < 1 || rec.text.length > PEER_ROOM_TEXT_MAX) return null
  return {
    origin: rec.origin,
    tainted: true,
    from: rec.from,
    id: rec.id,
    text: rec.text
  }
}

export function cleanRoomBody(type: string, body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body)
  if (!rec) return null
  const directTo = readDirectTo(rec.directTo)
  if (!directTo) return null
  if (type === 'room.msg') {
    if (typeof rec.text !== 'string' || rec.text.length < 1 || rec.text.length > PEER_ROOM_TEXT_MAX) return null
    const cleaned: Record<string, unknown> = { text: rec.text, directTo }
    if (rec.replyTo !== undefined) {
      if (typeof rec.replyTo !== 'string' || !PEER_ID.test(rec.replyTo)) return null
      cleaned.replyTo = rec.replyTo
    }
    if (rec.forwardedFrom !== undefined) {
      const forwarded = readForward(rec.forwardedFrom)
      if (!forwarded) return null
      cleaned.forwardedFrom = forwarded
    }
    return cleaned
  }
  if (type === 'room.roster') {
    const roster = readRoster(rec.roster)
    if (!roster) return null
    return { roster, directTo }
  }
  if (type === 'room.propose') {
    if (typeof rec.peerId !== 'string' || !PEER_ID.test(rec.peerId)) return null
    return { peerId: rec.peerId, directTo }
  }
  if (type === 'room.leave') {
    const cleaned: Record<string, unknown> = { directTo }
    if (rec.successor !== undefined) {
      if (typeof rec.successor !== 'string' || !PEER_ID.test(rec.successor)) return null
      cleaned.successor = rec.successor
    }
    return cleaned
  }
  if (type === 'room.bots_update') {
    if (typeof rec.ownerPeerId !== 'string') return null
    const bots = readBotList(rec.bots, rec.ownerPeerId)
    if (!bots) return null
    return { ownerPeerId: rec.ownerPeerId, bots, directTo }
  }
  if (type === 'room.bot_message') {
    if (typeof rec.text !== 'string' || rec.text.length < 1 || rec.text.length > PEER_ROOM_TEXT_MAX) return null
    if (typeof rec.ownerName !== 'string' || typeof rec.botId !== 'string') return null
    if (typeof rec.botName !== 'string' || typeof rec.botPlatform !== 'string') return null
    const sample = readBotList([{
      ownerPeerId: rec.ownerPeerId,
      ownerName: rec.ownerName,
      botId: rec.botId,
      botName: rec.botName,
      platform: rec.botPlatform,
      avatar: rec.avatar,
      mode: 'mention'
    }], typeof rec.ownerPeerId === 'string' ? rec.ownerPeerId : '')
    if (!sample || sample.length !== 1) return null
    const bot = sample[0]!
    const cleaned: Record<string, unknown> = {
      ownerPeerId: bot.ownerPeerId,
      ownerName: bot.ownerName,
      botId: bot.botId,
      botName: bot.botName,
      botPlatform: bot.platform,
      text: rec.text,
      directTo
    }
    if (bot.avatar) cleaned.avatar = bot.avatar
    if (rec.replyToId !== undefined) {
      if (typeof rec.replyToId !== 'string' || !PEER_ID.test(rec.replyToId)) return null
      cleaned.replyToId = rec.replyToId
    }
    return cleaned
  }
  if (type === 'room.sync') {
    if (rec.haveEpoch !== null && (typeof rec.haveEpoch !== 'number' || !Number.isSafeInteger(rec.haveEpoch) || rec.haveEpoch < 0)) {
      return null
    }
    const cleaned: Record<string, unknown> = { haveEpoch: rec.haveEpoch, directTo }
    if (rec.rosters !== undefined) {
      if (!Array.isArray(rec.rosters) || rec.rosters.length > 32) return null
      const rosters: RoomRoster[] = []
      for (const item of rec.rosters) {
        const roster = readRoster(item)
        if (!roster) return null
        rosters.push(roster)
      }
      cleaned.rosters = rosters
    }
    return cleaned
  }
  return null
}
