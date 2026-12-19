import type { CollabRoom, RoomMember, RoomMessage } from '@/rooms/model'

export interface SearchableMessage {
  id: string
  text: string
  createdAt?: number
}

const lowerTextCache = new WeakMap<SearchableMessage, { text: string; lower: string }>()

function lowercaseMessageText(message: SearchableMessage): string {
  const text = message.text
  const cached = lowerTextCache.get(message)
  if (cached && cached.text === text) return cached.lower
  const lower = text.toLowerCase()
  lowerTextCache.set(message, { text, lower })
  return lower
}

/** Case-insensitive substring match against an already-lowercased query, reusing cached lowercase text. */
export function messageTextIncludes(message: SearchableMessage, wantedLower: string): boolean {
  return lowercaseMessageText(message).includes(wantedLower)
}

export function findMessageMatchIds(messages: readonly SearchableMessage[], query: string): string[] {
  const wanted = query.trim().toLowerCase()
  if (!wanted) return []
  // Older room transcripts lack timestamps. Keep those posts in transcript order.
  let timestamp = 0
  const hits = []
  for (const message of messages) {
    timestamp = message.createdAt ?? timestamp
    if (lowercaseMessageText(message).includes(wanted)) hits.push({ id: message.id, timestamp })
  }
  return hits.sort((a, b) => a.timestamp - b.timestamp).map((hit) => hit.id)
}

export function buildSearchSnippet(text: string, query: string, maxLen = 88): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (maxLen < 1) return ''
  if (flat.length <= maxLen) return flat
  const wanted = query.trim().replace(/\s+/g, ' ').toLowerCase()
  const match = Math.max(0, flat.toLowerCase().indexOf(wanted))
  // Reserve space for ellipses and give the matched phrase priority over context.
  const context = Math.max(0, Math.floor((maxLen - wanted.length - 2) / 3))
  const start = Math.max(0, Math.min(match - context, flat.length - maxLen + 1))
  const prefix = start ? '…' : ''
  const width = maxLen - prefix.length
  const suffix = start + width < flat.length ? '…' : ''
  return prefix + flat.slice(start, start + width - suffix.length).trim() + suffix
}

interface CachedRoomSender {
  author: string
  member?: string
  sender: string
  lower: string
}

interface RoomSearchHit {
  room: CollabRoom
  message: RoomMessage
  sender: string
  timestamp: number
  index: number
}

const roomMemberNamesCache = new WeakMap<readonly RoomMember[], Map<string, string>>()
const roomSenderCache = new WeakMap<RoomMessage, CachedRoomSender>()

function memberNamesByBotId(members: readonly RoomMember[]): Map<string, string> {
  let names = roomMemberNamesCache.get(members)
  if (!names) {
    names = new Map(members.map((member) => [member.botId, member.name]))
    roomMemberNamesCache.set(members, names)
  }
  return names
}

function roomMessageSender(message: RoomMessage, memberName?: string): CachedRoomSender {
  const cached = roomSenderCache.get(message)
  if (cached && cached.author === message.author && cached.member === memberName) return cached
  const sender = memberName && memberName !== message.author ? `${message.author} · ${memberName}` : message.author
  const entry: CachedRoomSender = { author: message.author, member: memberName, sender, lower: sender.toLowerCase() }
  roomSenderCache.set(message, entry)
  return entry
}

function compareRoomHits(a: RoomSearchHit, b: RoomSearchHit): number {
  return b.timestamp - a.timestamp || b.index - a.index
}

function pushTopRoomHit(top: RoomSearchHit[], hit: RoomSearchHit, limit: number): void {
  const n = top.length
  if (n >= limit && compareRoomHits(hit, top[n - 1]!) >= 0) return
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    // Insert after equal keys so cross-room ties keep their original room order.
    if (compareRoomHits(hit, top[mid]!) < 0) hi = mid
    else lo = mid + 1
  }
  top.splice(lo, 0, hit)
  if (top.length > limit) top.pop()
}

export function searchRoomMessages(rooms: readonly CollabRoom[], query: string, limit = 20) {
  const wanted = query.trim().toLowerCase()
  const top: RoomSearchHit[] = []
  if (wanted && limit > 0) {
    for (const room of rooms) {
      const names = memberNamesByBotId(room.members)
      let timestamp = room.createdAt ?? 0
      for (const [index, message] of room.messages.entries()) {
        timestamp = message.createdAt ?? timestamp
        const member = message.authorBotId ? names.get(message.authorBotId) : undefined
        const sender = roomMessageSender(message, member)
        if (sender.lower.includes(wanted) || lowercaseMessageText(message).includes(wanted)) {
          pushTopRoomHit(top, { room, message, sender: sender.sender, timestamp, index }, limit)
        }
      }
    }
  }
  return top.map(({ room, message, sender }) => ({ room, message, sender, snippet: buildSearchSnippet(message.text, wanted) }))
}
