import type { MenuItemConstructorOptions } from 'electron'
import { JA } from '@shared/i18n.ja'
import { ES } from '@shared/i18n.es'
import { KO } from '@shared/i18n.ko'
import { CA } from '@shared/i18n.ca'
import type { DisplayLocale } from '@shared/displayLocale'
import { clampTrayDecisionCount, type TrayServiceStates } from '@shared/tray'
import { nativeDisplayCopy } from '../nativeDisplayCopy'

export type TrayMenuItemId = 'open' | 'status' | 'decision-inbox' | 'quit'

export interface TrayMenuActionItem {
  type: 'item'
  id: TrayMenuItemId
  label: string
  enabled: boolean
  click?: () => void
}

export interface TrayMenuSeparatorItem {
  type: 'separator'
}

export type TrayMenuEntry = TrayMenuActionItem | TrayMenuSeparatorItem

export type TrayCopyFn = (zh: string, en: string, values?: unknown[]) => string

/** Pure locale-bound translator matching `nativeDisplayCopy` lookup order (for tests and previews). */
export function createTrayCopyTranslator(locale: DisplayLocale): TrayCopyFn {
  const table: Record<string, string> | null =
    locale === 'ja' ? JA : locale === 'es' ? ES : locale === 'ko' ? KO : locale === 'ca' ? CA : null
  return (zh, en, values) => {
    const text = locale === 'zh' ? zh : table ? (table[en] ?? en) : en
    return values
      ? text.replace(/\{(\d+)\}/g, (part, i: string) =>
          Object.hasOwn(values, i) ? String(values[Number(i)]) : part
        )
      : text
  }
}

export function formatTrayServiceStatus(services: TrayServiceStates, tr: TrayCopyFn = nativeDisplayCopy): string {
  const on = tr('开启', 'On')
  const off = tr('未启用', 'Off')
  return tr(
    'MCP 连接器：{0} · 定时任务：{1} · 手机同步：{2} · 对等同步：{3}',
    'MCP connector: {0} · Scheduler: {1} · Mobile sync: {2} · Peer sync: {3}',
    [
      services.dispatchMcp ? on : off,
      services.scheduler ? on : off,
      services.mobileSync ? on : off,
      services.peerSync ? on : off
    ]
  )
}

export function formatTrayDecisionLabel(pendingDecisionCount: number, tr: TrayCopyFn = nativeDisplayCopy): string {
  const count = clampTrayDecisionCount(pendingDecisionCount)
  return count > 0
    ? tr('决策收件箱 ({0})', 'Decision Inbox ({0})', [count])
    : tr('决策收件箱', 'Decision Inbox')
}

export function formatTrayToolTip(pendingDecisionCount: number, tr: TrayCopyFn = nativeDisplayCopy): string {
  const count = clampTrayDecisionCount(pendingDecisionCount)
  return count > 0 ? tr('BotArk（{0} 项待处理）', 'BotArk ({0} pending)', [count]) : 'BotArk'
}

export interface TrayMenuModelInput {
  services: TrayServiceStates
  pendingDecisionCount: number
  onOpen: () => void
  onOpenDecisionInbox: () => void
  onQuit: () => void
  tr?: TrayCopyFn
}

/** Pure tray context-menu model: Open, read-only service status, Decision Inbox (+count), real Quit. */
export function buildTrayMenuModel(input: TrayMenuModelInput): TrayMenuEntry[] {
  const tr = input.tr ?? nativeDisplayCopy
  return [
    {
      type: 'item',
      id: 'open',
      label: tr('打开 BotArk', 'Open BotArk'),
      enabled: true,
      click: input.onOpen
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'status',
      label: formatTrayServiceStatus(input.services, tr),
      enabled: false
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'decision-inbox',
      label: formatTrayDecisionLabel(input.pendingDecisionCount, tr),
      enabled: true,
      click: input.onOpenDecisionInbox
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'quit',
      label: tr('退出 BotArk', 'Quit BotArk'),
      enabled: true,
      click: input.onQuit
    }
  ]
}

export function toElectronMenuTemplate(entries: readonly TrayMenuEntry[]): MenuItemConstructorOptions[] {
  return entries.map((entry): MenuItemConstructorOptions => {
    if (entry.type === 'separator') return { type: 'separator' }
    return {
      label: entry.label,
      enabled: entry.enabled,
      ...(entry.click ? { click: entry.click } : {})
    }
  })
}
