import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DsBotSecretsView, DsBotSecretWriteRequest } from '@shared/ipc'
import { planDsBotSecretPlacements } from '@/components/dsbot/dsBotSecretPlacement'
import { translate } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { resetDsBotSecretsStoreForTests, useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import type { Bot, ChatMessage } from '@/types'
import { createDecisionSourceRegistry, toMobileSyncedDecision } from '@/workspace/decisionsModel'
import {
  dsBotSecretDecisionSource,
  formatDsBotSecretScope,
  listDsBotSecretDecisions,
  mapDsBotSecretRequestToDecision
} from '@/workspace/dsBotSecretDecisionSource'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import type { MobileDecisionDecideCommand, MobileDecisionDecideResult, MobileSyncStateView } from '@shared/mobileSync'

const CANARY = 'RendererCanarySecret!654'

const bridgeMocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  secretWrite: vi.fn(),
  onEvent: vi.fn(() => () => undefined),
  mobileDecideHandler: undefined as undefined | ((cmd: MobileDecisionDecideCommand) => Promise<MobileDecisionDecideResult>),
  pushEvent: vi.fn(),
  pushSnapshot: vi.fn()
}))

vi.mock('@/lib/bridge', () => ({
  getBridge: () => ({
    dsBot: {
      rpc: bridgeMocks.rpc,
      secretWrite: bridgeMocks.secretWrite,
      onEvent: bridgeMocks.onEvent
    },
    mobileSync: {
      getState: async (): Promise<MobileSyncStateView> => ({
        running: false,
        port: null,
        primaryHost: null,
        hostName: 'Test',
        hosts: [],
        pairUri: null,
        pairExpiresAtMs: 0,
        fingerprint: '',
        includeDirectCredentials: false,
        bindMode: 'all',
        tailscaleDetected: false,
        recommendTailscaleBind: false,
        devices: []
      }),
      pushEvent: bridgeMocks.pushEvent,
      pushSnapshot: bridgeMocks.pushSnapshot,
      onStateChanged: () => () => undefined,
      onCommand: () => () => undefined,
      onSendCommand: () => () => undefined,
      onDecideDecisionCommand: (fn: (cmd: MobileDecisionDecideCommand) => Promise<MobileDecisionDecideResult>) => {
        bridgeMocks.mobileDecideHandler = fn
        return () => {
          bridgeMocks.mobileDecideHandler = undefined
        }
      }
    }
  })
}))

