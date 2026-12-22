import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'

const bot: Bot = {
  id: 'bot-unread',
  name: 'Muse',
  emoji: '🤖',
  description: '',
  platformId: 'meta-muse',
  groupId: 'grp-1',
  accountIds: ['acc-unread'],
  activeAccountId: 'acc-unread',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const account: BotAccount = {
  id: 'acc-unread',
  platformId: 'meta-muse',
  displayName: 'Muse account',
  handle: '@muse',
  status: 'online',
  unread: 0
}

const originalBots = useBotStore.getState().bots
const originalAccounts = useBotStore.getState().accounts
const originalMessages = useBotStore.getState().messages
const originalSelected = useBotStore.getState().selectedBotId

describe('incoming reply unread/badge visibility', () => {
  let focusState: { visibilityState: string; focused: boolean }

  beforeEach(() => {
    focusState = { visibilityState: 'visible', focused: true }
    useBotStore.setState({
      bots: [{ ...bot }],
      accounts: { 'acc-unread': { ...account } },
      messages: { 'bot-unread': [] },
      typing: {},
      activity: {},
      selectedBotId: 'bot-unread',
      settingsOpen: false,
      canvasOpen: false,
      canvasLens: 'overview',
      webSessionOpen: false
    })
    vi.stubGlobal('document', {
      get visibilityState() {
        return focusState.visibilityState
      },
      hasFocus: () => focusState.focused
    })
  })

  afterEach(() => {
    useBotStore.setState({
      bots: originalBots,
      accounts: originalAccounts,
      messages: originalMessages,
      selectedBotId: originalSelected,
      settingsOpen: false,
      canvasOpen: false,
      canvasLens: 'overview',
      webSessionOpen: false
    })
    vi.unstubAllGlobals()
  })

  it('increments unread for a selected bot when the window is blurred, in Settings, or on the Canvas', () => {
    const message = (id: string) => ({
      id,
      conversationId: 'bot-unread',
      accountId: 'acc-unread',
      text: id,
      createdAt: Date.now()
    })

    useBotStore.getState().receiveMessage(message('msg-visible'))
    expect(useBotStore.getState().bots[0]?.unread).toBe(0)
    expect(useBotStore.getState().accounts['acc-unread']?.unread).toBe(0)

    focusState = { visibilityState: 'visible', focused: false }
    useBotStore.getState().receiveMessage(message('msg-blurred'))
    expect(useBotStore.getState().bots[0]?.unread).toBe(1)
    expect(useBotStore.getState().accounts['acc-unread']?.unread).toBe(1)

    focusState = { visibilityState: 'visible', focused: true }
    useBotStore.setState({ settingsOpen: true })
    useBotStore.getState().receiveMessage(message('msg-settings'))
    expect(useBotStore.getState().bots[0]?.unread).toBe(2)
    expect(useBotStore.getState().accounts['acc-unread']?.unread).toBe(2)

    useBotStore.setState({ settingsOpen: false, canvasOpen: true })
    useBotStore.getState().receiveMessage(message('msg-canvas'))
    expect(useBotStore.getState().bots[0]?.unread).toBe(3)
    expect(useBotStore.getState().accounts['acc-unread']?.unread).toBe(3)

    useBotStore.setState({ canvasOpen: false, webSessionOpen: true })
    useBotStore.getState().receiveMessage(message('msg-websession'))
    expect(useBotStore.getState().bots[0]?.unread).toBe(4)
    expect(useBotStore.getState().accounts['acc-unread']?.unread).toBe(4)

    useBotStore.setState({ webSessionOpen: false })
    useBotStore.getState().receiveMessage(message('msg-visible-again'))
    expect(useBotStore.getState().bots[0]?.unread).toBe(4)
    expect(useBotStore.getState().accounts['acc-unread']?.unread).toBe(4)
  })
})
