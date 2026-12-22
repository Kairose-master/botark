import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterEvent } from '@adapters/types'
import type { NotificationsRequest } from '@shared/notifications'
import type { CollabRoom } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { selectIsWatched, useWatchStore } from '@/store/watchStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { armBotWatch, armRoomWatch, startTurnWatch } from './turnWatch'

const bot: Bot = {
  id: 'bot-watch',
  name: 'Watcher Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-watch'],
  activeAccountId: 'acc-watch',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const account: BotAccount = {
  id: 'acc-watch',
  platformId: 'hermes',
  displayName: 'Hermes',
  handle: 'hermes',
  status: 'busy'
}

const room: CollabRoom = {
  id: 'room-watch',
  title: 'Watch Room',
  brief: 'Discuss',
  members: [{ botId: bot.id, name: bot.name, accountId: account.id, platform: 'hermes', cursor: 0 }],
  mode: 'auto',
  limit: 4,
  messages: [{ id: 'm1', author: 'User', text: 'Discuss', createdAt: 1 }]
}

describe('one-shot turn watch notifications', () => {
  let sent: NotificationsRequest[]
  let stop: (() => void) | undefined
  let emitAdapter: (event: AdapterEvent) => void
  let focused: boolean

  beforeEach(() => {
    sent = []
    focused = false
    useWatchStore.setState({ watches: {} })
    useBotStore.setState({
      bots: [bot],
      accounts: { [account.id]: account },
      messages: {
        [bot.id]: [
          { id: 'u1', botId: bot.id, accountId: account.id, role: 'user', text: 'Long task', createdAt: 1, delivery: 'accepted' }
        ]
      },
      typing: { [bot.id]: true },
      activity: {},
      selectedBotId: bot.id,
      settingsOpen: false,
      canvasOpen: false,
      webSessionOpen: false
    })
    useRooms.setState({ rooms: [room], speakers: { [room.id]: bot.name }, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })

    const adapter = new HermesAdapter()
    const origSubscribe = adapter.subscribe.bind(adapter)
    vi.spyOn(adapter, 'subscribe').mockImplementation((listener) => {
      emitAdapter = listener
      return origSubscribe(listener)
    })
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([adapter])
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    vi.stubGlobal('window', {
      electron: {
        notifications: {
          request: vi.fn(async (req: NotificationsRequest) => {
            sent.push(req)
            return { state: { supported: true, enabled: true, categories: { approvals: true, replies: true, rooms: true } }, sendResult: { shown: true } }
          }),
          onClick: vi.fn(() => () => {})
        }
      }
    })
    vi.stubGlobal('document', {
      visibilityState: focused ? 'visible' : 'hidden',
      hasFocus: () => focused
    })
    stop = startTurnWatch()
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('fires a redacted replies notification once when a watched 1:1 turn finishes and clears the watch', () => {
    armBotWatch(bot)
    expect(selectIsWatched(`bot:${bot.id}`)(useWatchStore.getState())).toBe(true)

    const reply: ChatMessage = {
      id: 'b1',
      botId: bot.id,
      accountId: account.id,
      role: 'bot',
      text: 'Done! Your token is sk-live_abcdef1234567890 and path /Users/alice/secret.txt',
      createdAt: 2
    }
    useBotStore.setState((s) => ({
      typing: {},
      messages: { ...s.messages, [bot.id]: [...(s.messages[bot.id] ?? []), reply] }
    }))

    expect(selectIsWatched(`bot:${bot.id}`)(useWatchStore.getState())).toBe(false)
    expect(sent).toHaveLength(1)
    const payload = sent[0]!.op === 'send' ? sent[0]!.payload : undefined
    expect(payload).toMatchObject({ category: 'replies', kind: 'watch', botId: bot.id })
    expect(payload?.body).toContain('Done!')
    expect(payload?.body).not.toContain('sk-live_abcdef1234567890')
    expect(payload?.body).not.toContain('/Users/alice')

    // Second reply after watch was consumed must not notify.
    useBotStore.setState((s) => ({
      messages: { ...s.messages, [bot.id]: [...(s.messages[bot.id] ?? []), { ...reply, id: 'b2', createdAt: 3 }] }
    }))
    expect(sent).toHaveLength(1)
  })

  it('fires an approvals notification when a watched bot waits on approval', () => {
    armBotWatch(bot)
    emitAdapter({
      type: 'approvals',
      accountId: account.id,
      pending: [
        {
          id: 'appr-1',
          kind: 'command',
          title: 'Allow shell command?',
          status: 'pending',
          options: [],
          createdAt: Date.now()
        } as never
      ]
    })

    expect(selectIsWatched(`bot:${bot.id}`)(useWatchStore.getState())).toBe(false)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      op: 'send',
      payload: { category: 'approvals', kind: 'watch', botId: bot.id }
    })
  })

  it('fires on turn failure and suppresses OS toast while focused without leaving a stale watch', () => {
    focused = true
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true })
    armBotWatch(bot)

    useBotStore.setState((s) => ({
      typing: {},
      messages: {
        ...s.messages,
        [bot.id]: [{ ...(s.messages[bot.id]?.[0] as ChatMessage), delivery: 'failed', error: 'Adapter crashed' }]
      }
    }))

    expect(selectIsWatched(`bot:${bot.id}`)(useWatchStore.getState())).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('fires a rooms notification once when a watched room run completes', () => {
    armRoomWatch(room)
    useRooms.setState((s) => ({
      speakers: { ...s.speakers, [room.id]: undefined },
      rooms: s.rooms.map((r) =>
        r.id === room.id
          ? {
              ...r,
              finalId: 'final-1',
              messages: [...r.messages, { id: 'final-1', author: bot.name, authorBotId: bot.id, text: '[FINAL]\nConsensus', createdAt: 2, final: true }]
            }
          : r
      )
    }))

    expect(selectIsWatched(`room:${room.id}`)(useWatchStore.getState())).toBe(false)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      op: 'send',
      payload: { category: 'rooms', kind: 'watch', roomId: room.id }
    })
  })
})
