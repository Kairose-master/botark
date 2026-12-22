import {
  SCHEDULE_CRON_MAX,
  SCHEDULE_TARGET_ID_MAX,
  SCHEDULE_TIMEZONE_MAX,
  type MissedRunPolicy,
  type ScheduleSkipReason,
  type ScheduleSpec,
  type ScheduleTarget,
  type ScheduleTargetKind
} from './schedules'

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const MAX_SEARCH_DAYS = 366 * 10
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const ZONE_NAME_RE = /^[A-Za-z0-9_+./-]+$/
const STRICT_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/i

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return 0
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function isValidCivilDateTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0
): boolean {
  return (
    Number.isInteger(year) &&
    year >= 1 &&
    year <= 9999 &&
    Number.isInteger(month) &&
    month >= 1 &&
    month <= 12 &&
    Number.isInteger(day) &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    Number.isInteger(hour) &&
    hour >= 0 &&
    hour <= 23 &&
    Number.isInteger(minute) &&
    minute >= 0 &&
    minute <= 59 &&
    Number.isInteger(second) &&
    second >= 0 &&
    second <= 59
  )
}

/** Strict ISO 8601 timestamp with explicit timezone; rejects rollovers like Feb 30 or sloppy strings like '50'. */
export function parseStrictIsoTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 40) return null
  const match = STRICT_ISO_RE.exec(value)
  if (!match) return null
  const [, y, mo, d, h, mi, s, , , oh, om] = match
  if (!isValidCivilDateTime(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s ?? 0))) return null
  if (oh !== undefined && (Number(oh) > 23 || Number(om) > 59)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
}

const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6
}

interface CronField {
  values: Uint8Array
  wildcard: boolean
}

export interface ParsedCron {
  minute: CronField
  hour: CronField
  dayOfMonth: CronField
  month: CronField
  dayOfWeek: CronField
  /** Sorted `hour * 60 + minute` pairs matching the hour/minute fields. */
  minutesOfDay: number[]
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

export function validateScheduleTarget(raw: unknown): ValidationResult<ScheduleTarget> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Schedule target must be an object' }
  }
  const record = raw as Record<string, unknown>
  const kind = record['kind']
  if (kind !== 'bot' && kind !== 'room') {
    return { ok: false, error: 'Schedule target kind must be bot or room' }
  }
  const id = record['id']
  if (!isValidScheduleIdentifier(id, SCHEDULE_TARGET_ID_MAX)) {
    return { ok: false, error: 'Schedule target id is invalid' }
  }
  return { ok: true, value: { kind: kind as ScheduleTargetKind, id } }
}

export function isValidScheduleIdentifier(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    /^[A-Za-z0-9_][A-Za-z0-9._:@-]*$/.test(value) &&
    !value.includes('..')
  )
}

export function isScheduleSkipReason(value: unknown): value is ScheduleSkipReason {
  return value === 'missed' || value === 'busy' || value === 'offline' || value === 'missing-target'
}

export function isMissedRunPolicy(value: unknown): value is MissedRunPolicy {
  return value === 'skip' || value === 'catch-up'
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const tz = value.trim()
  if (!tz || tz.length > SCHEDULE_TIMEZONE_MAX || tz !== value || !ZONE_NAME_RE.test(tz)) return false
  try {
    getFormatter(tz)
    return true
  } catch {
    return false
  }
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'short'
  })
  formatterCache.set(timeZone, formatter)
  return formatter
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6
}

function zonedParts(ms: number, formatter: Intl.DateTimeFormat): ZonedParts {
  let year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0, weekday = 0
  for (const part of formatter.formatToParts(ms)) {
    switch (part.type) {
      case 'year': year = Number(part.value); break
      case 'month': month = Number(part.value); break
      case 'day': day = Number(part.value); break
      case 'hour': hour = Number(part.value) % 24; break
      case 'minute': minute = Number(part.value); break
      case 'second': second = Number(part.value); break
      case 'weekday': weekday = WEEKDAY_INDEX[part.value] ?? 0; break
    }
  }
  return { year, month, day, hour, minute, second, weekday }
}

