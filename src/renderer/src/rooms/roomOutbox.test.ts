import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { ConnectionStatus, IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { resetOutboxPumpLifecycle } from '@/services/outboxDispatcher'
import { useBotStore } from '@/store/botStore'
import { selectRoomOutboxQueues, useOutboxStore } from '@/store/outboxStore'
import type { Bot, BotAccount } from '@/types'
import type { CollabRoom, RoomMember } from './model'
import { continueRoom, deliverQueuedRoomMemberTurn, flushRoomPersistence, stopRoom, submitBrief, useRooms } from './roomStore'

function member(botId: string, name: string): RoomMember {
  return { botId, name, accountId: `acc_${botId}`, platform: 'hark', cursor: 0 }
}

function setup(opts: {
  roster: RoomMember[]
  limit?: number
  statuses?: Record<string, ConnectionStatus>
  getStatus?: (accountId: string) => ConnectionStatus
  sendMessage: (msg: OutgoingMessage, emit: (m: IncomingMessage) => void) => Promise<SendReceipt | void>
}) {
  vi.stubGlobal('window', {
    electron: {
      hark: { rpc: vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'conv-1' } }) }
    }
  })
  const room: CollabRoom = {
    id: 'room-outbox',
    title: 'Outbox Room',
    brief: '',
    members: opts.roster,
    mode: 'auto',
    limit: opts.limit ?? 4,
    messages: []
  }
  useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = opts.roster.map((m) => {
    accounts[m.accountId] = {
      id: m.accountId,
      platformId: m.platform,
      displayName: m.name,
      handle: m.name,
      status: opts.statuses?.[m.accountId] ?? 'online'
    }
    return {
      id: m.botId,
      name: m.name,
      emoji: '',
      description: '',
      platformId: m.platform,
      groupId: 'g1',
      accountIds: [m.accountId],
      activeAccountId: m.accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
  })
  useBotStore.setState({ bots, accounts, typing: {}, activity: {}, messages: {} })
  const listeners = new Set<(msg: IncomingMessage) => void>()
  const adapter = {
    id: 'hark',
    name: 'Hark',
    getStatus: (accountId: string) => opts.getStatus?.(accountId) ?? accounts[accountId]?.status ?? 'online',
    connect: vi.fn(async (accountId: string) => opts.getStatus?.(accountId) ?? 'online'),
    subscribe: () => () => {},
    onMessage: (cb: (msg: IncomingMessage) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
      const emit = (m: IncomingMessage) => {
        for (const listener of [...listeners]) listener(m)
      }
      const receipt = await opts.sendMessage(msg, emit)
      return receipt ?? { messageId: 'rcpt', acceptedAt: Date.now(), sessionId: msg.sessionId ?? 'conv-1' }
    }
  } as unknown as PlatformAdapter
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  return { room, adapter }
}

