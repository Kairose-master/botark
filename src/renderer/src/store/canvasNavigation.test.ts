import { afterEach, describe, expect, it } from 'vitest'
import type { Bot } from '@/types'
import { useBotStore } from './botStore'

const bot: Bot = {
  id: 'bot-canvas',
  name: 'Canvas Bot',
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: ['acc-canvas'],
  activeAccountId: 'acc-canvas',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 2
}

afterEach(() => {
  useBotStore.setState({
    bots: [],
    accounts: {},
    selectedBotId: null,
    canvasOpen: false,
    canvasLens: 'overview',
    settingsOpen: false
  })
})

describe('workspace canvas navigation', () => {
  it('opens and closes the canvas without losing the selected conversation', () => {
    useBotStore.setState({ bots: [bot], selectedBotId: bot.id, canvasOpen: false })
    useBotStore.getState().openCanvas()
    expect(useBotStore.getState().canvasOpen).toBe(true)
    expect(useBotStore.getState().selectedBotId).toBe(bot.id)
    useBotStore.getState().closeCanvas()
    expect(useBotStore.getState().canvasOpen).toBe(false)
  })

  it('reopens the canvas on the overview lens so approval clicks show the Decision Inbox', () => {
    useBotStore.setState({ canvasOpen: true, canvasLens: 'artifacts' })
    useBotStore.getState().closeCanvas()
    useBotStore.getState().openCanvas()
    expect(useBotStore.getState().canvasLens).toBe('overview')
    useBotStore.getState().setCanvasLens('artifacts')
    expect(useBotStore.getState().canvasLens).toBe('artifacts')
  })

  it('keeps canvas and settings mutually exclusive', () => {
    useBotStore.getState().openCanvas()
    useBotStore.getState().setSettingsOpen(true, 'general')
    expect(useBotStore.getState().settingsOpen).toBe(true)
    expect(useBotStore.getState().canvasOpen).toBe(false)

    useBotStore.getState().openCanvas()
    expect(useBotStore.getState().canvasOpen).toBe(true)
    expect(useBotStore.getState().settingsOpen).toBe(false)
  })

  it('closes the canvas when selecting a bot or room and clears its unread badge', () => {
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-canvas': { id: 'acc-canvas', platformId: 'hermes', displayName: 'Acc', handle: '', status: 'online', unread: 2 } },
      selectedBotId: null,
      canvasOpen: true
    })
    useBotStore.getState().selectBot(bot.id)
    expect(useBotStore.getState().canvasOpen).toBe(false)
    expect(useBotStore.getState().selectedBotId).toBe(bot.id)
    expect(useBotStore.getState().bots[0]?.unread).toBe(0)
  })
})
