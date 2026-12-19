import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CollabRoom, RoomMessage } from './model'
import {
  clearRoomPersistence,
  flushRoomPersistence,
  renameRoom,
  updateRoomConfig,
  useRooms
} from './roomStore'

const KEY = 'botark-collaboration-rooms'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
    removeItem: vi.fn((key: string) => { map.delete(key) }),
    clear: vi.fn(() => map.clear()),
    key: vi.fn((index: number) => [...map.keys()][index] ?? null),
    get length() { return map.size }
  }
}

let storage: ReturnType<typeof memoryStorage>

beforeEach(() => {
  vi.useFakeTimers()
  storage = memoryStorage()
  vi.stubGlobal('localStorage', storage)
  useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  storage.setItem.mockClear()
})

afterEach(() => {
  flushRoomPersistence()
  useRooms.setState({ rooms: [] })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function seedRoom(): CollabRoom {
  const room: CollabRoom = { id: 'room-persist', title: 'Initial', brief: '', members: [], mode: 'manual', limit: 4, messages: [] }
  useRooms.setState({ rooms: [room] })
  vi.advanceTimersByTime(400)
  storage.setItem.mockClear()
  return room
}

it('coalesces a burst of room updates into one deferred serialization and write', () => {
  const room = seedRoom()
  renameRoom(room.id, 'Step 1')
  renameRoom(room.id, 'Step 2')
  renameRoom(room.id, 'Step 3')
  updateRoomConfig(room.id, { limit: 6 })
  updateRoomConfig(room.id, { limit: 8 })
  renameRoom(room.id, 'Final title')

  expect(storage.setItem).not.toHaveBeenCalled()
  vi.advanceTimersByTime(350)
  expect(storage.setItem).toHaveBeenCalledTimes(1)
  const saved = JSON.parse(storage.getItem(KEY) ?? '{}') as { state: { rooms: CollabRoom[] } }
  expect(saved.state.rooms[0]).toMatchObject({ id: room.id, title: 'Final title', limit: 8 })
})

it('flushes pending room state immediately on demand', () => {
  const room = seedRoom()
  renameRoom(room.id, 'Before hide')
  expect(storage.setItem).not.toHaveBeenCalled()
  flushRoomPersistence()
  expect(storage.setItem).toHaveBeenCalledTimes(1)
  expect(storage.getItem(KEY)).toContain('Before hide')
})

it('cancels any queued room write when persistence is cleared', () => {
  const room = seedRoom()
  renameRoom(room.id, 'Should not reappear')
  clearRoomPersistence()
  expect(storage.getItem(KEY)).toBeNull()
  vi.advanceTimersByTime(1000)
  expect(storage.setItem).not.toHaveBeenCalled()
  expect(storage.getItem(KEY)).toBeNull()
})

it('round-trips every room and message field in order across flush and rehydrate', async () => {
  const rooms: CollabRoom[] = [
    {
      id: 'room/full-1',
      title: 'Release coordination',
      pinned: true,
      members: [
        { botId: 'bot-a', accountId: 'acc-a', platform: 'hermes', name: 'Alice', agentId: 'agent-a', sessionId: 'sess-a', hermesSessionKey: 'hk-a', cursor: 2 },
        { botId: 'bot-b', accountId: 'acc-b', platform: 'grok', name: 'Bob', cursor: 1 }
      ],
      mode: 'auto',
      limit: 12,
      brief: 'Ship the release',
      coordinatorId: 'bot-a',
      finalId: 'm-final',
      createdAt: 1_760_000_000_000,
      messages: [
        {
          id: 'm-user',
          author: 'User',
          text: '@Alice please review',
          createdAt: 1_760_000_000_100,
          references: [{ label: 'Spec', text: 'Release checklist' }]
        },
        {
          id: 'm-handoff',
          author: 'Alice',
          authorBotId: 'bot-a',
          text: '@Bob check protocol',
          handoffBotIds: ['bot-b'],
          createdAt: 1_760_000_000_200
        },
        {
          id: 'm-final',
          author: 'Bob',
          authorBotId: 'bot-b',
          text: '[FINAL]\nDone',
          final: true,
          localOnly: true,
          media: [{ kind: 'image', path: '/tmp/chart.png', mimeType: 'image/png' }],
          mediaSource: { accountId: 'acc-b', platform: 'grok', agentId: 'agent-b', sessionId: 'sess-b' },
          createdAt: 1_760_000_000_300
        },
        { id: 'm-notice', author: 'BotArk', notice: true, text: 'Notice', createdAt: 1_760_000_000_400 }
      ]
    },
    {
      id: 'room-slack-child',
      title: 'Slack thread',
      members: [{ botId: 'bot-c', accountId: 'acc-c', platform: 'dot', name: 'Dot', cursor: 0 }],
      mode: 'manual',
      limit: 4,
      brief: '',
      slackParent: 'room-parent',
      slackChannel: 'C123',
      slackThread: '1700000000.0001',
      messages: []
    }
  ]
  useRooms.setState({ rooms })
  flushRoomPersistence()

  await useRooms.persist.rehydrate()
  expect(useRooms.getState().rooms).toEqual(rooms)
  expect(useRooms.getState().rooms[0]).not.toBe(rooms[0])
})

it('loads legacy single-key snapshots with defaults and preserves all rooms across later edits', async () => {
  const legacyRooms = [
    {
      id: 'legacy-a',
      title: '  ',
      finalId: 'msg-2',
      messages: [
        { id: 'msg-1', author: 'User', text: 'hello' },
        { id: 'msg-2', author: 'Bot', text: '[FINAL] answer' }
      ]
    },
    null,
    { id: 42 },
    { id: 'legacy-b', title: 'Second', mode: 'manual', limit: -3, messages: 'bad' }
  ]
  flushRoomPersistence()
  storage.setItem(KEY, JSON.stringify({ state: { rooms: legacyRooms }, version: 0 }))

  await useRooms.persist.rehydrate()
  expect(useRooms.getState().rooms).toEqual([
    {
      id: 'legacy-a',
      title: '协作讨论',
      pinned: undefined,
      members: [],
      messages: [
        { id: 'msg-1', author: 'User', text: 'hello' },
        { id: 'msg-2', author: 'Bot', text: '[FINAL] answer', final: true }
      ],
      mode: 'auto',
      limit: 6,
      brief: '',
      coordinatorId: undefined,
      slackParent: undefined,
      slackChannel: undefined,
      slackThread: undefined,
      finalId: 'msg-2',
      createdAt: undefined
    },
    {
      id: 'legacy-b',
      title: 'Second',
      pinned: undefined,
      members: [],
      messages: [],
      mode: 'manual',
      limit: 6,
      brief: '',
      coordinatorId: undefined,
      slackParent: undefined,
      slackChannel: undefined,
      slackThread: undefined,
      finalId: undefined,
      createdAt: undefined
    }
  ])

  renameRoom('legacy-b', 'Renamed second')
  const added: RoomMessage = { id: 'msg-3', author: 'User', text: 'follow up', createdAt: 123 }
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => r.id === 'legacy-a' ? { ...r, messages: [...r.messages, added] } : r)
  }))
  flushRoomPersistence()

  await useRooms.persist.rehydrate()
  expect(useRooms.getState().rooms.map((r) => r.id)).toEqual(['legacy-a', 'legacy-b'])
  expect(useRooms.getState().rooms[0]?.messages).toEqual([
    { id: 'msg-1', author: 'User', text: 'hello' },
    { id: 'msg-2', author: 'Bot', text: '[FINAL] answer', final: true },
    added
  ])
  expect(useRooms.getState().rooms[1]?.title).toBe('Renamed second')
})