describe('Collaboration room busy/offline member outbox (#244)', () => {
  beforeEach(() => {
    resetOutboxPumpLifecycle()
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('enqueues a [HANDOFF] to a busy member instead of dropping the turn, and delivers once idle', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const sentTo: string[] = []
    let betaBusy = true
    setup({
      roster,
      getStatus: (acc) => (acc === 'acc_beta' && betaBusy ? 'busy' : 'online'),
      sendMessage: async (msg, emit) => {
        sentTo.push(msg.accountId)
        msg.onAccepted?.()
        emit({
          id: `r_${sentTo.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc_alpha' ? '[HANDOFF] ["beta"]\nPlease check edge cases' : '[FINAL]\nChecked',
          createdAt: Date.now()
        })
      }
    })
    useBotStore.setState((s) => ({ typing: { ...s.typing, beta: true } }))

    await submitBrief('room-outbox', '@Alpha review plan')

    expect(sentTo).toEqual(['acc_alpha'])
    const roomQueues = selectRoomOutboxQueues('room-outbox')(useOutboxStore.getState())
    expect(roomQueues).toHaveLength(1)
    expect(roomQueues[0]?.key).toBe('room:room-outbox:beta')
    expect(roomQueues[0]?.items).toHaveLength(1)
    expect(useRooms.getState().rooms[0]?.messages.some((m) => m.notice)).toBe(false)

    // Beta finishes its 1:1 turn -> room-member follow-up can be delivered.
    betaBusy = false
    useBotStore.setState((s) => ({ typing: { ...s.typing, beta: false } }))
    const queuedItem = roomQueues[0]!.items[0]!
    const result = await deliverQueuedRoomMemberTurn(queuedItem)

    expect(result.ok).toBe(true)
    expect(result.accepted).toBe(true)
    expect(sentTo).toEqual(['acc_alpha', 'acc_beta'])
    const finalRoom = useRooms.getState().rooms[0]!
    expect(finalRoom.messages.at(-1)).toMatchObject({ author: 'Beta', final: true })
    expect(finalRoom.messages.find((m) => m.author === 'Alpha')?.handoffBotIds).toContain('beta')
  })

  it('queues multiple follow-ups per (roomId, memberBotId) in FIFO order when offline', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    setup({
      roster,
      statuses: { acc_alpha: 'online', acc_beta: 'offline' },
      getStatus: (acc) => (acc === 'acc_beta' ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        msg.onAccepted?.()
        emit({ id: 'ok', conversationId: msg.conversationId, accountId: msg.accountId, text: 'ok', createdAt: 1 })
      }
    })

    await submitBrief('room-outbox', '@Beta first task')
    await useOutboxStore.getState().enqueue({
      id: 'out_beta_second',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'beta', accountId: 'acc_beta' },
      text: '@Beta second task',
      roomTriggerId: useRooms.getState().rooms[0]!.messages[0]!.id,
      roomRoundBudget: 3
    })

    const items = useOutboxStore.getState().queues['room:room-outbox:beta']?.items ?? []
    expect(items).toHaveLength(2)
    expect(items[1]?.id).toBe('out_beta_second')
  })

  it('pauses pending room-member queues on stopRoom so a stopped room never fires paid turns', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    setup({
      roster,
      statuses: { acc_beta: 'offline' },
      getStatus: (acc) => (acc === 'acc_beta' ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        emit({ id: 'ok', conversationId: msg.conversationId, accountId: msg.accountId, text: 'ok', createdAt: 1 })
      }
    })

    await submitBrief('room-outbox', '@Beta hello')
    expect(useOutboxStore.getState().queues['room:room-outbox:beta']?.items).toHaveLength(1)

    stopRoom('room-outbox')
    await vi.waitFor(() => {
      expect(useOutboxStore.getState().queues['room:room-outbox:beta']?.paused?.reason).toBe('room-stopped')
    })
  })

  it('preserves room.limit accounting for deferred turns and resumes them on continueRoom', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const calls: string[] = []
    let betaOffline = true
    setup({
      roster,
      limit: 1,
      getStatus: (acc) => (acc === 'acc_beta' && betaOffline ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        msg.onAccepted?.()
        emit({
          id: `r_${calls.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc_alpha' ? '@Beta please finish' : 'Done',
          createdAt: 1
        })
      }
    })

    await submitBrief('room-outbox', '@Alpha start')
    // Alpha used round 1 of limit=1; Beta's handoff must hit the round cap, not fire a free extra round.
    expect(calls).toEqual(['acc_alpha'])
    expect(useRooms.getState().roundLimitPauses['room-outbox']?.pending.map((p) => p.botId)).toEqual(['beta'])

    betaOffline = false
    await continueRoom('room-outbox', 1)
    expect(calls).toEqual(['acc_alpha', 'acc_beta'])
  })

  it('bounds deferred continuations to their reserved round budget instead of granting a fresh room.limit', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const calls: string[] = []
    let betaOffline = true
    setup({
      roster,
      limit: 2,
      getStatus: (acc) => (acc === 'acc_beta' && betaOffline ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        msg.onAccepted?.()
        emit({
          id: `r_${calls.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc_alpha' ? '@Beta take round 2' : '@Alpha round 3 would exceed limit',
          createdAt: 1
        })
      }
    })

    await submitBrief('room-outbox', '@Alpha start')
    expect(calls).toEqual(['acc_alpha'])
    const queued = useOutboxStore.getState().queues['room:room-outbox:beta']?.items[0]
    expect(queued?.roomRoundBudget).toBe(1)

    betaOffline = false
    await deliverQueuedRoomMemberTurn(queued!)
    // Beta ran its 1 reserved round; its handoff back to Alpha must pause at the cap, not fire round 3.
    expect(calls).toEqual(['acc_alpha', 'acc_beta'])
    expect(useRooms.getState().roundLimitPauses['room-outbox']?.pending.map((p) => p.botId)).toEqual(['alpha'])
  })

  it('Finding 3: stops at the cap across multiple deferred items, keeps pending handoffs, and reports room.limit', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const calls: string[] = []
    let betaOffline = true
    let betaReplies = 0
    setup({
      roster,
      limit: 2,
      getStatus: (acc) => (acc === 'acc_beta' && betaOffline ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        msg.onAccepted?.()
        const isBeta = msg.accountId === 'acc_beta'
        const n = isBeta ? ++betaReplies : 0
        emit({
          id: `r_${calls.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: isBeta ? `@Alpha follow up ${n}` : '@Beta take round 2',
          createdAt: Date.now()
        })
      }
    })

    await submitBrief('room-outbox', '@Alpha start')
    const firstQueued = useOutboxStore.getState().queues['room:room-outbox:beta']?.items[0]
    const triggerId = firstQueued!.roomTriggerId!
    // Add two more deferred items for Beta with reserved budget 1 (repro of review Finding 3).
    await useOutboxStore.getState().enqueue({
      id: 'out_beta_2',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'beta', accountId: 'acc_beta' },
      text: '@Beta second deferred',
      roomTriggerId: triggerId,
      roomRoundBudget: 1
    })
    await useOutboxStore.getState().enqueue({
      id: 'out_beta_3',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'beta', accountId: 'acc_beta' },
      text: '@Beta third deferred',
      roomTriggerId: triggerId,
      roomRoundBudget: 1
    })

    betaOffline = false
    const { pumpOutbox, resetOutboxPumpLifecycle } = await import('@/services/outboxDispatcher')
    resetOutboxPumpLifecycle()
    await pumpOutbox()

    // Beta must run only ONCE (its single reserved round), not 3 times.
    expect(calls).toEqual(['acc_alpha', 'acc_beta'])
    const queue = useOutboxStore.getState().queues['room:room-outbox:beta']
    expect(queue?.paused?.reason).toBe('round-limit')
    expect(queue?.items.map((i) => i.id)).toEqual(['out_beta_2', 'out_beta_3'])

    const pause = useRooms.getState().roundLimitPauses['room-outbox']
    expect(pause?.limit).toBe(2)
    expect(pause?.pending.map((p) => p.botId)).toEqual(['alpha'])
    expect(useRooms.getState().errors['room-outbox']).toContain('已达 2 轮上限')

    // Direct delivery while roundLimitPauses is active must also be gated.
    const blocked = await deliverQueuedRoomMemberTurn(queue!.items[0]!)
    expect(blocked.ok).toBe(false)
    expect(calls).toEqual(['acc_alpha', 'acc_beta'])
  })

  it('Finding 3: continueRoom leaves manual and room-stopped queues untouched while resuming round-limit queues', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta'), member('gamma', 'Gamma')]
    const calls: string[] = []
    setup({
      roster,
      limit: 2,
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        msg.onAccepted?.()
        const text = msg.accountId === 'acc_gamma' ? '[FINAL]\nDone' : 'Alpha delegated to Gamma'
        emit({ id: `r_${calls.length}`, conversationId: msg.conversationId, accountId: msg.accountId, text, createdAt: 1 })
      }
    })

    useRooms.setState((s) => ({
      roundLimitPauses: {
        ...s.roundLimitPauses,
        'room-outbox': { limit: 2, pending: [{ botId: 'alpha', triggerId: 'm_alpha' }] }
      },
      rooms: s.rooms.map((r) => ({
        ...r,
        messages: [{ id: 'm_alpha', author: 'Beta', authorBotId: 'beta', text: '@Alpha please wrap up', createdAt: 1 }]
      }))
    }))
    await useOutboxStore.getState().enqueue({
      id: 'out_beta_manual',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'beta', accountId: 'acc_beta' },
      text: '@Beta manual hold',
      roomTriggerId: 'm_alpha',
      paused: true
    })
    await useOutboxStore.getState().enqueue({
      id: 'out_gamma_cap',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'gamma', accountId: 'acc_gamma' },
      text: '@Gamma round-limit hold',
      roomTriggerId: 'm_alpha'
    })
    await useOutboxStore.getState().pause('room:room-outbox:beta', 'room-stopped')
    await useOutboxStore.getState().pause('room:room-outbox:gamma', 'round-limit')

    await continueRoom('room-outbox', 2)

    expect(calls).toEqual(['acc_alpha', 'acc_gamma'])
    expect(useOutboxStore.getState().queues['room:room-outbox:gamma']).toBeUndefined()
    const betaQueue = useOutboxStore.getState().queues['room:room-outbox:beta']
    expect(betaQueue?.paused?.reason).toBe('room-stopped')
    expect(betaQueue?.items.map((i) => i.id)).toEqual(['out_beta_manual'])
  })

  it('Finding 3: continueRoom releases items only as dispatched and keeps unstarted items on stop', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const calls: string[] = []
    let holdAlpha!: () => void
    setup({
      roster,
      limit: 2,
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        if (msg.accountId === 'acc_alpha') {
          msg.onAccepted?.()
          await new Promise<void>((resolve) => {
            holdAlpha = resolve
          })
          emit({ id: 'ra', conversationId: msg.conversationId, accountId: msg.accountId, text: 'Alpha done', createdAt: 1 })
          return
        }
        msg.onAccepted?.()
        emit({ id: `rb_${calls.length}`, conversationId: msg.conversationId, accountId: msg.accountId, text: 'Beta done', createdAt: 1 })
      }
    })

    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => ({
        ...r,
        messages: [{ id: 'm1', author: 'User', text: 'start', createdAt: 1 }]
      })),
      roundLimitPauses: {
        ...s.roundLimitPauses,
        'room-outbox': { limit: 2, pending: [{ botId: 'alpha', triggerId: 'm1' }] }
      }
    }))
    for (const id of ['out_b1', 'out_b2']) {
      await useOutboxStore.getState().enqueue({
        id,
        target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'beta', accountId: 'acc_beta' },
        text: `@Beta ${id}`,
        roomTriggerId: 'm1'
      })
    }
    await useOutboxStore.getState().pause('room:room-outbox:beta', 'round-limit')

    const continuing = continueRoom('room-outbox', 3)
    await vi.waitFor(() => expect(calls).toEqual(['acc_alpha']))

    // While Alpha is still running, neither Beta item may be pre-released as delivered.
    const midQueue = useOutboxStore.getState().queues['room:room-outbox:beta']
    expect(midQueue?.items.map((i) => i.id)).toEqual(['out_b1', 'out_b2'])

    // Stop mid-continueRoom: unstarted Beta items remain recoverable, paused by stopRoom.
    stopRoom('room-outbox')
    holdAlpha!()
    await continuing

    expect(calls).toEqual(['acc_alpha'])
    const afterStop = useOutboxStore.getState().queues['room:room-outbox:beta']
    expect(afterStop?.paused?.reason).toBe('room-stopped')
    expect(afterStop?.items.map((i) => i.id)).toEqual(['out_b1', 'out_b2'])
  })

  it('Finding 3: merges zero-budget pause entries in order without duplicating existing pending refs', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    setup({ roster, limit: 2, sendMessage: async () => {} })
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => ({
        ...r,
        messages: [
          { id: 'm1', author: 'User', text: 'start', createdAt: 1 },
          { id: 'h1', author: 'Beta', authorBotId: 'beta', text: '@Alpha first', createdAt: 2 },
          { id: 'h2', author: 'Beta', authorBotId: 'beta', text: '@Alpha second', createdAt: 3 }
        ]
      })),
      roundLimitPauses: {
        ...s.roundLimitPauses,
        'room-outbox': { limit: 2, pending: [{ botId: 'alpha', triggerId: 'h1', handoffId: 'h1' }] }
      }
    }))

    // Clear the pause only for the first zero-budget call, then verify the second call merges + dedupes.
    useRooms.setState((s) => ({ roundLimitPauses: { ...s.roundLimitPauses, 'room-outbox': undefined } }))
    await deliverQueuedRoomMemberTurn({
      id: 'z1',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'alpha' },
      text: '@Alpha first',
      roomTriggerId: 'h1',
      roomHandoffId: 'h1',
      roomRoundBudget: 0,
      status: 'queued',
      createdAt: '',
      updatedAt: ''
    })
    await deliverQueuedRoomMemberTurn({
      id: 'z2',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'alpha' },
      text: '@Alpha second',
      roomTriggerId: 'h2',
      roomHandoffId: 'h2',
      roomRoundBudget: 0,
      status: 'queued',
      createdAt: '',
      updatedAt: ''
    })

    expect(useRooms.getState().roundLimitPauses['room-outbox']?.pending).toEqual([
      { botId: 'alpha', triggerId: 'h1', handoffId: 'h1' },
      { botId: 'alpha', triggerId: 'h2', handoffId: 'h2' }
    ])
  })
})
