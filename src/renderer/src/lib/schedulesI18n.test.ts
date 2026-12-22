import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { SCHEDULE_COPY_KEYS } from '@/components/schedules/scheduleCopy'
import { ZH } from './i18n.zh'
import { translate } from './i18n'

function placeholders(text: string): string[] {
  return (text.match(/\{[^{}]+\}/g) ?? []).sort()
}

describe('Schedules 6-locale copy parity', () => {
  it('translates every schedule UI/notification key in zh, ja, es, ko, and ca with matching placeholders', () => {
    const dictionaries: Array<[string, Record<string, string>]> = [
      ['zh', ZH],
      ['ja', JA],
      ['es', ES],
      ['ko', KO],
      ['ca', CA]
    ]
    for (const [locale, dict] of dictionaries) {
      for (const key of SCHEDULE_COPY_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(placeholders(value!), `${locale} placeholders for ${key}`).toEqual(placeholders(key))
      }
    }
    expect(translate('en', 'Schedules')).toBe('Schedules')
    expect(translate('zh', 'Schedules')).not.toBe('Schedules')
  })
})
