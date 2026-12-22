import type { PersistStorage } from 'zustand/middleware'
import type { CollabRoom, RoomMessage } from './model'
import { compactRoomMemory, MAX_MEMORY_MAX_CHARS, type RoomMemory } from './roomMemory'

interface StorageLike {
  readonly length?: number
  key?: (index: number) => string | null
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export interface RoomPersistedState {
  rooms: CollabRoom[]
}

interface WrittenRoomShard {
  /** The room metadata reference mirrored in the manifest envelope. */
  room: CollabRoom
  /** The exact message array reference whose content was written to the room shard. */
  messages: RoomMessage[]
  /** Number of persisted messages, mirrored in the envelope manifest. */
  count: number
  /** Number of leading messages dropped by quota compaction (used to rebase cursors). */
  trimmed?: number
}

/**
 * Adjusts `members[].cursor` and `memory.coveredCount` after `trimmedCount`
 * leading messages are dropped from a room's transcript shard so persisted
 * cursors keep pointing at the same logical unseen messages.
 */
export function rebaseRoomAfterFrontTrim(room: CollabRoom, trimmedCount: number, retainedCount?: number): CollabRoom {
  if (trimmedCount <= 0) return room
  const members = Array.isArray(room.members)
    ? room.members.map((m) => {
        if (!m || typeof m !== 'object') return m
        const raw = typeof m.cursor === 'number' && Number.isFinite(m.cursor) ? m.cursor : 0
        const rebased = Math.max(0, raw - trimmedCount)
        const cursor = retainedCount !== undefined ? Math.min(rebased, retainedCount) : rebased
        return cursor === m.cursor ? m : { ...m, cursor }
      })
    : room.members
  const memory = room.memory && typeof room.memory === 'object'
    ? {
        ...room.memory,
        coveredCount: Math.min(
          retainedCount ?? Number.MAX_SAFE_INTEGER,
          Math.max(0, (typeof room.memory.coveredCount === 'number' && Number.isFinite(room.memory.coveredCount) ? room.memory.coveredCount : 0) - trimmedCount)
        )
      }
    : room.memory
  return { ...room, members, ...(memory ? { memory } : {}) }
}

const QUOTA_FALLBACK_BYTES = 4 * 1024 * 1024
const OMITTED_BODY = '[Message body omitted from local history]'

const ROOM_COMPACTION_LIMITS = [
  { count: Infinity, text: 64 * 1024, bytes: QUOTA_FALLBACK_BYTES, memory: MAX_MEMORY_MAX_CHARS },
  { count: 200, text: 16 * 1024, bytes: QUOTA_FALLBACK_BYTES, memory: 12_000 },
  { count: 60, text: 4 * 1024, bytes: QUOTA_FALLBACK_BYTES / 2, memory: 6_000 },
  { count: 20, text: 1024, bytes: QUOTA_FALLBACK_BYTES / 4, memory: 3_000 },
  { count: 5, text: 256, bytes: 256 * 1024, memory: 1_500 },
  { count: 0, text: 0, bytes: 64 * 1024, memory: 512 },
  { count: 0, text: 0, bytes: 64 * 1024, memory: 0 }
]

type CompactionLimit = (typeof ROOM_COMPACTION_LIMITS)[number]

function isQuotaError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'QuotaExceededError' || error.message.includes('QuotaExceededError'))
}

export function roomShardKey(name: string, roomId: string): string {
  return `${name}:room:${encodeURIComponent(roomId)}`
}

function isShardedRoom(room: CollabRoom): boolean {
  return Boolean(
    room &&
    typeof room === 'object' &&
    typeof room.id === 'string' &&
    typeof (room as { toJSON?: unknown }).toJSON !== 'function'
  )
}

function compactRoomMessage(message: RoomMessage, limit: CompactionLimit): RoomMessage {
  const rawText = typeof message.text === 'string' ? message.text : ''
  return {
    ...message,
    text: rawText.length > limit.text ? `${OMITTED_BODY}\n${rawText.slice(0, limit.text)}` : rawText,
    media: message.media?.filter((part) => !/^data:/i.test(part.path))
  }
}

