import { describe, expect, it, vi } from 'vitest'
import type { DisplayLocale } from '@shared/displayLocale'
import {
  buildTrayMenuModel,
  createTrayCopyTranslator,
  formatTrayDecisionLabel,
  formatTrayServiceStatus,
  formatTrayToolTip,
  toElectronMenuTemplate,
  type TrayMenuActionItem
} from './trayMenu'

const HAN_RE = /[\u4e00-\u9fff]/
const KANA_RE = /[\u3040-\u30ff]/
const KO_FORMAL_RE = /습니다|합니다|십시오|하시오/

function items(model: ReturnType<typeof buildTrayMenuModel>): TrayMenuActionItem[] {
  return model.filter((entry): entry is TrayMenuActionItem => entry.type === 'item')
}

describe('buildTrayMenuModel', () => {
  it('builds Open, read-only status, Decision Inbox, and Quit in order', () => {
    const onOpen = vi.fn()
    const onOpenDecisionInbox = vi.fn()
    const onQuit = vi.fn()
    const model = buildTrayMenuModel({
      services: { dispatchMcp: true, scheduler: true, mobileSync: false, peerSync: false },
      pendingDecisionCount: 0,
      onOpen,
      onOpenDecisionInbox,
      onQuit,
      tr: createTrayCopyTranslator('en')
    })
    expect(model.map((entry) => (entry.type === 'separator' ? 'separator' : entry.id))).toEqual([
      'open',
      'separator',
      'status',
      'separator',
      'decision-inbox',
      'separator',
      'quit'
    ])
    const [open, status, inbox, quit] = items(model)
    expect(open).toMatchObject({ label: 'Open BotArk', enabled: true })
    expect(status).toMatchObject({
      label: 'MCP connector: On · Scheduler: On · Mobile sync: Off · Peer sync: Off',
      enabled: false
    })
    expect(status!.click).toBeUndefined()
    expect(inbox).toMatchObject({ label: 'Decision Inbox', enabled: true })
    expect(quit).toMatchObject({ label: 'Quit BotArk', enabled: true })

    open!.click?.()
    inbox!.click?.()
    quit!.click?.()
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpenDecisionInbox).toHaveBeenCalledTimes(1)
    expect(onQuit).toHaveBeenCalledTimes(1)
  })

  it('reflects live service states and shows a Decision Inbox count badge only when > 0', () => {
    const tr = createTrayCopyTranslator('en')
    expect(
      formatTrayServiceStatus({ dispatchMcp: false, scheduler: true, mobileSync: true, peerSync: true }, tr)
    ).toBe('MCP connector: Off · Scheduler: On · Mobile sync: On · Peer sync: On')
    expect(formatTrayDecisionLabel(0, tr)).toBe('Decision Inbox')
    expect(formatTrayDecisionLabel(-3, tr)).toBe('Decision Inbox')
    expect(formatTrayDecisionLabel(4, tr)).toBe('Decision Inbox (4)')
    expect(formatTrayDecisionLabel(5000, tr)).toBe('Decision Inbox (999)')
    expect(formatTrayToolTip(0, tr)).toBe('BotArk')
    expect(formatTrayToolTip(2, tr)).toBe('BotArk (2 pending)')
  })

  it('converts to an Electron menu template preserving enabled flags and handlers', () => {
    const onQuit = vi.fn()
    const template = toElectronMenuTemplate(
      buildTrayMenuModel({
        services: { dispatchMcp: false, scheduler: false, mobileSync: false, peerSync: false },
        pendingDecisionCount: 1,
        onOpen: vi.fn(),
        onOpenDecisionInbox: vi.fn(),
        onQuit,
        tr: createTrayCopyTranslator('en')
      })
    )
    expect(template).toHaveLength(7)
    expect(template[1]).toEqual({ type: 'separator' })
    expect(template[2]).toMatchObject({ enabled: false })
    expect(template[4]).toMatchObject({ label: 'Decision Inbox (1)', enabled: true })
    const quit = template[6]
    if (quit && 'click' in quit && typeof quit.click === 'function') {
      ;(quit.click as () => void)()
    }
    expect(onQuit).toHaveBeenCalledTimes(1)
  })

  it('localizes every tray menu label across all 6 locales with valid Korean/Japanese syllables', () => {
    const locales: readonly DisplayLocale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
    for (const locale of locales) {
      const tr = createTrayCopyTranslator(locale)
      const model = buildTrayMenuModel({
        services: { dispatchMcp: true, scheduler: false, mobileSync: true, peerSync: false },
        pendingDecisionCount: 3,
        onOpen: vi.fn(),
        onOpenDecisionInbox: vi.fn(),
        onQuit: vi.fn(),
        tr
      })
      for (const item of items(model)) {
        expect(item.label.trim().length, `${locale}:${item.id}`).toBeGreaterThan(0)
        if (locale !== 'en') {
          expect(item.label, `${locale}:${item.id} left untranslated`).not.toBe(
            items(
              buildTrayMenuModel({
                services: { dispatchMcp: true, scheduler: false, mobileSync: true, peerSync: false },
                pendingDecisionCount: 3,
                onOpen: vi.fn(),
                onOpenDecisionInbox: vi.fn(),
                onQuit: vi.fn(),
                tr: createTrayCopyTranslator('en')
              })
            ).find((en) => en.id === item.id)!.label
          )
        }
        if (locale === 'ko') {
          expect(HAN_RE.test(item.label), `Han in ko ${item.id}`).toBe(false)
          expect(KANA_RE.test(item.label), `Kana in ko ${item.id}`).toBe(false)
          expect(KO_FORMAL_RE.test(item.label), `formal ending in ko ${item.id}`).toBe(false)
        }
        if (locale === 'ja') {
          expect(KANA_RE.test(item.label) || /[A-Za-z]/.test(item.label), `ja ${item.id}`).toBe(true)
        }
      }
      const status = items(model).find((item) => item.id === 'status')!
      expect(status.label).toContain('MCP')
      expect(status.label).not.toMatch(/\{\d+\}/)
      expect(items(model).find((item) => item.id === 'open')!.label).toContain('BotArk')
      expect(items(model).find((item) => item.id === 'quit')!.label).toContain('BotArk')
      expect(items(model).find((item) => item.id === 'decision-inbox')!.label).toContain('3')
    }
  })
})
