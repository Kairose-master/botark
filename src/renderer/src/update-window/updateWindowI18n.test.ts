import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { ZH } from '@/lib/i18n.zh'
import { UPDATE_WINDOW_COPY_KEYS, htmlLang, updateWindowText } from './updateWindowCopy'

const HANGUL_SYLLABLE_RE = /[\uac00-\ud7a3]/
const HANGUL_JAMO_RE = /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\ud7b0-\ud7ff]/
const HAN_RE = /[\u4e00-\u9fff]/
const KANA_RE = /[\u3040-\u30ff]/
const HALFWIDTH_KANA_RE = /[\uff61-\uff9f]/
const KO_FORMAL_RE = /습니다|합니다|십시오|하시오/
// Simplified-only codepoints that a Japanese translation of update copy might slip into.
const JA_SIMPLIFIED_TRAP_RE = /[现后为这请开关门问时间车马买读听电脑网络线页启动过]/

function placeholders(text: string): string[] {
  return (text.match(/\{[^{}]+\}/g) ?? []).sort()
}

describe('update window 6-locale copy parity', () => {
  const dictionaries: Array<[string, Record<string, string>]> = [
    ['zh', ZH],
    ['ja', JA],
    ['es', ES],
    ['ko', KO],
    ['ca', CA]
  ]

  it('has unique keys and non-empty translations with matching placeholders in every locale', () => {
    expect(new Set(UPDATE_WINDOW_COPY_KEYS).size).toBe(UPDATE_WINDOW_COPY_KEYS.length)
    for (const [locale, dict] of dictionaries) {
      for (const key of UPDATE_WINDOW_COPY_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(placeholders(value!), `${locale} placeholders for ${key}`).toEqual(placeholders(key))
        if (key.includes('BotArk')) expect(value, `${locale} dropped BotArk in ${key}`).toContain('BotArk')
      }
    }
  })

  it('translates (does not echo English) in zh, ja, es, ko, and ca', () => {
    for (const key of UPDATE_WINDOW_COPY_KEYS) {
      expect(updateWindowText('en', key)).toBe(key)
      expect(HAN_RE.test(ZH[key]!), `zh not translated: ${key}`).toBe(true)
      expect(KANA_RE.test(JA[key]!) || HAN_RE.test(JA[key]!), `ja not translated: ${key}`).toBe(true)
      expect(HANGUL_SYLLABLE_RE.test(KO[key]!), `ko not translated: ${key}`).toBe(true)
      expect(ES[key], `es not translated: ${key}`).not.toBe(key)
      expect(CA[key], `ca not translated: ${key}`).not.toBe(key)
    }
  })

  it('keeps Korean copy at the syllable level: precomposed Hangul only, no Han/Kana/jamo, polite 해요체', () => {
    for (const key of UPDATE_WINDOW_COPY_KEYS) {
      const value = KO[key]!
      expect(HAN_RE.test(value), `ko Han in ${key}: ${value}`).toBe(false)
      expect(KANA_RE.test(value), `ko Kana in ${key}: ${value}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(value), `ko isolated jamo in ${key}: ${value}`).toBe(false)
      expect(KO_FORMAL_RE.test(value), `ko 합쇼체 in ${key}: ${value}`).toBe(false)
      // No accidental double spaces from dropped syllables.
      expect(value.includes('  '), `ko double space in ${key}: ${value}`).toBe(false)
    }
    expect(KO['Update now']).toBe('지금 업데이트')
    expect(KO['Remind me later']).toBe('나중에 다시 알림')
    expect(KO['Skip this version']).toBe('이 버전 건너뛰기')
    expect(KO['Restart to update']).toBe('다시 시작하여 업데이트')
    expect(KO['You previously skipped this version.']).toBe('이전에 건너뛴 버전이에요.')
  })

  it('keeps Japanese copy free of Simplified-only kanji, Hangul, and half-width kana', () => {
    for (const key of UPDATE_WINDOW_COPY_KEYS) {
      const value = JA[key]!
      expect(JA_SIMPLIFIED_TRAP_RE.test(value), `ja Simplified-only char in ${key}: ${value}`).toBe(false)
      expect(HANGUL_SYLLABLE_RE.test(value), `ja Hangul in ${key}: ${value}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(value), `ja half-width kana in ${key}: ${value}`).toBe(false)
    }
    expect(JA['Update now']).toBe('今すぐアップデート')
    expect(JA['Remind me later']).toBe('後で通知する')
    expect(JA['Skip this version']).toBe('このバージョンをスキップ')
  })

  it('interpolates every placeholder in all 6 locales without leaving braces behind', () => {
    for (const locale of ['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const) {
      expect(htmlLang(locale).length).toBeGreaterThanOrEqual(2)
      for (const key of UPDATE_WINDOW_COPY_KEYS) {
        const vars = Object.fromEntries(placeholders(key).map((slot) => [slot.slice(1, -1), 'X']))
        const rendered = updateWindowText(locale, key, vars)
        expect(rendered, `${locale} ${key}`).not.toMatch(/\{[^{}]+\}/)
      }
    }
  })
})