function createRoomSerializer() {
  const messageJson = new WeakMap<RoomMessage, string>()
  const compactedMessageJson = new WeakMap<RoomMessage, string[]>()
  const messagesJson = new WeakMap<RoomMessage[], string>()
  const sliceJson = new WeakMap<object, string>()
  const compactedMemoryJson = new WeakMap<RoomMemory, Map<number, string | undefined>>()

  const serializeMessage = (message: RoomMessage): string => {
    if (message !== null && typeof message === 'object') {
      const cached = messageJson.get(message)
      if (cached !== undefined) return cached
    }
    const json = JSON.stringify(message)
    if (message !== null && typeof message === 'object' && json !== undefined) messageJson.set(message, json)
    return json
  }

  const serializeCompactedMessage = (message: RoomMessage, limit: CompactionLimit, tier: number): string => {
    if (message === null || typeof message !== 'object') return JSON.stringify(message)
    let tiers = compactedMessageJson.get(message)
    const cached = tiers?.[tier]
    if (cached !== undefined) return cached
    const json = JSON.stringify(compactRoomMessage(message, limit))
    if (!tiers) compactedMessageJson.set(message, (tiers = []))
    tiers[tier] = json
    return json
  }

  const serializeSlice = (slice: unknown): string | undefined => {
    if (slice !== null && typeof slice === 'object') {
      const hit = sliceJson.get(slice)
      if (hit !== undefined) return hit
    }
    const json = JSON.stringify(slice)
    if (slice !== null && typeof slice === 'object' && json !== undefined) sliceJson.set(slice, json)
    return json
  }

  const serializeMessages = (list: RoomMessage[]): string => {
    let arr = messagesJson.get(list)
    if (arr === undefined) {
      arr = `[${list.map(serializeMessage).join(',')}]`
      messagesJson.set(list, arr)
    }
    return arr
  }

  const serializeCompactedMessages = (list: RoomMessage[], tier: number): { json: string; count: number; bytes: number } => {
    const limit = ROOM_COMPACTION_LIMITS[tier]!
    if (limit.count <= 0) return { json: '[]', count: 0, bytes: limit.bytes }
    const recent = list.length > limit.count ? list.slice(-limit.count) : list
    return {
      json: `[${recent.map((m) => serializeCompactedMessage(m, limit, tier)).join(',')}]`,
      count: recent.length,
      bytes: limit.bytes
    }
  }

  const serializeMemorySlice = (raw: unknown, memoryCap: number): string | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return serializeSlice(raw)
    if (memoryCap >= MAX_MEMORY_MAX_CHARS) return serializeSlice(raw)
    if (memoryCap <= 0) return undefined
    const memory = raw as RoomMemory
    let byCap = compactedMemoryJson.get(memory)
    if (byCap?.has(memoryCap)) return byCap.get(memoryCap)
    const compacted = compactRoomMemory(memory, memoryCap)
    const json = JSON.stringify(compacted)
    if (!byCap) compactedMemoryJson.set(memory, (byCap = new Map()))
    byCap.set(memoryCap, json)
    return json
  }

  /** Room metadata with `messages` emptied; message bodies live in `${name}:room:${id}`. */
  const serializeRoomStub = (room: CollabRoom, memoryCap = MAX_MEMORY_MAX_CHARS): string => {
    const parts: string[] = []
    let hasMessages = false
    const record = room as unknown as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key === 'messages') {
        hasMessages = true
        parts.push('"messages":[]')
        continue
      }
      if (key === 'memory') {
        const encodedMemory = serializeMemorySlice(record[key], memoryCap)
        if (encodedMemory !== undefined) parts.push(`"memory":${encodedMemory}`)
        continue
      }
      const encoded = serializeSlice(record[key])
      if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`)
    }
    if (!hasMessages) parts.push('"messages":[]')
    return `{${parts.join(',')}}`
  }

  const serializeEnvelope = (
    value: { state: RoomPersistedState; version?: number },
    roomStubs: string[],
    roomShards: Record<string, number>
  ): string => {
    const stateJson = `{"rooms":[${roomStubs.join(',')}]}`
    const rootParts: string[] = []
    let hasState = false
    for (const key of Object.keys(value) as Array<keyof typeof value>) {
      const v = value[key]
      if (v === undefined) continue
      if (key === 'state') {
        hasState = true
        rootParts.push(`"state":${stateJson}`)
      } else {
        rootParts.push(`${JSON.stringify(key)}:${JSON.stringify(v)}`)
      }
    }
    if (!hasState) rootParts.push(`"state":${stateJson}`)
    rootParts.push(`"roomShards":${JSON.stringify(roomShards)}`)
    return `{${rootParts.join(',')}}`
  }

  return {
    serializeMessages,
    serializeCompactedMessages,
    serializeRoomStub,
    serializeEnvelope,
    compactionTiers: ROOM_COMPACTION_LIMITS.length
  }
}

/**
 * Per-room sharded collaboration room persistence.
 *
 * The main key (`botark-collaboration-rooms`) stores ordered room metadata
 * (with empty `messages` stubs) plus a `roomShards` manifest; each non-empty
 * room's transcript lives in `${name}:room:${encodeURIComponent(roomId)}`.
 * Turn completions rewrite only the active room's transcript shard instead of
 * serializing every room's history on each debounced flush, and metadata-only
 * edits (rename, pin, config) skip shard writes altogether.
 *
 * Dirty shards are written before the manifest envelope so a crash mid-flush
 * never points the manifest at unwritten transcripts. Reads remain compatible
 * with the legacy single-key format (inline `state.rooms[].messages`),
 * migrating to shards on the first write.
 */
export function createShardedRoomStorage(opts: {
  name: string
  backing: () => StorageLike | undefined
  onError?: (error: unknown) => void
  debounceMs?: number
}) {
  const { name, backing } = opts
  const onError = opts.onError ?? (() => undefined)
  const debounceMs = opts.debounceMs ?? 350
  const serializer = createRoomSerializer()
  const shardPrefix = `${name}:room:`

  const writtenShards = new Map<string, WrittenRoomShard>()
  const restoredShards = new Map<string, number>()
  const shardTierByRoom = new Map<string, number>()
  let lastBacking: StorageLike | undefined
  let lastState: RoomPersistedState | undefined
  let lastVersion: number | undefined
  let lastEnvelopeJson: string | undefined
  let pendingValue: { state: RoomPersistedState; version?: number } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let prunedOrphans = false

  const resetTracking = (): void => {
    lastState = undefined
    lastVersion = undefined
    lastEnvelopeJson = undefined
    writtenShards.clear()
    restoredShards.clear()
    shardTierByRoom.clear()
    prunedOrphans = false
  }

  const syncBacking = (store: StorageLike | undefined): void => {
    if (store === lastBacking) return
    lastBacking = store
    resetTracking()
  }

  const listShardKeys = (store: StorageLike): string[] => {
    const keys: string[] = []
    if (typeof store.length !== 'number' || typeof store.key !== 'function') return keys
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key && key.startsWith(shardPrefix)) keys.push(key)
    }
    return keys
  }

  const shardRoomId = (key: string): string => {
    const encoded = key.slice(shardPrefix.length)
    try {
      return decodeURIComponent(encoded)
    } catch {
      return encoded
    }
  }

  const writeRoomShard = (
    store: StorageLike,
    room: CollabRoom,
    messages: RoomMessage[],
    minTier = 0
  ): WrittenRoomShard => {
    const key = roomShardKey(name, room.id)
    if (messages.length === 0) {
      if (writtenShards.get(room.id)?.count || !prunedOrphans) {
        try { store.removeItem(key) } catch { /* best effort */ }
      }
      shardTierByRoom.delete(room.id)
      return { room, messages, count: 0 }
    }
    if (minTier === 0) {
      const json = serializer.serializeMessages(messages)
      try {
        store.setItem(key, json)
        shardTierByRoom.delete(room.id)
        return { room, messages, count: messages.length }
      } catch (error) {
        if (!isQuotaError(error)) throw error
      }
    }
    for (let tier = Math.max(1, minTier); tier < serializer.compactionTiers; tier++) {
      const compacted = serializer.serializeCompactedMessages(messages, tier)
      if (compacted.count === 0) {
        try { store.removeItem(key) } catch { /* best effort */ }
        shardTierByRoom.set(room.id, tier)
        return { room, messages, count: 0, trimmed: messages.length }
      }
      if (tier < serializer.compactionTiers - 1 && compacted.json.length * 2 > compacted.bytes) continue
      try {
        store.setItem(key, compacted.json)
        shardTierByRoom.set(room.id, tier)
        return { room, messages, count: compacted.count, trimmed: messages.length - compacted.count }
      } catch (error) {
        if (!isQuotaError(error)) throw error
      }
    }
    throw new DOMException('Storage is full', 'QuotaExceededError')
  }

  const writeSnapshot = (value: { state: RoomPersistedState; version?: number }): void => {
    const store = backing()
    if (!store) return
    const rooms = Array.isArray(value.state.rooms) ? value.state.rooms : []
    const entries = rooms.map((room) => {
      const sharded = isShardedRoom(room)
      return { room, sharded, inline: sharded ? undefined : JSON.stringify(room) }
    })
    const nextShards = new Map<string, WrittenRoomShard>()
    const backup = new Map<string, string | null>()
    const recordBackup = (key: string) => {
      if (!backup.has(key)) backup.set(key, store.getItem(key))
    }
    const txStore: StorageLike = {
      get length() { return store.length },
      key: (index) => store.key?.(index) ?? null,
      getItem: (key) => store.getItem(key),
      setItem: (key, value) => {
        recordBackup(key)
        store.setItem(key, value)
      },
      removeItem: (key) => {
        recordBackup(key)
        store.removeItem(key)
      }
    }
    const rollback = () => {
      for (const [key, prev] of [...backup.entries()].reverse()) {
        try {
          if (prev === null || prev === undefined) store.removeItem(key)
          else store.setItem(key, prev)
        } catch { /* best effort */ }
      }
    }

    try {
      // Phase 1: write dirty room shards before publishing the manifest envelope.
      let needsGlobalCompaction = false
      for (const entry of entries) {
        if (!entry.sharded) continue
        const { room } = entry
        const messages = Array.isArray(room.messages) ? room.messages : []
        const prev = writtenShards.get(room.id)
        if (prev && prev.room === room) {
          nextShards.set(room.id, prev)
          continue
        }
        if (prev && prev.messages === messages) {
          nextShards.set(room.id, { room, messages, count: prev.count })
          continue
        }
        try {
          nextShards.set(room.id, writeRoomShard(txStore, room, messages, shardTierByRoom.get(room.id) ?? 0))
        } catch (error) {
          if (!isQuotaError(error)) throw error
          needsGlobalCompaction = true
          break
        }
      }

      const encodeAndWriteEnvelope = (shards: Map<string, WrittenRoomShard>, globalTier = 0): void => {
        const memoryCap = ROOM_COMPACTION_LIMITS[globalTier]?.memory ?? MAX_MEMORY_MAX_CHARS
        const manifest: Record<string, number> = {}
        const stubJson: string[] = []
        for (const entry of entries) {
          if (!entry.sharded) {
            stubJson.push(entry.inline ?? 'null')
            continue
          }
          const shard = shards.get(entry.room.id)
          if (shard && shard.count > 0) manifest[entry.room.id] = shard.count
          const stubRoom = shard && (shard.trimmed ?? 0) > 0
            ? rebaseRoomAfterFrontTrim(entry.room, shard.trimmed!, shard.count)
            : entry.room
          stubJson.push(serializer.serializeRoomStub(stubRoom, memoryCap))
        }
        const envelopeJson = serializer.serializeEnvelope(value, stubJson, manifest)
        if (envelopeJson === lastEnvelopeJson && globalTier === 0) return
        txStore.setItem(name, envelopeJson)
        lastEnvelopeJson = envelopeJson
      }

      if (!needsGlobalCompaction) {
        try {
          encodeAndWriteEnvelope(nextShards)
        } catch (error) {
          if (!isQuotaError(error)) throw error
          needsGlobalCompaction = true
        }
      }

      if (needsGlobalCompaction) {
        // Origin-wide quota pressure: shrink every room's transcript shard and stub memory together.
        let committed = false
        for (let tier = 1; tier < serializer.compactionTiers && !committed; tier++) {
          try {
            const rewritten = new Map<string, WrittenRoomShard>()
            for (const entry of entries) {
              if (!entry.sharded) continue
              const messages = Array.isArray(entry.room.messages) ? entry.room.messages : []
              rewritten.set(entry.room.id, writeRoomShard(txStore, entry.room, messages, tier))
            }
            for (const key of listShardKeys(txStore)) {
              const roomId = shardRoomId(key)
              if (!rewritten.get(roomId)?.count) {
                try { txStore.removeItem(key) } catch { /* best effort */ }
              }
            }
            encodeAndWriteEnvelope(rewritten, tier)
            nextShards.clear()
            for (const [roomId, shard] of rewritten) nextShards.set(roomId, shard)
            committed = true
          } catch (error) {
            if (!isQuotaError(error)) throw error
          }
        }
        if (!committed) throw new DOMException('Storage is full', 'QuotaExceededError')
      }
    } catch (error) {
      rollback()
      shardTierByRoom.clear()
      throw error
    }

    // Phase 2: prune shards for deleted or emptied rooms (and any orphans on first flush).
    if (!prunedOrphans) {
      for (const key of listShardKeys(store)) {
        const roomId = shardRoomId(key)
        if (!nextShards.get(roomId)?.count) {
          try { store.removeItem(key) } catch { /* best effort */ }
        }
      }
      prunedOrphans = true
    } else {
      for (const [roomId, prev] of writtenShards) {
        if (!nextShards.has(roomId)) {
          if (prev.count > 0) {
            try { store.removeItem(roomShardKey(name, roomId)) } catch { /* best effort */ }
          }
          shardTierByRoom.delete(roomId)
        }
      }
    }
    writtenShards.clear()
    for (const [roomId, shard] of nextShards) writtenShards.set(roomId, shard)
  }

  const flush = (): void => {
    clearTimeout(timer)
    timer = undefined
    if (!pendingValue) return
    const value = pendingValue
    pendingValue = undefined
    try {
      writeSnapshot(value)
    } catch (error) {
      lastState = undefined
      lastEnvelopeJson = undefined
      onError(error)
    }
  }

  const getItem = (key: string): { state: RoomPersistedState; version?: number } | null => {
    try {
      // Commit any queued local edit before rehydrating so an in-flight debounced
      // update is never lost when storage is read back.
      flush()
      const store = backing()
      syncBacking(store)
      const raw = store?.getItem(key)
      if (!raw) return null
      const parsed = JSON.parse(raw) as {
        state?: RoomPersistedState
        version?: number
        roomShards?: Record<string, unknown>
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.state || typeof parsed.state !== 'object') {
        return parsed as { state: RoomPersistedState; version?: number }
      }
      if (!parsed.roomShards || typeof parsed.roomShards !== 'object') {
        // Legacy single-key snapshot; migrate on the next write.
        resetTracking()
        return parsed as { state: RoomPersistedState; version?: number }
      }
      const manifest = parsed.roomShards
      const rawRooms = Array.isArray(parsed.state.rooms) ? parsed.state.rooms : []
      restoredShards.clear()
      writtenShards.clear()
      const rooms = rawRooms.map((room) => {
        if (!room || typeof room !== 'object' || typeof room.id !== 'string' || !(room.id in manifest)) return room
        const inlineMessages = Array.isArray(room.messages) ? room.messages : []
        try {
          const shardRaw = store?.getItem(roomShardKey(key, room.id))
          if (shardRaw) {
            const shard = JSON.parse(shardRaw) as unknown
            if (Array.isArray(shard)) {
              const messages = shard as RoomMessage[]
              const covered = typeof room.memory?.coveredCount === 'number' && Number.isFinite(room.memory.coveredCount)
                ? room.memory.coveredCount
                : undefined
              const maxCursor = Array.isArray(room.members)
                ? Math.max(0, ...room.members.map((m) => (typeof m?.cursor === 'number' && Number.isFinite(m.cursor) ? m.cursor : 0)))
                : 0
              const legacyTrimmed = covered !== undefined && covered > messages.length
                ? covered - messages.length
                : covered === undefined && maxCursor > messages.length
                  ? maxCursor - messages.length
                  : 0
              const nextRoom = legacyTrimmed > 0
                ? rebaseRoomAfterFrontTrim({ ...room, messages }, legacyTrimmed, messages.length)
                : { ...room, messages }
              restoredShards.set(room.id, messages.length)
              writtenShards.set(room.id, { room: nextRoom, messages, count: messages.length })
              return nextRoom
            }
          }
        } catch {
          /* fall through to inline fallback */
        }
        return { ...room, messages: inlineMessages }
      })
      lastState = undefined
      lastVersion = undefined
      lastEnvelopeJson = raw
      if (!prunedOrphans && store) {
        for (const shardKey of listShardKeys(store)) {
          const count = manifest[shardRoomId(shardKey)]
          if (typeof count === 'number' && count > 0) continue
          try { store.removeItem(shardKey) } catch { /* best effort */ }
        }
      }
      prunedOrphans = true
      return { ...parsed, state: { ...parsed.state, rooms } }
    } catch (error) {
      onError(error)
      return null
    }
  }

  /** Rebind clean shard references after `merge` normalizes hydrated room objects. */
  const rebindRestored = (rooms: CollabRoom[], version = 0): void => {
    if (lastEnvelopeJson === undefined) return
    writtenShards.clear()
    for (const room of rooms) {
      if (!room || typeof room !== 'object') continue
      const expected = restoredShards.get(room.id)
      if (expected !== undefined && Array.isArray(room.messages) && room.messages.length === expected) {
        writtenShards.set(room.id, { room, messages: room.messages, count: expected })
      }
    }
    restoredShards.clear()
    lastState = { rooms }
    lastVersion = version
  }

  const removeItem = (key: string): void => {
    clearTimeout(timer)
    timer = undefined
    pendingValue = undefined
    resetTracking()
    try {
      const store = backing()
      if (!store) return
      store.removeItem(key)
      for (const shardKey of listShardKeys(store)) {
        try { store.removeItem(shardKey) } catch { /* best effort */ }
      }
    } catch (error) {
      onError(error)
    }
  }

  const storage: PersistStorage<RoomPersistedState> = {
    getItem,
    setItem(_key, value) {
      const store = backing()
      if (!store) return
      syncBacking(store)
      if (lastState && lastState.rooms === value.state.rooms && lastVersion === value.version) return
      lastState = value.state
      lastVersion = value.version
      pendingValue = value
      if (debounceMs <= 0) flush()
      else {
        clearTimeout(timer)
        timer = setTimeout(flush, debounceMs)
      }
    },
    removeItem
  }

  return {
    storage,
    flush,
    rebindRestored,
    clearAll: () => removeItem(name)
  }
}