function makeView(overrides: Partial<DsBotSecretsView> = {}): DsBotSecretsView {
  return {
    accountId: 'acc-1',
    supported: true,
    readOnly: false,
    locked: false,
    secretShellMode: 'env',
    requests: [
      {
        id: 'req-1',
        accountId: 'acc-1',
        botId: 'chief',
        agentId: 'bot:chief',
        botName: 'Chief',
        callId: 'call-1',
        sessionId: 'sess-1',
        name: 'NAS_PASSWORD',
        purpose: 'Unlock NAS',
        kind: 'fill',
        delivery: 'vault',
        status: 'pending',
        askedAt: 5_000
      }
    ],
    secrets: [],
    updatedAtMs: 1_000,
    ...overrides
  }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'botark-bot-1',
    name: 'Chief',
    emoji: '🐋',
    description: '',
    platformId: 'ds-bot',
    groupId: 'g1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    selectedAgentId: 'bot:chief',
    activeSessionId: 'sess-1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

describe('useDsBotSecretsStore (non-persisted, write-only, stable selectors)', () => {
  beforeEach(() => {
    resetDsBotSecretsStoreForTests()
    bridgeMocks.rpc.mockReset()
    bridgeMocks.secretWrite.mockReset()
  })

  it('keeps byAccount[accountId] reference stable across identical snapshots (no React #185 loops)', () => {
    const store = useDsBotSecretsStore.getState()
    store.applySnapshot(makeView({ updatedAtMs: 1_000 }))
    const first = useDsBotSecretsStore.getState().byAccount['acc-1']
    store.applySnapshot(makeView({ updatedAtMs: 9_999 }))
    expect(useDsBotSecretsStore.getState().byAccount['acc-1']).toBe(first)

    let notifications = 0
    const unsub = useDsBotSecretsStore.subscribe(() => {
      notifications++
    })
    useDsBotSecretsStore.getState().applySnapshot(makeView({ updatedAtMs: 20_000 }))
    expect(notifications).toBe(0)
    unsub()
  })

  it('coalesces concurrent fill submissions and never stores the secret value in state or localStorage', async () => {
    let resolveWrite!: (v: { ok: true; status: 'saved'; snapshot: DsBotSecretsView }) => void
    bridgeMocks.secretWrite.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve
        })
    )
    const store = useDsBotSecretsStore.getState()
    store.applySnapshot(makeView())

    const p1 = store.fill('acc-1', 'req-1', CANARY, 'bot')
    const p2 = store.fill('acc-1', 'req-1', CANARY, 'bot')
    expect(bridgeMocks.secretWrite).toHaveBeenCalledTimes(1)
    expect(bridgeMocks.secretWrite).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'fill',
      requestId: 'req-1',
      value: CANARY,
      scope: 'bot'
    })
    expect(useDsBotSecretsStore.getState().inFlightByRequest['req-1']).toBe('fill')

    const settled = makeView({
      requests: [{ ...makeView().requests[0]!, status: 'saved', scope: ['chief'], settledAt: 6_000 }]
    })
    resolveWrite({ ok: true, status: 'saved', snapshot: settled })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(useDsBotSecretsStore.getState().inFlightByRequest['req-1']).toBeUndefined()
    expect(JSON.stringify(useDsBotSecretsStore.getState())).not.toContain(CANARY)
  })

  it('clears busy/error state automatically when an external native-client settlement arrives', () => {
    const store = useDsBotSecretsStore.getState()
    store.applySnapshot(makeView())
    useDsBotSecretsStore.setState({
      inFlightByRequest: { 'req-1': 'fill' },
      errorByRequest: { 'req-1': { code: 'failed', message: 'old error', at: 1 } }
    })
    store.applySnapshot(
      makeView({
        requests: [{ ...makeView().requests[0]!, status: 'canceled', settledAt: 6_000 }]
      })
    )
    expect(useDsBotSecretsStore.getState().inFlightByRequest['req-1']).toBeUndefined()
    expect(useDsBotSecretsStore.getState().errorByRequest['req-1']).toBeUndefined()
  })

  it('refreshes via listSecrets RPC and coalesces concurrent refreshes', async () => {
    bridgeMocks.rpc.mockResolvedValue({ ok: true, data: makeView() })
    const [a, b] = await Promise.all([
      useDsBotSecretsStore.getState().refresh('acc-1'),
      useDsBotSecretsStore.getState().refresh('acc-1')
    ])
    expect(a?.accountId).toBe('acc-1')
    expect(b?.accountId).toBe('acc-1')
    expect(bridgeMocks.rpc).toHaveBeenCalledTimes(1)
    expect(bridgeMocks.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'listSecrets' })
  })
})

