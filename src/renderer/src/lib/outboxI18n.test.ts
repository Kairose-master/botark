import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { OUTBOX_COPY_KEYS, outboxPauseReasonLabel, outboxStatusLabel } from '@/components/outbox/outboxCopy'
import { ZH } from './i18n.zh'
import { translate } from './i18n'

function placeholders(text: string): string[] {
  return (text.match(/\{[^{}]+\}/g) ?? []).sort()
}

describe('Outbox & watch 6-locale copy parity', () => {
  it('translates every outbox and watch UI/notification key in zh, ja, es, ko, and ca with matching placeholders', () => {
    const dictionaries: Array<[string, Record<string, string>]> = [
      ['zh', ZH],
      ['ja', JA],
      ['es', ES],
      ['ko', KO],
      ['ca', CA]
    ]
    for (const [locale, dict] of dictionaries) {
      for (const key of OUTBOX_COPY_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(placeholders(value!), `${locale} placeholders for ${key}`).toEqual(placeholders(key))
      }
    }
    expect(translate('en', 'Queue follow-up')).toBe('Queue follow-up')
    expect(translate('zh', 'Queue follow-up')).not.toBe('Queue follow-up')
    for (const locale of ['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const) {
      const tr = (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars)
      expect(outboxStatusLabel('queued', tr).length).toBeGreaterThan(0)
      expect(outboxPauseReasonLabel('stopped', tr).length).toBeGreaterThan(0)
      expect(tr('{count} queued', { count: 3 })).not.toContain('{count}')
    }
  })
})
