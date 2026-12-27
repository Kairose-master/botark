import type { DisplayLocale } from '@shared/displayLocale'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { ZH } from '@/lib/i18n.zh'

/** Every user-facing string in the update popup (and the banner's link back to it). */
export const UPDATE_WINDOW_COPY_KEYS = [
  'BotArk Update',
  'Update available',
  'Current version: {version}',
  'What’s new',
  'No release notes were provided for this version.',
  'Release notes were shortened to fit this window.',
  'Update now',
  'Remind me later',
  'Skip this version',
  'Restart to update',
  'Downloading…',
  'Downloading update… {percent}%',
  'Preparing download…',
  'Download progress',
  'Installing update…',
  'Update downloaded. Restart to finish installing.',
  'Opens the download page in your browser.',
  'Opened the download page in your browser.',
  'You previously skipped this version.',
  'Update failed: {message}'
] as const

export type UpdateWindowCopyKey = (typeof UPDATE_WINDOW_COPY_KEYS)[number]

const DICTIONARIES: Record<Exclude<DisplayLocale, 'en'>, Record<string, string>> = {
  zh: ZH,
  ja: JA,
  es: ES,
  ko: KO,
  ca: CA
}

export function updateWindowText(
  locale: DisplayLocale,
  key: UpdateWindowCopyKey,
  vars?: Record<string, string | number>
): string {
  const template = locale === 'en' ? key : (DICTIONARIES[locale][key] ?? key)
  if (!vars) return template
  return template.replace(/\{([^{}]+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : placeholder
  )
}

export function htmlLang(locale: DisplayLocale): string {
  if (locale === 'zh') return 'zh-CN'
  if (locale === 'es') return 'es-ES'
  return locale
}