describe('dsBotSecretDecisionSource & Decision Inbox coalescing', () => {
  beforeEach(() => {
    resetDsBotSecretsStoreForTests()
    bridgeMocks.rpc.mockReset()
    bridgeMocks.secretWrite.mockReset()
    useBotStore.setState({
      bots: [makeBot()],
      accounts: {
        'acc-1': {
          id: 'acc-1',
          platformId: 'ds-bot',
          displayName: 'NAS DS Bot',
          handle: 'nas.local',
          status: 'online'
        }
      }
    })
  })

  it('maps fill and allow requests into DecisionItems and syncs metadata only to mobile', async () => {
    const view = makeView({
      requests: [
        ...makeView().requests,
        {
          id: 'req-allow',
          accountId: 'acc-1',
          botId: 'chief',
          agentId: 'bot:chief',
          botName: 'Chief',
          sessionId: 'sess-1',
          name: 'GITHUB_TOKEN',
          purpose: 'Push',
          kind: 'allow',
          delivery: 'vault',
          status: 'pending',
          askedAt: 5_500
        }
      ],
      secrets: [{ name: 'GITHUB_TOKEN', scope: ['other'] }]
    })
    bridgeMocks.rpc.mockResolvedValue({ ok: true, data: view })
    const items = await listDsBotSecretDecisions()
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 'ds-bot-secret:acc-1:req-1',
      source: 'ds-bot-secret',
      platformId: 'ds-bot',
      botId: 'botark-bot-1',
      approvalId: 'req-1',
      status: 'pending'
    })
    expect(items[0]!.secretInput).toMatchObject({ kind: 'fill', allowsScope: true, minLength: 4 })
    expect(items[1]!.secretInput).toMatchObject({ kind: 'allow', allowsScope: false })

    const wire = items.map(toMobileSyncedDecision)
    expect(wire[0]!.secretInput?.name).toBe('NAS_PASSWORD')
    expect(JSON.stringify(wire)).not.toContain(CANARY)
  })

  it('routes registry submitInput, allow, and cancel through write-only IPC', async () => {
    bridgeMocks.rpc.mockResolvedValue({ ok: true, data: makeView() })
    bridgeMocks.secretWrite.mockImplementation(async (req: DsBotSecretWriteRequest) => ({
      ok: true,
      status: req.op === 'cancel' ? 'canceled' : req.op === 'allow' ? 'allowed' : 'saved',
      snapshot: makeView({
        requests: [
          {
            ...makeView().requests[0]!,
            status: req.op === 'cancel' ? 'canceled' : req.op === 'allow' ? 'allowed' : 'saved'
          }
        ]
      })
    }))
    const registry = createDecisionSourceRegistry([dsBotSecretDecisionSource])
    const [item] = await registry.list()
    expect(item).toBeDefined()

    const outcome = await registry.submitInput(item!, CANARY, 'all')
    expect(outcome).toEqual({ ok: true, status: 'resolved', optionId: 'fill' })
    expect(bridgeMocks.secretWrite).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'fill',
      requestId: 'req-1',
      value: CANARY,
      scope: 'all'
    })

    // Short values rejected before IPC
    useDsBotSecretsStore.getState().applySnapshot(makeView())
    const [again] = await registry.list()
    const shortOutcome = await registry.submitInput(again!, 'abc', 'all')
    expect(shortOutcome.ok).toBe(false)
    expect(bridgeMocks.secretWrite).toHaveBeenCalledTimes(1)
  })

  it('removes native-client settled requests from Decision Inbox automatically', async () => {
    useDsBotSecretsStore.getState().applySnapshot(makeView())
    const mapped = mapDsBotSecretRequestToDecision(makeView().requests[0]!, makeView(), [makeBot()])
    expect(mapped?.status).toBe('pending')
    const settledReq = { ...makeView().requests[0]!, status: 'canceled' as const }
    expect(mapDsBotSecretRequestToDecision(settledReq, makeView(), [makeBot()])).toBeNull()
  })

  it('never routes cancel/allow + secretValue to submitInput and ignores disallowed secretScope widening', async () => {
    const view = makeView({
      requests: [
        { ...makeView().requests[0]!, id: 'req-ref', delivery: 'ref' },
        { ...makeView().requests[0]!, id: 'req-allow', name: 'SAVED_KEY', kind: 'allow' }
      ],
      secrets: [{ name: 'SAVED_KEY', scope: ['other'] }]
    })
    useDsBotSecretsStore.getState().applySnapshot(view)
    bridgeMocks.rpc.mockResolvedValue({ ok: true, data: view })
    bridgeMocks.secretWrite.mockImplementation(async (req: DsBotSecretWriteRequest) => ({
      ok: true,
      status: req.op === 'cancel' ? 'canceled' : req.op === 'allow' ? 'allowed' : 'saved',
      snapshot: view
    }))

    const stop = startMobileSyncBridge()
    try {
      const handle = bridgeMocks.mobileDecideHandler!
      expect(handle).toBeTypeOf('function')

      const cancelWithSecret = await handle({
        decisionId: 'ds-bot-secret:acc-1:req-ref',
        accountId: 'acc-1',
        approvalId: 'req-ref',
        optionId: 'cancel',
        secretValue: CANARY
      })
      expect(cancelWithSecret.ok).toBe(true)
      expect(bridgeMocks.secretWrite).toHaveBeenLastCalledWith({ accountId: 'acc-1', op: 'cancel', requestId: 'req-ref' })

      const allowWithSecret = await handle({
        decisionId: 'ds-bot-secret:acc-1:req-allow',
        accountId: 'acc-1',
        approvalId: 'req-allow',
        optionId: 'allow',
        secretValue: CANARY,
        secretScope: 'all'
      })
      expect(allowWithSecret.ok).toBe(true)
      expect(bridgeMocks.secretWrite).toHaveBeenLastCalledWith({ accountId: 'acc-1', op: 'allow', requestId: 'req-allow' })

      const refFill = await handle({
        decisionId: 'ds-bot-secret:acc-1:req-ref',
        accountId: 'acc-1',
        approvalId: 'req-ref',
        optionId: 'fill',
        secretValue: CANARY,
        secretScope: 'all'
      })
      expect(refFill.ok).toBe(true)
      const lastCall = bridgeMocks.secretWrite.mock.calls.at(-1)![0] as DsBotSecretWriteRequest
      expect(lastCall.op).toBe('fill')
      expect(lastCall).not.toHaveProperty('scope')

      const replaceAllow = await handle({
        decisionId: 'ds-bot-secret:acc-1:req-allow',
        accountId: 'acc-1',
        approvalId: 'req-allow',
        optionId: 'replace',
        secretValue: CANARY
      })
      expect(replaceAllow.ok).toBe(true)
      const replaceCall = bridgeMocks.secretWrite.mock.calls.at(-1)![0] as DsBotSecretWriteRequest
      expect(replaceCall).toMatchObject({ accountId: 'acc-1', op: 'fill', requestId: 'req-allow', value: CANARY })
      expect(replaceCall).not.toHaveProperty('scope')
    } finally {
      stop()
    }
  })

  it('propagates readOnly in mobile decision metadata', () => {
    const view = makeView({ readOnly: true })
    const mapped = mapDsBotSecretRequestToDecision(view.requests[0]!, view, [makeBot()])!
    expect(mapped.secretInput?.readOnly).toBe(true)
    const wire = toMobileSyncedDecision(mapped)
    expect(wire.secretInput?.readOnly).toBe(true)
  })

  it('formats secret scopes as No Bot or resolved bot names instead of raw ids', () => {
    const bots = [makeBot(), makeBot({ id: 'b2', name: 'Coder', selectedAgentId: 'bot:coder' })]
    expect(formatDsBotSecretScope([], 'Chief', translate.bind(null, 'en'), bots)).toBe('No Bot')
    expect(formatDsBotSecretScope(['chief', 'coder'], 'Chief', translate.bind(null, 'en'), bots)).toBe('Chief and Coder')
    expect(formatDsBotSecretScope('all', 'Chief', translate.bind(null, 'en'), bots)).toBe('All Bots')
  })
})

