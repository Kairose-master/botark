import { sanitizeNotificationText } from './notifications'
import {
  computeNextRunAt,
  isMissedRunPolicy,
  isScheduleSkipReason,
  isValidScheduleIdentifier,
  isValidTimeZone,
  parseStrictIsoTimestamp,
  validateScheduleSpec,
  validateScheduleTarget,
  type ValidationResult
} from './scheduleTime'

export const SCHEDULES_CHANNEL = 'botark:schedules'
export const SCHEDULES_CHANGED_CHANNEL = 'botark:schedules:changed'
export const SCHEDULES_DISPATCH_CHANNEL = 'botark:schedules:dispatch'

export const SCHEDULE_NAME_MAX = 120
export const SCHEDULE_PROMPT_MAX = 8_000
export const SCHEDULE_ID_MAX = 128
export const SCHEDULE_TARGET_ID_MAX = 256
export const SCHEDULE_TIMEZONE_MAX = 64
export const SCHEDULE_CRON_MAX = 100
export const SCHEDULE_DETAIL_MAX = 500
export const SCHEDULE_MAX_COUNT = 200
export const SCHEDULE_HISTORY_LIMIT = 50
export const SCHEDULE_DEFAULT_GRACE_MINUTES = 15
export const SCHEDULE_MAX_GRACE_MINUTES = 1_440

export type ScheduleTargetKind = 'bot' | 'room'

export interface ScheduleTarget {
  kind: ScheduleTargetKind
  id: string
}

export type ScheduleSpec =
  | { kind: 'once'; at: string }
  | { kind: 'interval'; every: number; unit: 'minutes' | 'hours' }
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'weekly'; time: string; dayOfWeek: number }
  | { kind: 'cron'; expression: string }

export type MissedRunPolicy = 'skip' | 'catch-up'
export type ScheduleRunStatus = 'ok' | 'error' | 'skipped'
export type ScheduleSkipReason = 'missed' | 'busy' | 'offline' | 'missing-target'
export type ScheduleRunTrigger = 'scheduled' | 'manual'

export interface ScheduleRunEntry {
  runId: string
  firedAt: string
  finishedAt: string
  status: ScheduleRunStatus
  trigger?: ScheduleRunTrigger
  reason?: string
  detail?: string
}

export interface ScheduleItem {
  id: string
  name: string
  target: ScheduleTarget
  prompt: string
  schedule: ScheduleSpec
  timezone: string
  enabled: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  /** Canonical ISO slot already claimed, so reloads/concurrent ticks never double-fire a slot. */
  lastFiredSlot: string | null
  missedRunPolicy: MissedRunPolicy
  graceMinutes: number
  createdAt: string
  updatedAt: string
}

export interface SchedulesStateView {
  schedules: ScheduleItem[]
  history: Record<string, ScheduleRunEntry[]>
}

export interface ScheduleDraft {
  name: string
  target: ScheduleTarget
  prompt: string
  schedule: ScheduleSpec
  timezone: string
  enabled?: boolean
  missedRunPolicy?: MissedRunPolicy
  graceMinutes?: number
}

export interface ScheduleDispatchRequest {
  scheduleId: string
  runId: string
  target: ScheduleTarget
  prompt: string
  firedAt: string
  trigger: ScheduleRunTrigger
}

export type ScheduleRunResult =
  | { scheduleId: string; runId: string; status: 'ok'; detail?: string }
  | { scheduleId: string; runId: string; status: 'error'; detail: string }
  | { scheduleId: string; runId: string; status: 'skipped'; reason: ScheduleSkipReason; detail?: string }

/** Distributive omit so the `status` discriminant (and skip `reason`) survives. */
export type ScheduleRunOutcome = ScheduleRunResult extends infer R
  ? R extends ScheduleRunResult
    ? Omit<R, 'scheduleId' | 'runId'>
    : never
  : never

export type SchedulesRequest =
  | { op: 'list' }
  | { op: 'create'; draft: ScheduleDraft }
  | { op: 'update'; id: string; draft: ScheduleDraft }
  | { op: 'setEnabled'; id: string; enabled: boolean }
  | { op: 'runNow'; id: string }
  | { op: 'delete'; id: string }
  | { op: 'rendererReady' }
  | { op: 'ackRun'; scheduleId: string; runId: string }
  | { op: 'completeRun'; result: ScheduleRunResult }

export interface SchedulesBridge {
  request(request: SchedulesRequest): Promise<SchedulesStateView>
  onChanged(listener: (state: SchedulesStateView) => void): () => void
  onDispatch(listener: (request: ScheduleDispatchRequest) => void): () => void
}

export interface SchedulesDocument extends SchedulesStateView {
  version: 1
  runSeq: number
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw))
}