function wallAsUtc(parts: Pick<ZonedParts, 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second'>): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
}

function sameWallMinute(a: ZonedParts, year: number, month: number, day: number, hour: number, minute: number): boolean {
  return a.year === year && a.month === month && a.day === day && a.hour === hour && a.minute === minute
}

/**
 * Shared DST-safe local civil time resolver for both next-run math and UI
 * datetime-local inputs: first occurrence for folds, gap-end transition for gaps.
 */
export function resolveLocalCivilMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number | null {
  if (!isValidTimeZone(timeZone) || !isValidCivilDateTime(year, month, day, hour, minute)) return null
  return resolveLocalSlot(year, month, day, hour, minute, getFormatter(timeZone))
}

function offsetAt(ms: number, formatter: Intl.DateTimeFormat): number {
  const parts = zonedParts(ms, formatter)
  return wallAsUtc(parts) - Math.floor(ms / 1000) * 1000
}

/**
 * Resolve a local civil minute in `formatter`'s zone to its single canonical UTC
 * instant: the first real occurrence for fall-back folds (so repeated local
 * times never fire twice), or the exact gap-end transition for spring-forward
 * nonexistent times. Returns null only for unresolvable dates.
 */
function resolveLocalSlot(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  formatter: Intl.DateTimeFormat
): number | null {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  if (!Number.isFinite(guess)) return null
  const offset1 = offsetAt(guess, formatter)
  const t1 = guess - offset1
  if (sameWallMinute(zonedParts(t1, formatter), year, month, day, hour, minute)) return t1

  const offset2 = offsetAt(t1, formatter)
  if (offset2 !== offset1) {
    const t2 = guess - offset2
    if (sameWallMinute(zonedParts(t2, formatter), year, month, day, hour, minute)) return Math.min(t1, t2)

    // Spring-forward gap: t1 and t2 straddle the offset transition. Binary-search
    // the exact transition millisecond, then snap to whole seconds.
    let lo = Math.min(t1, t2)
    let hi = Math.max(t1, t2)
    const loOffset = offsetAt(lo, formatter)
    while (hi - lo > 1000) {
      const mid = Math.floor((lo + hi) / 2000) * 1000
      if (offsetAt(mid, formatter) === loOffset) lo = mid
      else hi = mid
    }
    return hi
  }
  return null
}

function parseFieldToken(raw: string, names: Record<string, number> | undefined, min: number, max: number): number | null {
  const key = raw.toLowerCase()
  if (names && Object.hasOwn(names, key)) return names[key]!
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) return null
  return value
}

function parseCronField(
  source: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  normalize?: (value: number) => number
): CronField | null {
  const size = max - min + 1
  const values = new Uint8Array(size)
  const wildcard = source === '*'
  for (const part of source.split(',')) {
    if (!part) return null
    const [rangePart, stepPart, extra] = part.split('/')
    if (extra !== undefined || !rangePart) return null
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null
      step = Number(stepPart)
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null
    }
    let start = min
    let end = max
    if (rangePart !== '*') {
      const bounds = rangePart.split('-')
      if (bounds.length > 2) return null
      const first = parseFieldToken(bounds[0]!, names, min, max)
      if (first === null) return null
      start = first
      end = bounds.length === 2 ? parseFieldToken(bounds[1]!, names, min, max) ?? -1 : stepPart !== undefined ? max : first
      if (end < start || end > max) return null
    } else if (stepPart === undefined && source !== '*') {
      // `*,5` is legal in POSIX cron; keep wildcard flag strictly for bare `*`.
    }
    for (let v = start; v <= end; v += step) {
      const normalized = normalize ? normalize(v) : v
      values[normalized - min] = 1
    }
  }
  return { values, wildcard }
}

const cronCache = new Map<string, ParsedCron | null>()