describe('planDsBotSecretPlacements (inline + tail coalescing)', () => {
  const bot = makeBot()
  const messages: ChatMessage[] = [
    { id: 'm1', botId: bot.id, accountId: 'acc-1', role: 'user', text: 'Connect NAS', createdAt: 2_000 },
    {
      id: 'm2',
      botId: bot.id,
      accountId: 'acc-1',
      role: 'bot',
      text: 'Sending a secure card',
      createdAt: 4_000,
      tools: [{ id: 'call-1', name: 'request_secret', status: 'completed' }]
    }
  ]

  it('anchors a request to its request_secret tool call without duplicating it in the tail', () => {
    const plan = planDsBotSecretPlacements(bot, messages, makeView().requests, 6_000)
    expect(plan.byToolCallId.get('call-1')?.id).toBe('req-1')
    expect(plan.tail).toHaveLength(0)
  })

  it('falls back to the tail when the tool call is not in the visible transcript', () => {
    const plainMessages = messages.map((m) => ({ ...m, tools: undefined }))
    const plan = planDsBotSecretPlacements(bot, plainMessages, makeView().requests, 6_000)
    expect(plan.byToolCallId.size).toBe(0)
    expect(plan.tail.map((r) => r.id)).toEqual(['req-1'])
  })

  it('keeps settled cards anchored after the asking message and hides room-private requests from room transcripts', () => {
    const settled = { ...makeView().requests[0]!, callId: undefined, status: 'saved' as const, settledAt: 5_500 }
    const laterMessage: ChatMessage = {
      id: 'm3',
      botId: bot.id,
      accountId: 'acc-1',
      role: 'bot',
      text: 'Done',
      createdAt: 9_000
    }
    const plan = planDsBotSecretPlacements(bot, [...messages, laterMessage], [settled], 10_000)
    expect(plan.afterMessageId.get('m2')?.map((r) => r.id)).toEqual(['req-1'])
    expect(plan.tail).toHaveLength(0)

    const roomPlan = planDsBotSecretPlacements(
      makeBot({ selectedAgentId: 'room:ops' }),
      messages,
      [{ ...makeView().requests[0]!, roomId: 'ops' }],
      8_000
    )
    expect(roomPlan.tail).toHaveLength(0)
  })
})

describe('6-locale DS Bot secret card copy', () => {
  const keys = [
    'Let {bot} use {name}?',
    '{bot} needs a key',
    'Value of {name}',
    'Who may use it',
    'All Bots',
    'Only {bot}',
    'Provide once',
    'Save to file',
    'Saving…',
    'Saved {name}',
    'Allowed {bot} to use {name}',
    'Canceled',
    'Expired'
  ]
  it('translates every DS Bot secret card string in all 6 locales with intact placeholders', () => {
    const locales = ['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const
    for (const key of keys) {
      const english = translate('en', key, { bot: 'Chief', name: 'NAS_PASSWORD' })
      const seen = new Set<string>()
      for (const locale of locales) {
        const out = translate(locale, key, { bot: 'Chief', name: 'NAS_PASSWORD' })
        expect(out.length).toBeGreaterThan(0)
        expect(out).not.toContain('{bot}')
        expect(out).not.toContain('{name}')
        if (locale === 'zh' || locale === 'ja' || locale === 'ko') {
          expect(out, `${locale} should localize ${key}`).not.toBe(english)
        }
        seen.add(out)
      }
      // Spanish and Catalan legitimately share cognates such as "Valor de …".
      expect(seen.size, `locale parity for ${key}`).toBeGreaterThanOrEqual(5)
    }
  })
})