function cleanText(value: string, maxChars: number): string {
  return sanitizeNotificationText(value, maxChars)
}

function cleanIso(value: unknown): string | null {
  const ms = parseStrictIsoTimestamp(value)
  return ms === null ? null : new Date(ms).toISOString()
}

export function validateScheduleDraft(raw: unknown): ValidationResult<ScheduleDraft> {
  if (!isRecord(raw)) return { ok: false, error: 'Schedule draft must be an object' }
  const name = typeof raw['name'] === 'string' ? raw['name'].trim() : ''
  if (!name || Array.from(name).length > SCHEDULE_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, error: `Name must be 1–${SCHEDULE_NAME_MAX} characters without control characters` }
  }
  const target = validateScheduleTarget(raw['target'])
  if (!target.ok) return target
  const prompt = typeof raw['prompt'] === 'string' ? raw['prompt'].trim() : ''
  if (!prompt || Array.from(prompt).length > SCHEDULE_PROMPT_MAX || prompt.includes('\u0000')) {
    return { ok: false, error: `Prompt must be 1–${SCHEDULE_PROMPT_MAX} characters` }
  }
  const schedule = validateScheduleSpec(raw['schedule'])
  if (!schedule.ok) return schedule
  const timezone = raw['timezone']
  if (!isValidTimeZone(timezone)) return { ok: false, error: 'Timezone must be a valid IANA zone' }
  if (raw['enabled'] !== undefined && typeof raw['enabled'] !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' }
  }
  const missedRunPolicy = raw['missedRunPolicy'] ?? 'skip'
  if (!isMissedRunPolicy(missedRunPolicy)) {
    return { ok: false, error: 'missedRunPolicy must be skip or catch-up' }
  }
  const graceMinutes = raw['graceMinutes'] ?? SCHEDULE_DEFAULT_GRACE_MINUTES
  if (
    typeof graceMinutes !== 'number' ||
    !Number.isInteger(graceMinutes) ||
    graceMinutes < 0 ||
    graceMinutes > SCHEDULE_MAX_GRACE_MINUTES
  ) {
    return { ok: false, error: `graceMinutes must be a whole number between 0 and ${SCHEDULE_MAX_GRACE_MINUTES}` }
  }
  return {
    ok: true,
    value: {
      name,
      target: target.value,
      prompt,
      schedule: schedule.value,
      timezone,
      enabled: raw['enabled'] ?? true,
      missedRunPolicy,
      graceMinutes
    }
  }
}

export function parseScheduleRunResult(raw: unknown): ValidationResult<ScheduleRunResult> {
  if (!isRecord(raw)) return { ok: false, error: 'Run result must be an object' }
  const scheduleId = raw['scheduleId']
  const runId = raw['runId']
  if (!isValidScheduleIdentifier(scheduleId, SCHEDULE_ID_MAX) || !isValidScheduleIdentifier(runId, SCHEDULE_ID_MAX)) {
    return { ok: false, error: 'Invalid scheduleId or runId' }
  }
  const detail = typeof raw['detail'] === 'string' ? cleanText(raw['detail'], SCHEDULE_DETAIL_MAX) : undefined
  switch (raw['status']) {
    case 'ok':
      return { ok: true, value: { scheduleId, runId, status: 'ok', ...(detail ? { detail } : {}) } }
    case 'error':
      if (!detail) return { ok: false, error: 'Error result requires detail' }
      return { ok: true, value: { scheduleId, runId, status: 'error', detail } }
    case 'skipped': {
      const reason = raw['reason']
      if (!isScheduleSkipReason(reason)) return { ok: false, error: 'Invalid skip reason' }
      return { ok: true, value: { scheduleId, runId, status: 'skipped', reason, ...(detail ? { detail } : {}) } }
    }
    default:
      return { ok: false, error: 'Invalid run status' }
  }
}