export function parseCronExpression(raw: unknown): ValidationResult<ParsedCron> {
  if (typeof raw !== 'string') return { ok: false, error: 'Cron expression must be a string' }
  const expression = raw.trim().replace(/\s+/g, ' ')
  if (!expression || expression.length > SCHEDULE_CRON_MAX) {
    return { ok: false, error: 'Cron expression must be 1–100 characters' }
  }
  const cached = cronCache.get(expression)
  if (cached !== undefined) {
    return cached ? { ok: true, value: cached } : { ok: false, error: 'Invalid cron expression' }
  }
  const fields = expression.split(' ')
  if (fields.length !== 5) return { ok: false, error: 'Cron expression must have 5 fields' }
  const minute = parseCronField(fields[0]!, 0, 59)
  const hour = parseCronField(fields[1]!, 0, 23)
  const dayOfMonth = parseCronField(fields[2]!, 1, 31)
  const month = parseCronField(fields[3]!, 1, 12, MONTH_NAMES)
  const dayOfWeek = parseCronField(fields[4]!, 0, 7, WEEKDAY_NAMES, (v) => (v === 7 ? 0 : v))
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) {
    cronCache.set(expression, null)
    return { ok: false, error: 'Invalid cron field value or step' }
  }
  const minutesOfDay: number[] = []
  for (let h = 0; h < 24; h++) {
    if (!hour.values[h]) continue
    for (let m = 0; m < 60; m++) {
      if (minute.values[m]) minutesOfDay.push(h * 60 + m)
    }
  }
  const parsed: ParsedCron = { minute, hour, dayOfMonth, month, dayOfWeek, minutesOfDay }
  // Reject impossible dates (e.g. Feb 31) at validation time.
  if (!nextCronMs(parsed, 'UTC', Date.UTC(2024, 0, 1))) {
    cronCache.set(expression, null)
    return { ok: false, error: 'Cron expression never matches a calendar date' }
  }
  cronCache.set(expression, parsed)
  return { ok: true, value: parsed }
}

export function validateScheduleSpec(raw: unknown): ValidationResult<ScheduleSpec> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Schedule must be an object' }
  }
  const record = raw as Record<string, unknown>
  switch (record['kind']) {
    case 'once': {
      const ms = parseStrictIsoTimestamp(record['at'])
      if (ms === null) {
        return { ok: false, error: 'One-time schedule requires a valid ISO timestamp' }
      }
      return { ok: true, value: { kind: 'once', at: new Date(ms).toISOString() } }
    }
    case 'interval': {
      const every = record['every']
      const unit = record['unit']
      if (unit !== 'minutes' && unit !== 'hours') {
        return { ok: false, error: 'Interval unit must be minutes or hours' }
      }
      const max = unit === 'minutes' ? 525_600 : 8_760
      if (typeof every !== 'number' || !Number.isInteger(every) || every < 1 || every > max) {
        return { ok: false, error: `Interval must be a whole number between 1 and ${max} ${unit}` }
      }
      return { ok: true, value: { kind: 'interval', every, unit } }
    }
    case 'daily':
    case 'weekdays': {
      const time = record['time']
      if (typeof time !== 'string' || !TIME_RE.test(time)) {
        return { ok: false, error: 'Time must be in 24-hour HH:mm format' }
      }
      return { ok: true, value: { kind: record['kind'], time } }
    }
    case 'weekly': {
      const time = record['time']
      const dayOfWeek = record['dayOfWeek']
      if (typeof time !== 'string' || !TIME_RE.test(time)) {
        return { ok: false, error: 'Time must be in 24-hour HH:mm format' }
      }
      if (typeof dayOfWeek !== 'number' || !Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
        return { ok: false, error: 'Day of week must be between 0 (Sunday) and 6 (Saturday)' }
      }
      return { ok: true, value: { kind: 'weekly', time, dayOfWeek } }
    }
    case 'cron': {
      const expression = record['expression']
      const parsed = parseCronExpression(expression)
      if (!parsed.ok) return parsed
      return { ok: true, value: { kind: 'cron', expression: (expression as string).trim().replace(/\s+/g, ' ') } }
    }
    default:
      return { ok: false, error: 'Unknown schedule kind' }
  }
}

