import { describe, expect, it } from 'vitest'
import {
  SCHEDULE_HISTORY_LIMIT,
  SCHEDULE_MAX_COUNT,
  SCHEDULE_NAME_MAX,
  SCHEDULE_PROMPT_MAX,
  normalizeSchedulesDocument,
  parseScheduleRunResult,
  parseSchedulesRequest,
  sanitizeScheduleDispatchRequest,
  validateScheduleDraft
} from './schedules'

const validDraft = {
  name: 'Morning check-in',
  target: { kind: 'bot' as const, id: 'bot-1' },
  prompt: 'Summarize my overnight mentions.',
  schedule: { kind: 'daily' as const, time: '09:00' },
  timezone: 'Asia/Shanghai',
  enabled: true,
  missedRunPolicy: 'catch-up' as const,
  graceMinutes: 15
}

describe('validateScheduleDraft', () => {
  it('accepts a valid draft and trims strings', () => {
    const res = validateScheduleDraft({ ...validDraft, name: '  Check-in  ', prompt: '  hello  ' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.name).toBe('Check-in')
      expect(res.value.prompt).toBe('hello')
    }
  })

  it('enforces name, prompt, target, timezone, policy, and grace bounds', () => {
    expect(validateScheduleDraft(null).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, name: '' }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, name: 'x'.repeat(SCHEDULE_NAME_MAX + 1) }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, prompt: '   ' }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, prompt: 'a'.repeat(SCHEDULE_PROMPT_MAX + 1) }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, target: { kind: 'webhook', id: 'x' } }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, target: { kind: 'bot', id: '' } }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, target: { kind: 'bot', id: '../evil' } }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, timezone: 'Invalid/Zone' }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, missedRunPolicy: 'burst' }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, graceMinutes: -1 }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, graceMinutes: 10_000 }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, graceMinutes: 1.5 }).ok).toBe(false)
    expect(validateScheduleDraft({ ...validDraft, schedule: { kind: 'cron', expression: '*/0 * * * *' } }).ok).toBe(false)
  })

  it('applies safe defaults for optional fields', () => {
    const res = validateScheduleDraft({
      name: 'Defaults',
      target: { kind: 'room', id: 'room-1' },
      prompt: 'Hi',
      schedule: { kind: 'interval', every: 30, unit: 'minutes' },
      timezone: 'UTC'
    })
    expect(res).toEqual({
      ok: true,
      value: {
        name: 'Defaults',
        target: { kind: 'room', id: 'room-1' },
        prompt: 'Hi',
        schedule: { kind: 'interval', every: 30, unit: 'minutes' },
        timezone: 'UTC',
        enabled: true,
        missedRunPolicy: 'skip',
        graceMinutes: 15
      }
    })
  })
})

describe('parseSchedulesRequest & wire sanitizers', () => {
  it('parses valid IPC requests and rejects malformed ones', () => {
    expect(parseSchedulesRequest({ op: 'list' })).toEqual({ op: 'list' })
    expect(parseSchedulesRequest({ op: 'rendererReady' })).toEqual({ op: 'rendererReady' })
    expect(parseSchedulesRequest({ op: 'setEnabled', id: 's1', enabled: false })).toEqual({
      op: 'setEnabled',
      id: 's1',
      enabled: false
    })
    expect(parseSchedulesRequest({ op: 'runNow', id: 's1' })).toEqual({ op: 'runNow', id: 's1' })
    expect(parseSchedulesRequest({ op: 'delete', id: 's1' })).toEqual({ op: 'delete', id: 's1' })
    expect(parseSchedulesRequest({ op: 'create', draft: validDraft }).op).toBe('create')
    expect(parseSchedulesRequest({ op: 'update', id: 's1', draft: validDraft }).op).toBe('update')

    expect(() => parseSchedulesRequest(null)).toThrow()
    expect(() => parseSchedulesRequest({ op: 'shell', command: 'rm -rf /' })).toThrow()
    expect(() => parseSchedulesRequest({ op: 'setEnabled', id: '', enabled: true })).toThrow()
    expect(() => parseSchedulesRequest({ op: 'setEnabled', id: 's1', enabled: 'yes' })).toThrow()
    expect(() => parseSchedulesRequest({ op: 'create', draft: { ...validDraft, prompt: '' } })).toThrow()
    expect(() => parseSchedulesRequest({ op: 'completeRun', result: { scheduleId: 's1' } })).toThrow()
  })

  it('validates dispatch payloads and run results', () => {
    const dispatch = {
      scheduleId: 's1',
      runId: 's1:1:abc',
      target: { kind: 'room', id: 'r1' },
      prompt: 'Hello room',
      firedAt: '2026-06-15T09:00:00.000Z',
      trigger: 'scheduled'
    }
    expect(sanitizeScheduleDispatchRequest(dispatch)).toEqual(dispatch)
    expect(sanitizeScheduleDispatchRequest({ ...dispatch, prompt: '' })).toBeNull()
    expect(sanitizeScheduleDispatchRequest({ ...dispatch, scheduleId: 'x'.repeat(500) })).toBeNull()

    const okRes = parseScheduleRunResult({ scheduleId: 's1', runId: 'r1', status: 'ok' })
    expect(okRes.ok).toBe(true)
    expect(parseScheduleRunResult({ scheduleId: 's1', runId: 'r1', status: 'skipped', reason: 'busy' }).ok).toBe(true)
    expect(parseScheduleRunResult({ scheduleId: 's1', runId: 'r1', status: 'skipped', reason: 'bogus' }).ok).toBe(false)
    expect(parseScheduleRunResult({ scheduleId: 's1', runId: 'r1', status: 'error', detail: '' }).ok).toBe(false)
  })
})

