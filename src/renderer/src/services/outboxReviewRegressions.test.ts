import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { PlatformId } from '@adapters/types'
import { outboxMessageId, outboxQueueKey } from '@shared/outbox'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { selectIsWatched, useWatchStore } from '@/store/watchStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { evaluateOutboxTargetGate, pumpOutbox, reconcileInterruptedOutbox, resetOutboxPumpLifecycle, snapshotOutboxGate } from './outboxDispatcher'
import { toggleBotWatch } from './turnWatch'

function makeBot(platformId: PlatformId, sessionId?: string): Bot {
  return {
    id: 'bot-review',
    name: 'Review Bot',
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    ...(sessionId ? { activeSessionId: sessionId } : {}),
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(id = 'acc-1', platformId: PlatformId = 'hermes'): BotAccount {
  return { id, platformId, displayName: id, handle: id, status: 'online' }
}

describe('PR #262 review regressions (Findings 1, 4, 5)', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalMessages = useBotStore.getState().messages

  beforeEach(() => {
    vi.stubGlobal('window', {})
    resetOutboxPumpLifecycle()
    useOutboxStore.getState().resetDraftTrackingForTests()
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useWatchStore.setState({ watches: {} })
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
    useBotStore.setState({
      bots: [makeBot('hermes', 'sess-1')],
      accounts: { 'acc-1': makeAccount() },
      messages: {},
      typing: {},
      activity: {},
      conversationEpochs: {}
    })
  })

  afterEach(() => {
    resetOutboxPumpLifecycle()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts, messages: originalMessages, typing: {}, activity: {} })
  })

  it('Finding 1 Repro A: holds sess-1 follow-up when user opens a New Chat (activeSessionId undefined)', async () => {
    const bot = makeBot('gemini-web', 'sess-1')
    useBotStore.setState({ bots: [bot], accounts: { 'acc-1': makeAccount('acc-1', 'gemini-web') } })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'm', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    const epoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_sess1', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1', sessionId: 'sess-1' }, text: 'For sess-1' },
      { draftEpoch: epoch }
    )

    // User clicks New conversation -> activeSessionId becomes undefined.
    useBotStore.getState().startNewGeminiWebSession(bot.id)
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()

    await pumpOutbox()
    expect(send).not.toHaveBeenCalled()
    const item = useOutboxStore.getState().queues['bot:bot-review:acc-1']!.items[0]!
    expect(evaluateOutboxTargetGate(item, snapshotOutboxGate(), false)).toMatchObject({
      ready: false,
      reason: 'conversation'
    })
  })

  it('Finding 1 Repro B: holds draft-queued follow-up when user switches to an existing session sess-2', async () => {
    const bot = makeBot('hermes', undefined)
    useBotStore.setState({ bots: [bot] })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'm', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    const epoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_draft', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'For draft' },
      { draftEpoch: epoch }
    )

    // User switches to existing session sess-2.
    useBotStore.setState((s) => ({ bots: [{ ...s.bots[0]!, activeSessionId: 'sess-2' }] }))
    await pumpOutbox()

    expect(send).not.toHaveBeenCalled()
    const item = useOutboxStore.getState().queues['bot:bot-review:acc-1']!.items[0]!
    expect(evaluateOutboxTargetGate(item, snapshotOutboxGate(), false)).toMatchObject({
      ready: false,
      reason: 'conversation'
    })
  })

  it('Finding 1: holds draft-queued follow-up after a New Chat reset to a different empty draft', async () => {
    const bot = makeBot('gemini-web', undefined)
    useBotStore.setState({ bots: [bot], accounts: { 'acc-1': makeAccount('acc-1', 'gemini-web') } })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'm', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    const epoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_draft1', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Draft 1 follow-up' },
      { draftEpoch: epoch }
    )

    // User starts another fresh draft (activeSessionId stays undefined, but it is a new draft).
    useBotStore.getState().startNewGeminiWebSession(bot.id)
    await pumpOutbox()

    expect(send).not.toHaveBeenCalled()
    const item = useOutboxStore.getState().queues['bot:bot-review:acc-1']!.items[0]!
    expect(evaluateOutboxTargetGate(item, snapshotOutboxGate(), false)).toMatchObject({
      ready: false,
      reason: 'conversation'
    })
  })

  it('Finding 1: delivers draft follow-ups into the first session allocated by that same draft after ACK', async () => {
    const bot = makeBot('meta-muse', undefined)
    useBotStore.setState({ bots: [bot], accounts: { 'acc-1': makeAccount('acc-1', 'meta-muse') } })
    const adapter = new HermesAdapter()
    const sessionsSent: Array<string | undefined> = []
    let finishFirst!: () => void
    const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted, sessionId, text }) => {
      sessionsSent.push(sessionId)
      if (text === 'First draft prompt') {
        onAccepted?.('sess-allocated')
        await new Promise<void>((resolve) => {
          finishFirst = resolve
        })
        return { messageId: 'm1', acceptedAt: 1, sessionId: 'sess-allocated' }
      }
      onAccepted?.(sessionId)
      return { messageId: `m_${text}`, acceptedAt: 1, sessionId }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('busy')

    const firstSend = useBotStore.getState().sendMessage(bot.id, 'First draft prompt')
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess-allocated')

    // While first draft turn is streaming, queue two follow-ups in this same conversation.
    const epoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_q1', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Follow-up 1' },
      { draftEpoch: epoch }
    )
    // Also cover an item queued BEFORE first ACK allocated the session id.
    useBotStore.setState((s) => ({ bots: [{ ...s.bots[0]!, activeSessionId: undefined }] }))
    const draftEpoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_q0', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Follow-up 0' },
      { draftEpoch }
    )
    useBotStore.setState((s) => ({ bots: [{ ...s.bots[0]!, activeSessionId: 'sess-allocated' }] }))
    useOutboxStore.getState().rebindDraftSession(bot.id, 'acc-1', draftEpoch, 'sess-allocated')

    finishFirst!()
    await firstSend
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    await pumpOutbox()

    expect(sessionsSent).toEqual([undefined, 'sess-allocated', 'sess-allocated'])
  })

  it('Finding 1: automatically adopts a draft follow-up queued before the first turn ACK allocates its session', async () => {
    const bot = makeBot('meta-muse', undefined)
    useBotStore.setState({ bots: [bot], accounts: { 'acc-1': makeAccount('acc-1', 'meta-muse') } })
    const adapter = new HermesAdapter()
    const sessionsSent: Array<string | undefined> = []
    let ackFirst!: () => void
    let finishFirst!: () => void
    const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted, sessionId, text }) => {
      sessionsSent.push(sessionId)
      if (text === 'First prompt') {
        await new Promise<void>((resolve) => {
          ackFirst = () => {
            onAccepted?.('sess-auto')
            resolve()
          }
        })
        await new Promise<void>((resolve) => {
          finishFirst = resolve
        })
        return { messageId: 'm1', acceptedAt: 1, sessionId: 'sess-auto' }
      }
      onAccepted?.(sessionId)
      return { messageId: `m_${text}`, acceptedAt: 1, sessionId }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    const firstSend = useBotStore.getState().sendMessage(bot.id, 'First prompt')
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    useBotStore.setState({ typing: { [bot.id]: true } })

    // Queued while activeSessionId is still undefined (before ACK).
    const draftEpoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_pre_ack', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Queued before ACK' },
      { draftEpoch }
    )

    ackFirst!()
    await vi.waitFor(() => expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess-auto'))
    await vi.waitFor(() => {
      const item = useOutboxStore.getState().queues['bot:bot-review:acc-1']?.items[0]
      expect(item?.target.kind === 'bot' && item.target.sessionId).toBe('sess-auto')
    })

    finishFirst!()
    await firstSend
    useBotStore.setState({ typing: {} })
    await pumpOutbox()

    expect(sessionsSent).toEqual([undefined, 'sess-auto'])
  })

  it('Finding 4: Object.prototype ids (toString, constructor, __proto__) never bypass the busy gate or watch map', async () => {
    const bot = makeBot('hermes', 'sess-1')
    useBotStore.setState({ bots: [bot], typing: { [bot.id]: true } })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'm', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    for (const id of ['toString', 'constructor', '__proto__', 'valueOf']) {
      await useOutboxStore.getState().enqueue({
        id,
        target: { kind: 'bot', botId: bot.id, accountId: 'acc-1', sessionId: 'sess-1' },
        text: `Payload ${id}`
      })
    }
    await pumpOutbox()
    expect(send).not.toHaveBeenCalled()
    expect(useOutboxStore.getState().isForceSend('toString')).toBe(false)
    expect(useOutboxStore.getState().isForceSend('constructor')).toBe(false)
    expect(useOutboxStore.getState().isForceSend('__proto__')).toBe(false)

    expect(selectIsWatched('toString')(useWatchStore.getState())).toBe(false)
    expect(selectIsWatched('__proto__')(useWatchStore.getState())).toBe(false)
    expect(toggleBotWatch(bot)).toBe(true)
    expect(toggleBotWatch(bot)).toBe(false)
  })

  it('Finding 5: reconcileInterruptedOutbox requires matching user role, accountId, and text before releasing', async () => {
    const sharedId = outboxMessageId('shared_id')
    const baseMessage: ChatMessage = {
      id: sharedId,
      botId: 'bot-review',
      accountId: 'acc-old',
      role: 'user',
      text: 'Shared prompt',
      createdAt: 1,
      delivery: 'sent'
    }
    useBotStore.setState({
      accounts: { 'acc-old': makeAccount('acc-old'), 'acc-new': makeAccount('acc-new') },
      messages: { 'bot-review': [baseMessage] }
    })

    const interruptedAt = new Date().toISOString()
    useOutboxStore.getState().applyState({
      queues: [
        {
          key: outboxQueueKey({ kind: 'bot', botId: 'bot-review', accountId: 'acc-new' }),
          target: { kind: 'bot', botId: 'bot-review', accountId: 'acc-new', sessionId: 'sess-1' },
          paused: { reason: 'interrupted', at: interruptedAt },
          items: [
            {
              id: 'shared_id',
              target: { kind: 'bot', botId: 'bot-review', accountId: 'acc-new', sessionId: 'sess-1' },
              text: 'Shared prompt',
              status: 'paused',
              createdAt: interruptedAt,
              updatedAt: interruptedAt
            }
          ]
        }
      ]
    })

    // Wrong account -> must stay paused.
    await reconcileInterruptedOutbox()
    expect(useOutboxStore.getState().queues['bot:bot-review:acc-new']?.items).toHaveLength(1)

    // Wrong text on same account -> must stay paused.
    useBotStore.setState({ messages: { 'bot-review': [{ ...baseMessage, accountId: 'acc-new', text: 'Different' }] } })
    await reconcileInterruptedOutbox()
    expect(useOutboxStore.getState().queues['bot:bot-review:acc-new']?.items).toHaveLength(1)

    // Bot role on same id/account/text -> must stay paused.
    useBotStore.setState({ messages: { 'bot-review': [{ ...baseMessage, accountId: 'acc-new', text: 'Shared prompt', role: 'bot' }] } })
    await reconcileInterruptedOutbox()
    expect(useOutboxStore.getState().queues['bot:bot-review:acc-new']?.items).toHaveLength(1)

    // Exact user + account + text + active session match -> safely released as delivered.
    useBotStore.setState({ messages: { 'bot-review': [{ ...baseMessage, accountId: 'acc-new', text: 'Shared prompt' }] } })
    await reconcileInterruptedOutbox()
    expect(useOutboxStore.getState().queues['bot:bot-review:acc-new']).toBeUndefined()
  })

  it('Item 3: dev:web memory fallback preserves rebindSession across first-ACK adoption for 2 queued draft items', async () => {
    // window = {} (no Electron bridge) -> applyMemoryRequest path.
    const bot = makeBot('meta-muse', undefined)
    useBotStore.setState({ bots: [bot], accounts: { 'acc-1': makeAccount('acc-1', 'meta-muse') } })
    const adapter = new HermesAdapter()
    const sessionsSent: Array<string | undefined> = []
    let finishFirst!: () => void
    vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted, sessionId, text }) => {
      sessionsSent.push(sessionId)
      if (text === 'Q1') {
        onAccepted?.('sess-web')
        await new Promise<void>((resolve) => {
          finishFirst = resolve
        })
        return { messageId: 'm1', acceptedAt: 1, sessionId: 'sess-web' }
      }
      onAccepted?.(sessionId)
      return { messageId: 'm2', acceptedAt: 1, sessionId }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    const epoch = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_q1', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Q1' },
      { draftEpoch: epoch }
    )
    await useOutboxStore.getState().enqueue(
      { id: 'out_q2', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Q2' },
      { draftEpoch: epoch }
    )

    const pump = pumpOutbox()
    await vi.waitFor(() => expect(sessionsSent).toEqual([undefined]))
    finishFirst!()
    await pump

    // q2's target.sessionId must NOT be reverted to undefined by q1's subsequent ack/applyState.
    expect(sessionsSent).toEqual([undefined, 'sess-web'])
    expect(useOutboxStore.getState().queues['bot:bot-review:acc-1']).toBeUndefined()
  })

  it('Item 4: draft-generation token survives full renderer reload and isolates pre-reload New Chat drafts', async () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)) },
      removeItem: (k: string) => { storage.delete(k) },
      clear: () => { storage.clear() },
      key: () => null,
      length: 0
    })
    const bot = makeBot('gemini-web', undefined)
    useBotStore.setState({ bots: [bot], accounts: { 'acc-1': makeAccount('acc-1', 'gemini-web') } })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'm', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    // Queue in Draft 1, then click New Chat (Draft 2, still activeSessionId undefined), then reload renderer.
    const epoch1 = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_reload_hold', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Draft 1 item' },
      { draftEpoch: epoch1 }
    )
    useBotStore.getState().startNewGeminiWebSession(bot.id)

    // Simulate full renderer reload: persist + merge workspace state, JSON round-trip outbox, wipe memory-only tags.
    const options = useBotStore.persist.getOptions()
    const persistedWorkspace = JSON.parse(JSON.stringify(options.partialize!(useBotStore.getState())))
    const persistedOutbox = JSON.parse(JSON.stringify({ queues: Object.values(useOutboxStore.getState().queues) }))
    useOutboxStore.getState().resetDraftTrackingForTests()
    useBotStore.setState(options.merge!(persistedWorkspace, useBotStore.getState()))
    useOutboxStore.getState().applyState(persistedOutbox)
    expect(useOutboxStore.getState().getDraftEpoch('out_reload_hold')).toBeDefined()

    await pumpOutbox()
    expect(send).not.toHaveBeenCalled()
    const held = useOutboxStore.getState().queues['bot:bot-review:acc-1']!.items[0]!
    expect(evaluateOutboxTargetGate(held, snapshotOutboxGate(), false)).toMatchObject({
      ready: false,
      reason: 'conversation'
    })

    // Conversely, reloading the SAME draft without New Chat preserves epoch equality and delivers normally.
    useBotStore.setState({ bots: [bot], conversationEpochs: {} })
    useOutboxStore.setState({ queues: {}, forceSendIds: new Set<string>(), error: null })
    const epochSame = useBotStore.getState().getConversationEpoch(bot.id)
    await useOutboxStore.getState().enqueue(
      { id: 'out_reload_same', target: { kind: 'bot', botId: bot.id, accountId: 'acc-1' }, text: 'Same draft item' },
      { draftEpoch: epochSame }
    )
    const sameWorkspace = JSON.parse(JSON.stringify(options.partialize!(useBotStore.getState())))
    const sameOutbox = JSON.parse(JSON.stringify({ queues: Object.values(useOutboxStore.getState().queues) }))
    useOutboxStore.getState().resetDraftTrackingForTests()
    useBotStore.setState(options.merge!(sameWorkspace, useBotStore.getState()))
    useOutboxStore.getState().applyState(sameOutbox)

    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(1)
  })
})
