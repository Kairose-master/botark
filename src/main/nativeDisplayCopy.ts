import { app } from 'electron'

import { JA } from '@shared/i18n.ja'
import { ES } from '@shared/i18n.es'
import { KO } from '@shared/i18n.ko'
import { CA } from '@shared/i18n.ca'

import { displayLocaleFromTag, isDisplayLocale, type DisplayLocale } from '@shared/displayLocale'

let rendererLocale: DisplayLocale | undefined
const localeListeners = new Set<(locale: DisplayLocale) => void>()

/** Subscribe to renderer display-locale changes (e.g. to refresh an open secondary window). */
export function onNativeDisplayLocaleChange(listener: (locale: DisplayLocale) => void): () => void {
  localeListeners.add(listener)
  return () => {
    localeListeners.delete(listener)
  }
}

/** A valid, changed preference returns true so the app can refresh its existing menu. */
export function setNativeDisplayLocale(value: unknown): boolean {
  if (!isDisplayLocale(value) || value === rendererLocale) return false
  rendererLocale = value
  for (const listener of localeListeners) {
    try {
      listener(value)
    } catch {
      /* listeners must not break locale sync */
    }
  }
  return true
}

export function getNativeDisplayLocale(): DisplayLocale {
  if (rendererLocale) return rendererLocale
  try {
    return displayLocaleFromTag(app.getLocale()) ?? 'en'
  } catch { return 'en' }
}

/** Native UI follows the in-app preference once the primary renderer has loaded it. */
export function nativeDisplayCopy(zh: string, en: string, values?: unknown[]): string {
  const locale = getNativeDisplayLocale()
  const text = locale === 'zh' ? zh : locale === 'ja' ? (JA[en] ?? en) : locale === 'es' ? (ES[en] ?? en) : locale === 'ko' ? (KO[en] ?? en) : locale === 'ca' ? (CA[en] ?? en) : en
  return values ? text.replace(/\{(\d+)\}/g, (part, i: string) => (
    Object.hasOwn(values, i) ? String(values[Number(i)]) : part
  )) : text
}