describe('normalizeSchedulesDocument', () => {
  const nowMs = Date.parse('2026-06-15T08:00:00.000Z')

  it('preserves valid enabled schedules and recomputes missing nextRunAt', () => {
    const doc = normalizeSchedulesDocument(
      {
        version: 1,
        schedules: [
          {
            id: 's1',
            ...validDraft,
            nextRunAt: null,
            lastRunAt: null,
            lastFiredSlot: null,
            createdAt: '2026-06-15T07:00:00.000Z',
            updatedAt: '2026-06-15T07:00:00.000Z'
          }
        ],
        history: {}
      },
      { nowMs }
    )
    expect(doc.schedules).toHaveLength(1)
    expect(doc.schedules[0]!.enabled).toBe(true)
    // 08:00Z is 16:00 in Asia/Shanghai, so the next 09:00 is tomorrow 01:00Z.
    expect(doc.schedules[0]!.nextRunAt).toBe('2026-06-16T01:00:00.000Z')
  })

  it('force-disables malformed entries and entries with missing enabled flags', () => {
    const doc = normalizeSchedulesDocument(
      {
        version: 1,
        schedules: [
          'garbage',
          {
            id: 'broken-tz',
            ...validDraft,
            timezone: 'Not/AZone',
            createdAt: '2026-06-15T07:00:00.000Z',
            updatedAt: '2026-06-15T07:00:00.000Z'
          },
          {
            id: 'broken-cron',
            ...validDraft,
            schedule: { kind: 'cron', expression: 'not a cron' },
            createdAt: '2026-06-15T07:00:00.000Z',
            updatedAt: '2026-06-15T07:00:00.000Z'
          },
          {
            id: 'missing-enabled',
            name: 'No flag',
            target: { kind: 'bot', id: 'b1' },
            prompt: 'Hi',
            schedule: { kind: 'daily', time: '09:00' },
            timezone: 'UTC'
          }
        ]
      },
      { nowMs }
    )
    expect(doc.schedules.map((s) => s.id)).toEqual(['broken-tz', 'broken-cron', 'missing-enabled'])
    for (const item of doc.schedules) {
      expect(item.enabled).toBe(false)
      expect(item.nextRunAt).toBeNull()
    }
  })

  it('defaults imported entries to disabled even if marked enabled', () => {
    const doc = normalizeSchedulesDocument(
      {
        schedules: [
          {
            id: 'imported',
            ...validDraft,
            createdAt: '2026-06-15T07:00:00.000Z',
            updatedAt: '2026-06-15T07:00:00.000Z'
          }
        ]
      },
      { nowMs, defaultEnabled: false }
    )
    expect(doc.schedules[0]!.enabled).toBe(false)
    expect(doc.schedules[0]!.nextRunAt).toBeNull()
  })

  it('caps schedule count and bounds run history per schedule', () => {
    const runs = Array.from({ length: SCHEDULE_HISTORY_LIMIT + 20 }, (_, i) => ({
      runId: `r${i}`,
      firedAt: '2026-06-15T07:00:00.000Z',
      finishedAt: '2026-06-15T07:00:01.000Z',
      status: i % 3 === 0 ? 'skipped' : i % 3 === 1 ? 'ok' : 'error',
      reason: i % 3 === 0 ? 'busy' : undefined,
      detail: 'x'.repeat(1000)
    }))
    const doc = normalizeSchedulesDocument(
      {
        schedules: Array.from({ length: SCHEDULE_MAX_COUNT + 10 }, (_, i) => ({
          id: `s${i}`,
          ...validDraft,
          createdAt: '2026-06-15T07:00:00.000Z',
          updatedAt: '2026-06-15T07:00:00.000Z'
        })),
        history: { s0: runs, orphan: runs, bogus: 'not-an-array' }
      },
      { nowMs }
    )
    expect(doc.schedules).toHaveLength(SCHEDULE_MAX_COUNT)
    expect(doc.history['s0']).toHaveLength(SCHEDULE_HISTORY_LIMIT)
    expect(doc.history['s0']![0]!.runId).toBe('r20')
    expect(doc.history['s0']![0]!.detail!.length).toBeLessThanOrEqual(500)
    expect(doc.history['orphan']).toBeUndefined()
    expect(doc.history['bogus']).toBeUndefined()
  })
})