export function parseSchedulesRequest(raw: unknown): SchedulesRequest {
  if (!isRecord(raw)) throw new TypeError('Invalid schedules request')
  switch (raw['op']) {
    case 'list':
      return { op: 'list' }
    case 'rendererReady':
      return { op: 'rendererReady' }
    case 'create': {
      const draft = validateScheduleDraft(raw['draft'])
      if (!draft.ok) throw new TypeError(draft.error)
      return { op: 'create', draft: draft.value }
    }
    case 'update': {
      const id = raw['id']
      if (!isValidScheduleIdentifier(id, SCHEDULE_ID_MAX)) throw new TypeError('Invalid schedule id')
      const draft = validateScheduleDraft(raw['draft'])
      if (!draft.ok) throw new TypeError(draft.error)
      return { op: 'update', id, draft: draft.value }
    }
    case 'setEnabled': {
      const id = raw['id']
      if (!isValidScheduleIdentifier(id, SCHEDULE_ID_MAX) || typeof raw['enabled'] !== 'boolean') {
        throw new TypeError('Invalid setEnabled request')
      }
      return { op: 'setEnabled', id, enabled: raw['enabled'] }
    }
    case 'runNow':
    case 'delete': {
      const id = raw['id']
      if (!isValidScheduleIdentifier(id, SCHEDULE_ID_MAX)) throw new TypeError('Invalid schedule id')
      return { op: raw['op'], id }
    }
    case 'ackRun': {
      const scheduleId = raw['scheduleId']
      const runId = raw['runId']
      if (!isValidScheduleIdentifier(scheduleId, SCHEDULE_ID_MAX) || !isValidScheduleIdentifier(runId, SCHEDULE_ID_MAX)) {
        throw new TypeError('Invalid ackRun request')
      }
      return { op: 'ackRun', scheduleId, runId }
    }
    case 'completeRun': {
      const result = parseScheduleRunResult(raw['result'])
      if (!result.ok) throw new TypeError(result.error)
      return { op: 'completeRun', result: result.value }
    }
    default:
      throw new TypeError('Unknown schedules operation')
  }
}

export function sanitizeScheduleDispatchRequest(raw: unknown): ScheduleDispatchRequest | null {
  if (!isRecord(raw)) return null
  const scheduleId = raw['scheduleId']
  const runId = raw['runId']
  const firedAt = cleanIso(raw['firedAt'])
  const trigger = raw['trigger']
  const target = validateScheduleTarget(raw['target'])
  const prompt = typeof raw['prompt'] === 'string' ? raw['prompt'].trim() : ''
  if (
    !isValidScheduleIdentifier(scheduleId, SCHEDULE_ID_MAX) ||
    !isValidScheduleIdentifier(runId, SCHEDULE_ID_MAX) ||
    !firedAt ||
    (trigger !== 'scheduled' && trigger !== 'manual') ||
    !target.ok ||
    !prompt ||
    Array.from(prompt).length > SCHEDULE_PROMPT_MAX
  ) {
    return null
  }
  return { scheduleId, runId, target: target.value, prompt, firedAt, trigger }
}

function normalizeRunEntry(raw: unknown): ScheduleRunEntry | null {
  if (!isRecord(raw)) return null
  const runId = raw['runId']
  const firedAt = cleanIso(raw['firedAt'])
  const finishedAt = cleanIso(raw['finishedAt']) ?? firedAt
  const status = raw['status']
  if (
    !isValidScheduleIdentifier(runId, SCHEDULE_ID_MAX) ||
    !firedAt ||
    !finishedAt ||
    (status !== 'ok' && status !== 'error' && status !== 'skipped')
  ) {
    return null
  }
  const reason = isScheduleSkipReason(raw['reason']) ? raw['reason'] : undefined
  const detail = typeof raw['detail'] === 'string' ? cleanText(raw['detail'], SCHEDULE_DETAIL_MAX) : undefined
  const trigger = raw['trigger'] === 'manual' ? 'manual' : raw['trigger'] === 'scheduled' ? 'scheduled' : undefined
  return {
    runId,
    firedAt,
    finishedAt,
    status,
    ...(trigger ? { trigger } : {}),
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {})
  }
}

