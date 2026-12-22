import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'

const bot: Bot = {
  id: 'bot-sched',
  name: 'Scheduled Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-sched'],
  activeAccountId: 'acc-sched',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const account: BotAccount = {
  id: 'acc-sched',
  platformId: 'hermes',
  displayName: 'Hermes',
  handle: 'hermes',
  status: 'online'
}

describe('botStore.sendScheduledMessage', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalMessages = useBotStore.getState().messages

  beforeEach(() => {
    useBotStore.setState({ bots: [bot], accounts: { 'acc-sched': account }, messages: {} })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts, messages: originalMessages })
  })

  it('sends once per clientMessageId and treats an already-accepted duplicate as ok', async () => {
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted, userMessageId }) => {
      onAccepted?.('session-1')
      return { messageId: userMessageId ?? 'remote-msg-1', acceptedAt: Date.now() }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    const first = await useBotStore.getState().sendScheduledMessage(bot.id, 'Check status', 'sched_1_1_abc')
    const second = await useBotStore.getState().sendScheduledMessage(bot.id, 'Check status', 'sched_1_1_abc')

    expect(first).toEqual({ ok: true, messageId: 'sched_1_1_abc' })
    expect(second).toEqual({ ok: true, messageId: 'sched_1_1_abc' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(useBotStore.getState().messages[bot.id]).toHaveLength(1)
  })

  it('returns ok: false when the adapter rejects the scheduled send', async () => {
    const adapter = new HermesAdapter()
    vi.spyOn(adapter, 'sendMessage').mockRejectedValue(new Error('Upstream unavailable'))
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    const result = await useBotStore.getState().sendScheduledMessage(bot.id, 'Check status', 'sched_1_2_def')
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
  })
})