function cronDayMatches(cron: ParsedCron, month: number, day: number, weekday: number): boolean {
  if (!cron.month.values[month - 1]) return false
  const domMatch = cron.dayOfMonth.values[day - 1] === 1
  const dowMatch = cron.dayOfWeek.values[weekday] === 1
  if (!cron.dayOfMonth.wildcard && !cron.dayOfWeek.wildcard) return domMatch || dowMatch
  return domMatch && dowMatch
}

function nextCronMs(cron: ParsedCron, timeZone: string, refMs: number): number | null {
  const formatter = getFormatter(timeZone)
  const start = zonedParts(refMs, formatter)
  let dayCursor = Date.UTC(start.year, start.month - 1, start.day)
  const limit = dayCursor + MAX_SEARCH_DAYS * 86_400_000
  let firstDay = true
  while (dayCursor <= limit) {
    const date = new Date(dayCursor)
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth() + 1
    const day = date.getUTCDate()
    // Fast-skip entire non-matching months so 8-year Feb-29 century gaps stay O(months).
    if (!cron.month.values[month - 1]) {
      dayCursor = Date.UTC(year, month, 1)
      firstDay = false
      continue
    }
    const weekday = date.getUTCDay()
    if (cronDayMatches(cron, month, day, weekday)) {
      const firstMinuteToday = firstDay ? start.hour * 60 + start.minute : 0
      for (const minuteOfDay of cron.minutesOfDay) {
        if (minuteOfDay < firstMinuteToday) continue
        const hour = Math.floor(minuteOfDay / 60)
        const minute = minuteOfDay % 60
        const slot = resolveLocalSlot(year, month, day, hour, minute, formatter)
        if (slot !== null && slot > refMs) return slot
      }
    }
    firstDay = false
    dayCursor += 86_400_000
  }
  return null
}

function parseHHmm(time: string): [number, number] {
  return [Number(time.slice(0, 2)), Number(time.slice(3, 5))]
}

function nextPresetMs(
  spec: Extract<ScheduleSpec, { kind: 'daily' | 'weekdays' | 'weekly' }>,
  timeZone: string,
  refMs: number
): number | null {
  const formatter = getFormatter(timeZone)
  const [hour, minute] = parseHHmm(spec.time)
  const start = zonedParts(refMs, formatter)
  let dayCursor = Date.UTC(start.year, start.month - 1, start.day)
  for (let i = 0; i < 14; i++, dayCursor += 86_400_000) {
    const date = new Date(dayCursor)
    const weekday = date.getUTCDay()
    if (spec.kind === 'weekdays' && (weekday === 0 || weekday === 6)) continue
    if (spec.kind === 'weekly' && weekday !== spec.dayOfWeek) continue
    const slot = resolveLocalSlot(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, formatter)
    if (slot !== null && slot > refMs) return slot
  }
  return null
}

/** Next canonical run instant strictly after `refMs`, or null when exhausted/invalid. */
export function computeNextRunAt(spec: ScheduleSpec, timeZone: string, refMs: number): string | null {
  const validated = validateScheduleSpec(spec)
  if (!validated.ok || !isValidTimeZone(timeZone) || !Number.isFinite(refMs)) return null
  const next = computeNextRunMs(validated.value, timeZone, refMs)
  return next === null ? null : new Date(next).toISOString()
}

export function computeNextRunMs(spec: ScheduleSpec, timeZone: string, refMs: number): number | null {
  switch (spec.kind) {
    case 'once': {
      const at = Date.parse(spec.at)
      return Number.isFinite(at) && at > refMs ? at : null
    }
    case 'interval': {
      const step = spec.every * (spec.unit === 'hours' ? HOUR_MS : MINUTE_MS)
      return (Math.floor(refMs / step) + 1) * step
    }
    case 'daily':
    case 'weekdays':
    case 'weekly':
      return nextPresetMs(spec, timeZone, refMs)
    case 'cron': {
      const parsed = parseCronExpression(spec.expression)
      return parsed.ok ? nextCronMs(parsed.value, timeZone, refMs) : null
    }
  }
}
