import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applySidebarVisibilityRequest, defaultSidebarVisibility, type SidebarEntryId } from '@shared/sidebarVisibility'
import { translate } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { resetSidebarVisibilityStoreForTests, useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'
import type { Bot, BotAccount } from '@/types'
import {
  buildSidebarEntryCommands,
  openSidebarEntry,
  openSidebarVisibilitySettings,
  sidebarEntryContext
} from './sidebarEntryNavigation'

function makeBot(id: string, platformId: Bot['platformId'], accountId: string): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId,
    groupId: 'g-1',
    accountIds: [accountId],
    activeAccountId: accountId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(id: string, platformId: BotAccount['platformId']): BotAccount {
  return { id, platformId, displayName: id, handle: `@${id}`, status: 'online' }
}

const enT = (text: string, vars?: Record<string, string | number>) => translate('en', text, vars)

describe('sidebar entry navigation & command palette rows', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { electron: { muse: { rpc: vi.fn() } } })
    resetSidebarVisibilityStoreForTests()
    useBotStore.setState({
      bots: [],
      accounts: {},
      selectedBotId: null,
      infoPanelOpen: false,
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetSidebarVisibilityStoreForTests()
    useBotStore.setState({
      bots: [],
      accounts: {},
      selectedBotId: null,
      infoPanelOpen: false,
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false
    })
    usePrefsStore.getState().setLocale('en')
  })

  it('omits every advanced-entry command under the decluttered defaults', () => {
    const bot = makeBot('b1', 'meta-muse', 'a1')
    const ctx = sidebarEntryContext(bot, { a1: makeAccount('a1', 'meta-muse') })
    expect(buildSidebarEntryCommands(defaultSidebarVisibility(), ctx, enT)).toEqual([])
  })

  it('lists commands only for enabled entries that the Muse account supports', () => {
    const bot = makeBot('b1', 'meta-muse', 'a1')
    const accounts = { a1: makeAccount('a1', 'meta-muse') }
    const prefs = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setShowAll', showAll: true })

    const museCommands = buildSidebarEntryCommands(prefs, sidebarEntryContext(bot, accounts), enT)
    expect(museCommands.map((c) => c.entry)).toEqual(['connectors', 'goals', 'suggestions', 'museMemory', 'museSkills'])
    expect(museCommands.map((c) => c.title)).toEqual([
      'Open Connectors',
      'Open Goals',
      'Open Smart advice',
      'Open Muse memory',
      'Open Muse skills'
    ])

    // Non-Muse bot: nothing, even with the master switch on.
    const grokBot = makeBot('b2', 'grok', 'a2')
    const grokAccounts = { a2: makeAccount('a2', 'grok') }
    expect(buildSidebarEntryCommands(prefs, sidebarEntryContext(grokBot, grokAccounts), enT)).toEqual([])

    // Muse bot whose active account belongs to another platform: nothing.
    expect(buildSidebarEntryCommands(prefs, sidebarEntryContext(bot, { a1: makeAccount('a1', 'hark') }), enT)).toEqual([])

    // Without muse.rpc, Muse memory and Muse skills disappear from the palette too.
    vi.stubGlobal('window', { electron: { muse: {} } })
    expect(buildSidebarEntryCommands(prefs, sidebarEntryContext(bot, accounts), enT).map((c) => c.entry)).toEqual([
      'connectors',
      'goals',
      'suggestions'
    ])
  })

  it('localizes command titles', () => {
    const bot = makeBot('b1', 'meta-muse', 'a1')
    const ctx = sidebarEntryContext(bot, { a1: makeAccount('a1', 'meta-muse') })
    const prefs = applySidebarVisibilityRequest(defaultSidebarVisibility(), {
      op: 'setEntry',
      entry: 'museMemory',
      visible: true
    })
    const zhT = (text: string, vars?: Record<string, string | number>) => translate('zh', text, vars)
    expect(buildSidebarEntryCommands(prefs, ctx, zhT).map((c) => c.title)).toEqual(['打开 Muse 记忆'])
  })

  it('openSidebarEntry refuses hidden entries and opens visible ones in the details panel', () => {
    const bot = makeBot('b1', 'meta-muse', 'a1')
    useBotStore.setState({
      bots: [bot],
      accounts: { a1: makeAccount('a1', 'meta-muse') },
      selectedBotId: bot.id,
      infoPanelOpen: false,
      settingsOpen: true,
      canvasOpen: true,
      liveRunsOpen: true
    })

    expect(openSidebarEntry('museMemory')).toBe(false)
    expect(useBotStore.getState().infoPanelOpen).toBe(false)
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()

    resetSidebarVisibilityStoreForTests({
      ...defaultSidebarVisibility(),
      entries: { ...defaultSidebarVisibility().entries, museMemory: true }
    })
    expect(openSidebarEntry('museMemory')).toBe(true)
    expect(useBotStore.getState().infoPanelOpen).toBe(true)
    expect(useBotStore.getState().settingsOpen).toBe(false)
    expect(useBotStore.getState().canvasOpen).toBe(false)
    expect(useBotStore.getState().liveRunsOpen).toBe(false)
    expect(useSidebarVisibilityStore.getState().activeEntry).toBe<SidebarEntryId>('museMemory')
  })

  it('openSidebarVisibilitySettings opens Settings on the General tab', () => {
    useBotStore.setState({ settingsOpen: false, settingsTab: 'overview' })
    openSidebarVisibilitySettings()
    expect(useBotStore.getState().settingsOpen).toBe(true)
    expect(useBotStore.getState().settingsTab).toBe('general')
  })
})
