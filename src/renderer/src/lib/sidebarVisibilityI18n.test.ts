import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { SIDEBAR_ENTRY_LABEL_KEYS } from '@shared/sidebarVisibility'
import { translate } from './i18n'
import { ZH } from './i18n.zh'
import type { Locale } from '@/store/prefsStore'

const SIDEBAR_VISIBILITY_STRINGS = [
  ...Object.values(SIDEBAR_ENTRY_LABEL_KEYS),
  'No connectors yet',
  'Reconnect this account to load {panel}.',
  'Connectors aren’t available for this account.',
  'Some advanced entries are hidden to keep this panel tidy.',
  'Customize',
  'Dismiss',
  'Sidebar entries',
  'Choose which advanced entries appear in the details sidebar. Hiding an entry never deletes your goals, memories, skills, or connector settings.',
  'Show all advanced entries',
  'Show every advanced entry supported by the current account.',
  'Manage Muse service connectors and account links.',
  'Track long-term goals for your Muse assistant.',
  'Suggested next actions from Muse.',
  'Search and consolidate Muse memory. Only shown for Muse accounts.',
  'Turn Muse skills on or off. Only shown for Muse accounts.',
  'Reset to defaults',
  'Could not save sidebar preferences.',
  'Open {panel}'
] as const

const LOCALES: ReadonlyArray<[Locale, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const slots = (text: string): string[] => (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}/g) ?? []).sort()
const HANGUL_SYLLABLE_RE = /[\uAC00-\uD7A3]/
const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/
const HAN_RE = /\p{Script=Han}/u

describe('sidebar visibility copy', () => {
  it('has a non-empty translation with matching placeholders in every locale', () => {
    for (const [locale, dictionary] of LOCALES) {
      for (const key of SIDEBAR_VISIBILITY_STRINGS) {
        const value = dictionary[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value?.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(slots(value ?? ''), `${locale} placeholders for ${key}`).toEqual(slots(key))
      }
    }
  })

  it('uses real Hangul syllables without Han or kana for every Korean string', () => {
    for (const key of SIDEBAR_VISIBILITY_STRINGS) {
      const value = KO[key]!
      expect(value, `ko ${key}`).not.toBe(key)
      expect(HANGUL_SYLLABLE_RE.test(value), `ko lacks Hangul syllables for ${key}`).toBe(true)
      expect(HAN_RE.test(value), `ko contains Han for ${key}`).toBe(false)
      expect(KANA_RE.test(value), `ko contains kana for ${key}`).toBe(false)
    }
  })

  it('uses Japanese kana and never falls back to English or Chinese-only copy', () => {
    // Established dictionary labels written purely in shinjitai kanji.
    const kanjiOnlyLabels: Record<string, string> = { Goals: '目標' }
    for (const key of SIDEBAR_VISIBILITY_STRINGS) {
      const value = JA[key]!
      expect(value, `ja ${key}`).not.toBe(key)
      if (Object.hasOwn(kanjiOnlyLabels, key)) {
        expect(value, `ja ${key}`).toBe(kanjiOnlyLabels[key])
        continue
      }
      expect(KANA_RE.test(value), `ja lacks kana for ${key}`).toBe(true)
    }
    expect(JA['Sidebar entries']).toBe('サイドバー項目')
    expect(KO['Sidebar entries']).toBe('사이드바 항목')
  })

  it('interpolates {panel} and preserves entry titles in all six locales', () => {
    const locales: Locale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
    for (const locale of locales) {
      const memory = translate(locale, 'Muse memory')
      expect(translate(locale, 'Open {panel}', { panel: memory })).toContain(memory)
      expect(translate(locale, 'Reconnect this account to load {panel}.', { panel: memory })).toContain(memory)
    }
    expect(translate('en', 'Open {panel}', { panel: 'Connectors' })).toBe('Open Connectors')
    expect(translate('zh', 'Sidebar entries')).toBe('界面精简（侧栏入口）')
    expect(translate('zh', 'Open {panel}', { panel: translate('zh', 'Muse memory') })).toBe('打开 Muse 记忆')
    expect(translate('zh', 'Reconnect this account to load {panel}.', { panel: translate('zh', 'Goals') })).toBe(
      '重新连接此账号以加载 长期目标。'
    )
  })
})