function normalizeScheduleItem(raw: unknown, nowMs: number, defaultEnabled: boolean): ScheduleItem | null {
  if (!isRecord(raw)) return null
  const id = raw['id']
  const target = validateScheduleTarget(raw['target'])
  if (!isValidScheduleIdentifier(id, SCHEDULE_ID_MAX) || !target.ok) return null

  const nowIso = new Date(nowMs).toISOString()
  const rawName = typeof raw['name'] === 'string' ? raw['name'].trim() : ''
  const name = rawName ? cleanText(rawName, SCHEDULE_NAME_MAX) || 'Untitled schedule' : 'Untitled schedule'
  const rawPrompt = typeof raw['prompt'] === 'string' ? raw['prompt'].trim() : ''
  const promptValid = Boolean(rawPrompt) && Array.from(rawPrompt).length <= SCHEDULE_PROMPT_MAX && !rawPrompt.includes('\u0000')
  const spec = validateScheduleSpec(raw['schedule'])
  const tzValid = isValidTimeZone(raw['timezone'])
  const timezone = tzValid ? (raw['timezone'] as string) : 'UTC'
  const validDefinition = promptValid && spec.ok && tzValid
  const enabled = defaultEnabled && raw['enabled'] === true && validDefinition
  const schedule: ScheduleSpec = spec.ok ? spec.value : { kind: 'daily', time: '09:00' }

  let nextRunAt: string | null = null
  if (enabled) {
    nextRunAt = cleanIso(raw['nextRunAt'])
    if (!nextRunAt) {
      // Preserve a past `once.at` so the startup tick applies missed-run policy.
      nextRunAt = schedule.kind === 'once' ? schedule.at : computeNextRunAt(schedule, timezone, nowMs)
    }
    if (!nextRunAt) {
      return {
        id,
        name,
        target: target.value,
        prompt: promptValid ? rawPrompt : '',
        schedule,
        timezone,
        enabled: false,
        nextRunAt: null,
        lastRunAt: cleanIso(raw['lastRunAt']),
        lastFiredSlot: cleanIso(raw['lastFiredSlot']),
        missedRunPolicy: isMissedRunPolicy(raw['missedRunPolicy']) ? raw['missedRunPolicy'] : 'skip',
        graceMinutes:
          typeof raw['graceMinutes'] === 'number' &&
          Number.isInteger(raw['graceMinutes']) &&
          raw['graceMinutes'] >= 0 &&
          raw['graceMinutes'] <= SCHEDULE_MAX_GRACE_MINUTES
            ? raw['graceMinutes']
            : SCHEDULE_DEFAULT_GRACE_MINUTES,
        createdAt: cleanIso(raw['createdAt']) ?? nowIso,
        updatedAt: cleanIso(raw['updatedAt']) ?? nowIso
      }
    }
  }

  return {
    id,
    name,
    target: target.value,
    prompt: promptValid ? rawPrompt : '',
    schedule,
    timezone,
    enabled,
    nextRunAt,
    lastRunAt: cleanIso(raw['lastRunAt']),
    lastFiredSlot: cleanIso(raw['lastFiredSlot']),
    missedRunPolicy: isMissedRunPolicy(raw['missedRunPolicy']) ? raw['missedRunPolicy'] : 'skip',
    graceMinutes:
      typeof raw['graceMinutes'] === 'number' &&
      Number.isInteger(raw['graceMinutes']) &&
      raw['graceMinutes'] >= 0 &&
      raw['graceMinutes'] <= SCHEDULE_MAX_GRACE_MINUTES
        ? raw['graceMinutes']
        : SCHEDULE_DEFAULT_GRACE_MINUTES,
    createdAt: cleanIso(raw['createdAt']) ?? nowIso,
    updatedAt: cleanIso(raw['updatedAt']) ?? nowIso
  }
}

/**
 * Validate persisted/imported schedule JSON. Malformed entries and entries
 * without an explicit boolean `enabled: true` are kept disabled so a broken or
 * imported file can never fire paid prompts unexpectedly.
 */
export function normalizeSchedulesDocument(
  raw: unknown,
  options: { nowMs?: number; defaultEnabled?: boolean } = {}
): SchedulesDocument {
  const nowMs = options.nowMs ?? Date.now()
  const defaultEnabled = options.defaultEnabled ?? true
  if (!isRecord(raw) || !Array.isArray(raw['schedules'])) {
    return { version: 1, runSeq: 0, schedules: [], history: {} }
  }
  const seen = new Set<string>()
  const schedules: ScheduleItem[] = []
  for (const entry of raw['schedules']) {
    if (schedules.length >= SCHEDULE_MAX_COUNT) break
    const item = normalizeScheduleItem(entry, nowMs, defaultEnabled)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    schedules.push(item)
  }

  const history: Record<string, ScheduleRunEntry[]> = Object.create(null) as Record<string, ScheduleRunEntry[]>
  const rawHistory = isRecord(raw['history']) ? raw['history'] : {}
  for (const id of seen) {
    const list = Object.hasOwn(rawHistory, id) ? rawHistory[id] : undefined
    if (!Array.isArray(list)) continue
    const entries: ScheduleRunEntry[] = []
    const runIds = new Set<string>()
    for (const candidate of list) {
      const normalized = normalizeRunEntry(candidate)
      if (!normalized || runIds.has(normalized.runId)) continue
      runIds.add(normalized.runId)
      entries.push(normalized)
    }
    if (entries.length > 0) history[id] = entries.slice(-SCHEDULE_HISTORY_LIMIT)
  }
  const rawSeq = raw['runSeq']
  const runSeq = typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0
  return { version: 1, runSeq, schedules, history }
}

export function sanitizeSchedulesStateView(raw: unknown): SchedulesStateView | null {
  if (!isRecord(raw)) return null
  const doc = normalizeSchedulesDocument({ version: 1, schedules: raw['schedules'], history: raw['history'] })
  return { schedules: doc.schedules, history: doc.history }
}
