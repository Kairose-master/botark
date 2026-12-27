import {
  SIDEBAR_ENTRY_LABEL_KEYS,
  isSidebarEntryVisible,
  visibleSidebarEntries,
  type SidebarEntryContext,
  type SidebarEntryId,
  type SidebarVisibilityPreferences
} from '@shared/sidebarVisibility'
import { getBridge } from '@/lib/bridge'
import type { TFn } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'
import type { Bot, BotAccount } from '@/types'

/** Build the platform/account context for the five advanced inspector entries. */
export function sidebarEntryContext(
  bot: Pick<Bot, 'platformId' | 'activeAccountId'> | undefined,
  accounts: Record<string, Pick<BotAccount, 'platformId'>>
): SidebarEntryContext {
  const account = bot && bot.activeAccountId ? accounts[bot.activeAccountId] : undefined
  return {
    botPlatformId: bot?.platformId,
    accountPlatformId: account?.platformId,
    museRpcAvailable: Boolean(getBridge()?.muse?.rpc)
  }
}

export interface SidebarEntryCommand {
  entry: SidebarEntryId
  key: string
  title: string
}

/**
 * Command-palette rows for the advanced inspector entries of the selected bot.
 * Hidden (or unsupported) entries are intentionally omitted so the palette
 * stays consistent with the details sidebar.
 */
export function buildSidebarEntryCommands(
  prefs: SidebarVisibilityPreferences,
  context: SidebarEntryContext,
  tr: TFn
): SidebarEntryCommand[] {
  return visibleSidebarEntries(prefs, context).map((entry) => ({
    entry,
    key: `cmd:sidebar-entry:${entry}`,
    title: tr('Open {panel}', { panel: tr(SIDEBAR_ENTRY_LABEL_KEYS[entry]) })
  }))
}

/**
 * Open one advanced inspector entry for the selected bot. Returns `false`
 * without navigating when the entry is hidden or unsupported for that account.
 */
export function openSidebarEntry(entry: SidebarEntryId): boolean {
  const botState = useBotStore.getState()
  const bot = botState.bots.find((candidate) => candidate.id === botState.selectedBotId)
  const prefs = useSidebarVisibilityStore.getState().prefs
  if (!isSidebarEntryVisible(prefs, entry, sidebarEntryContext(bot, botState.accounts))) return false
  useBotStore.setState({
    infoPanelOpen: true,
    settingsOpen: false,
    canvasOpen: false,
    liveRunsOpen: false
  })
  useSidebarVisibilityStore.getState().openEntry(entry)
  return true
}

/** Jump straight to Settings → General & Security (Sidebar entries card). */
export function openSidebarVisibilitySettings(): void {
  useBotStore.getState().setSettingsOpen(true, 'general')
}
