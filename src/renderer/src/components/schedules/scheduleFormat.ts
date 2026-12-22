import { isValidTimeZone, parseStrictIsoTimestamp, resolveLocalCivilMs } from '@shared/scheduleTime'
import type { ScheduleItem, ScheduleRunEntry, ScheduleSpec, ScheduleTarget } from '@shared/schedules'
import type { TFn } from '@/lib/i18n'
import type { Locale } from '@/store/prefsStore'

const DATETIME_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

const WEEKDAY_KEYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const

export const COMMON_TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Asia/Kolkata',
  'Australia/Sydney'
] as const

export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function weekdayLabel(dayOfWeek: number, tr: TFn): string {
  return tr(WEEKDAY_KEYS[dayOfWeek] ?? 'Sunday')
}

export function formatScheduleTimestamp(iso: string, locale: Locale, timeZone?: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const localeTag = locale === 'zh' ? 'zh-CN' : locale
  try {
    return new Intl.DateTimeFormat(localeTag, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {})
    }).format(ms)
  } catch {
    return new Date(ms).toLocaleString()
  }
}

export function formatScheduleSpec(spec: ScheduleSpec, timezone: string, tr: TFn, locale: Locale = 'en'): string {
  switch (spec.kind) {
    case 'once':
      return `${tr('Once at {time}', { time: formatScheduleTimestamp(spec.at, locale, timezone) })} · ${timezone}`
    case 'interval':
      return spec.unit === 'hours'
        ? `${tr('Every {count} hours', { count: spec.every })} · ${timezone}`
        : `${tr('Every {count} minutes', { count: spec.every })} · ${timezone}`
    case 'daily':
      return `${tr('Daily at {time}', { time: spec.time })} · ${timezone}`
    case 'weekdays':
      return `${tr('Weekdays at {time}', { time: spec.time })} · ${timezone}`
    case 'weekly':
      return `${tr('Weekly on {day} at {time}', { day: weekdayLabel(spec.dayOfWeek, tr), time: spec.time })} · ${timezone}`
    case 'cron':
      return `${tr('Cron {expression}', { expression: spec.expression })} · ${timezone}`
  }
}

export function formatRunStatusLabel(entry: Pick<ScheduleRunEntry, 'status' | 'reason'>, tr: TFn): string {
  if (entry.status === 'ok') return tr('OK')
  if (entry.status === 'error') return tr('Error')
  switch (entry.reason) {
    case 'busy':
      return tr('Skipped · Busy')
    case 'offline':
      return tr('Skipped · Offline')
    case 'missed':
      return tr('Skipped · Missed')
    case 'missing-target':
      return tr('Skipped · Missing target')
    default:
      return tr('Skipped')
  }
}

export function resolveScheduleTargetLabel(
  target: ScheduleTarget,
  bots: readonly { id: string; name: string }[],
  rooms: readonly { id: string; title: string }[],
  tr: TFn
): string {
  if (target.kind === 'bot') {
    return bots.find((bot) => bot.id === target.id)?.name || tr('Missing bot')
  }
  return rooms.find((room) => room.id === target.id)?.title || tr('Missing room')
}

export function nextSchedulesPreview(schedules: readonly ScheduleItem[], limit = 3): ScheduleItem[] {
  return schedules
    .filter((item) => item.enabled && item.nextRunAt !== null)
    .slice()
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
    .slice(0, Math.max(0, limit))
}

/** Format an ISO timestamp for `<input type="datetime-local">` in `timeZone`; falls back to UTC if invalid. */
export function isoToZonedInput(iso: string, timeZone: string): string {
  const ms = parseStrictIsoTimestamp(iso) ?? Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC'
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(ms)
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00'
    const hour = String(Number(get('hour')) % 24).padStart(2, '0')
    return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}`
  } catch {
    return new Date(ms).toISOString().slice(0, 16)
  }
}

/**
 * Parse `<input type="datetime-local">` in `timeZone` without ever throwing on
 * partial/invalid zones. Returns '' when the zone or calendar date is invalid,
 * and uses gap-end / first-fold DST semantics from `scheduleTime`.
 */
export function zonedInputToIso(input: string, timeZone: string): string {
  if (!isValidTimeZone(timeZone)) return ''
  const match = DATETIME_LOCAL_RE.exec(input)
  if (!match) return ''
  const [, y, mo, d, h, mi] = match
  const ms = resolveLocalCivilMs(Number(y), Number(mo), Number(d), Number(h), Number(mi), timeZone)
  return ms === null ? '' : new Date(ms).toISOString()
}
