import { describe, expect, it } from 'vitest'
import type { ScheduleItem } from '@shared/schedules'
import { translate } from '@/lib/i18n'
import {
  formatScheduleSpec,
  formatRunStatusLabel,
  isoToZonedInput,
  nextSchedulesPreview,
  resolveScheduleTargetLabel,
  zonedInputToIso
} from './scheduleFormat'

const tr = (key: string, vars?: Record<string, string | number>) => translate('en', key, vars)

describe('scheduleFormat', () => {
  it('formats every schedule preset and cron in human-readable copy', () => {
    expect(formatScheduleSpec({ kind: 'interval', every: 30, unit: 'minutes' }, 'UTC', tr)).toContain('30')
    expect(formatScheduleSpec({ kind: 'interval', every: 2, unit: 'hours' }, 'UTC', tr)).toContain('2')
    expect(formatScheduleSpec({ kind: 'daily', time: '09:30' }, 'Asia/Shanghai', tr)).toContain('09:30')
    expect(formatScheduleSpec({ kind: 'daily', time: '09:30' }, 'Asia/Shanghai', tr)).toContain('Asia/Shanghai')
    expect(formatScheduleSpec({ kind: 'weekdays', time: '08:00' }, 'UTC', tr)).toContain('08:00')
    expect(formatScheduleSpec({ kind: 'weekly', time: '10:00', dayOfWeek: 1 }, 'UTC', tr)).toContain('Monday')
    expect(formatScheduleSpec({ kind: 'cron', expression: '*/10 * * * *' }, 'UTC', tr)).toContain('*/10 * * * *')
    expect(formatScheduleSpec({ kind: 'once', at: '2026-06-16T09:00:00.000Z' }, 'UTC', tr)).toContain('UTC')
  })

  it('formats run status and skip reasons', () => {
    expect(formatRunStatusLabel({ status: 'ok' }, tr)).toBe('OK')
    expect(formatRunStatusLabel({ status: 'error' }, tr)).toBe('Error')
    expect(formatRunStatusLabel({ status: 'skipped', reason: 'busy' }, tr)).toContain('Busy')
  })

  it('resolves target labels and picks upcoming enabled schedules stably', () => {
    expect(resolveScheduleTargetLabel({ kind: 'bot', id: 'b1' }, [{ id: 'b1', name: 'Muse' }], [], tr)).toBe('Muse')
    expect(resolveScheduleTargetLabel({ kind: 'room', id: 'r1' }, [], [{ id: 'r1', title: 'Room A' }], tr)).toBe('Room A')
    expect(resolveScheduleTargetLabel({ kind: 'bot', id: 'gone' }, [], [], tr)).toBe('Missing bot')

    const item = (id: string, enabled: boolean, nextRunAt: string | null): ScheduleItem => ({
      id,
      name: id,
      target: { kind: 'bot', id: 'b1' },
      prompt: 'hi',
      schedule: { kind: 'daily', time: '09:00' },
      timezone: 'UTC',
      enabled,
      nextRunAt,
      lastRunAt: null,
      lastFiredSlot: null,
      missedRunPolicy: 'skip',
      graceMinutes: 15,
      createdAt: '2026-06-15T00:00:00.000Z',
      updatedAt: '2026-06-15T00:00:00.000Z'
    })
    const upcoming = nextSchedulesPreview(
      [item('paused', false, '2026-06-15T10:00:00.000Z'), item('later', true, '2026-06-16T09:00:00.000Z'), item('soon', true, '2026-06-15T11:00:00.000Z')],
      2
    )
    expect(upcoming.map((s) => s.id)).toEqual(['soon', 'later'])
  })
})

describe('zoned datetime-local editor helpers', () => {
  it('never throws on partial or invalid timezones and returns empty string for invalid conversions', () => {
    for (const tz of ['A', 'America/', 'Not/AZone', '', 'UTC\n']) {
      expect(() => zonedInputToIso('2026-06-15T09:00', tz)).not.toThrow()
      expect(zonedInputToIso('2026-06-15T09:00', tz)).toBe('')
      expect(() => isoToZonedInput('2026-06-15T09:00:00.000Z', tz)).not.toThrow()
    }
  })

  it('rejects invalid calendar dates and malformed datetime-local input', () => {
    expect(zonedInputToIso('2026-02-30T09:00', 'UTC')).toBe('')
    expect(zonedInputToIso('2026-13-01T09:00', 'UTC')).toBe('')
    expect(zonedInputToIso('2026-06-15T24:00', 'UTC')).toBe('')
    expect(zonedInputToIso('not-a-date', 'UTC')).toBe('')
  })

  it('resolves DST spring-forward gaps to the gap-end transition and folds to the first occurrence', () => {
    expect(zonedInputToIso('2026-03-08T02:30', 'America/New_York')).toBe('2026-03-08T07:00:00.000Z')
    expect(zonedInputToIso('2026-11-01T01:30', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z')
    expect(zonedInputToIso('2026-10-04T02:15', 'Australia/Lord_Howe')).toBe('2026-10-03T15:30:00.000Z')
  })

  it('round-trips valid zoned times', () => {
    expect(zonedInputToIso('2026-06-15T09:00', 'Asia/Shanghai')).toBe('2026-06-15T01:00:00.000Z')
    expect(isoToZonedInput('2026-06-15T01:00:00.000Z', 'Asia/Shanghai')).toBe('2026-06-15T09:00')
  })
})
