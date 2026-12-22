import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SCHEDULE_HISTORY_LIMIT, SCHEDULE_MAX_COUNT, type ScheduleDraft } from '@shared/schedules'
import { ScheduleStore } from './scheduleStore'

const NOW = Date.parse('2026-06-15T08:00:00.000Z')

function draft(overrides: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: 'Daily digest',
    target: { kind: 'bot', id: 'bot-1' },
    prompt: 'Give me a morning summary',
    schedule: { kind: 'daily', time: '09:00' },
    timezone: 'UTC',
    enabled: true,
    missedRunPolicy: 'catch-up',
    graceMinutes: 15,
    ...overrides
  }
}

describe('ScheduleStore', () => {
  let dir: string
  let filePath: string
  let now: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-sched-store-'))
    filePath = join(dir, 'schedules.json')
    now = NOW
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('persists schedules atomically with 0600 permissions and reloads them', () => {
    const store = new ScheduleStore({ filePath, now: () => now })
    const created = store.create(draft())
    expect(created.id).toMatch(/^sched_/)
    expect(created.nextRunAt).toBe('2026-06-15T09:00:00.000Z')

    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    const onDisk = JSON.parse(readFileSync(filePath, 'utf8')) as { version: number; schedules: unknown[] }
    expect(onDisk.version).toBe(1)
    expect(onDisk.schedules).toHaveLength(1)

    const reloaded = new ScheduleStore({ filePath, now: () => now })
    expect(reloaded.get(created.id)).toEqual(created)
  })

  it('hardens pre-existing loose file permissions on load', () => {
    writeFileSync(filePath, JSON.stringify({ version: 1, schedules: [], history: {} }), { mode: 0o644 })
    const store = new ScheduleStore({ filePath, now: () => now })
    expect(store.snapshot().schedules).toEqual([])
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
  })

  it('moves corrupt JSON aside and disables malformed entries on load', () => {
    writeFileSync(filePath, '{not json')
    const corruptStore = new ScheduleStore({ filePath, now: () => now })
    expect(corruptStore.snapshot().schedules).toEqual([])

    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        schedules: [
          { id: 'bad', name: 'Bad', target: { kind: 'bot', id: 'b1' }, prompt: 'hi', schedule: { kind: 'cron', expression: 'nope' }, timezone: 'UTC', enabled: true }
        ]
      })
    )
    const malformed = new ScheduleStore({ filePath, now: () => now })
    expect(malformed.get('bad')?.enabled).toBe(false)
    expect(malformed.get('bad')?.nextRunAt).toBeNull()
  })

  it('claims each slot at most once, advances nextRunAt, and persists before completion', () => {
    const store = new ScheduleStore({ filePath, now: () => now })
    const item = store.create(draft())
    const slot = item.nextRunAt!

    now = Date.parse(slot) + 5_000
    const claim1 = store.claimRun(item.id, { slot, trigger: 'scheduled' })
    expect(claim1).not.toBeNull()
    expect(claim1!.schedule.lastFiredSlot).toBe(slot)
    expect(claim1!.schedule.nextRunAt).toBe('2026-06-16T09:00:00.000Z')

    // Concurrent or repeated claim of the same slot is rejected.
    expect(store.claimRun(item.id, { slot, trigger: 'scheduled' })).toBeNull()

    // A fresh store loaded from disk also refuses to re-claim that slot.
    const afterRestart = new ScheduleStore({ filePath, now: () => now })
    expect(afterRestart.get(item.id)!.lastFiredSlot).toBe(slot)
    expect(afterRestart.claimRun(item.id, { slot, trigger: 'scheduled' })).toBeNull()
  })

  it('generates monotonic run IDs across restarts and deduplicates run completion', () => {
    const store = new ScheduleStore({ filePath, now: () => now })
    const item = store.create(draft())
    const manual1 = store.claimRun(item.id, { slot: null, trigger: 'manual' })!
    store.completeRun(item.id, manual1.runId, { status: 'ok' })
    const manual2 = store.claimRun(item.id, { slot: null, trigger: 'manual' })!

    const reloaded = new ScheduleStore({ filePath, now: () => now })
    const manual3 = reloaded.claimRun(item.id, { slot: null, trigger: 'manual' })!
    const seq = (id: string) => Number(id.split(':')[1])
    expect(seq(manual2.runId)).toBeGreaterThan(seq(manual1.runId))
    expect(seq(manual3.runId)).toBeGreaterThan(seq(manual2.runId))

    // Manual runs do not disturb nextRunAt or enabled.
    expect(reloaded.get(item.id)!.nextRunAt).toBe('2026-06-15T09:00:00.000Z')
    expect(reloaded.get(item.id)!.enabled).toBe(true)

    const first = reloaded.completeRun(item.id, manual3.runId, { status: 'skipped', reason: 'busy' })
    const dup = reloaded.completeRun(item.id, manual3.runId, { status: 'ok' })
    expect(first?.status).toBe('skipped')
    expect(dup).toEqual(first)
    expect(reloaded.snapshot().history[item.id]).toHaveLength(2)
  })

  it('bounds run history to the most recent 50 entries per schedule', () => {
    const store = new ScheduleStore({ filePath, now: () => now })
    const item = store.create(draft())
    for (let i = 0; i < SCHEDULE_HISTORY_LIMIT + 15; i++) {
      now += 1_000
      const claim = store.claimRun(item.id, { slot: null, trigger: 'manual' })!
      store.completeRun(item.id, claim.runId, { status: i % 2 === 0 ? 'ok' : 'error', detail: `run ${i}` })
    }
    const entries = store.snapshot().history[item.id]!
    expect(entries).toHaveLength(SCHEDULE_HISTORY_LIMIT)
    expect(entries[0]!.detail).toBe('run 15')
    expect(entries.at(-1)!.detail).toBe(`run ${SCHEDULE_HISTORY_LIMIT + 14}`)
  })

  it('auto-disables one-time schedules on claim or missed skip', () => {
    const store = new ScheduleStore({ filePath, now: () => now })
    const once = store.create(draft({ schedule: { kind: 'once', at: '2026-06-15T09:00:00.000Z' } }))
    const missed = store.create(
      draft({ name: 'Missed once', schedule: { kind: 'once', at: '2026-06-15T07:00:00.000Z' }, missedRunPolicy: 'skip' })
    )
    expect(once.nextRunAt).toBe('2026-06-15T09:00:00.000Z')

    now = Date.parse('2026-06-15T09:00:05.000Z')
    store.claimRun(once.id, { slot: once.nextRunAt!, trigger: 'scheduled' })
    expect(store.get(once.id)!.enabled).toBe(false)
    expect(store.get(once.id)!.nextRunAt).toBeNull()

    const skipped = store.skipMissed(missed.id, missed.nextRunAt!)
    expect(skipped?.status).toBe('skipped')
    expect(skipped?.reason).toBe('missed')
    expect(store.get(missed.id)!.enabled).toBe(false)
    expect(store.get(missed.id)!.nextRunAt).toBeNull()
  })

  it('supports update, toggle, delete, and schedule count cap', () => {
    const store = new ScheduleStore({ filePath, now: () => now })
    const item = store.create(draft())
    const updated = store.update(item.id, draft({ name: 'Renamed', schedule: { kind: 'daily', time: '10:30' } }))
    expect(updated.name).toBe('Renamed')
    expect(updated.nextRunAt).toBe('2026-06-15T10:30:00.000Z')
    expect(updated.createdAt).toBe(item.createdAt)

    const paused = store.setEnabled(item.id, false)
    expect(paused.enabled).toBe(false)
    expect(paused.nextRunAt).toBeNull()
    expect(store.setEnabled(item.id, true).nextRunAt).toBe('2026-06-15T10:30:00.000Z')

    expect(store.delete(item.id)).toBe(true)
    expect(store.get(item.id)).toBeUndefined()
    expect(store.snapshot().history[item.id]).toBeUndefined()

    for (let i = 0; i < SCHEDULE_MAX_COUNT; i++) store.create(draft({ name: `Job ${i}` }))
    expect(() => store.create(draft())).toThrow(/maximum/i)
  })
})

describe('ScheduleStore: prototype-key schedule IDs', () => {
  it('handles toString, constructor, and __proto__ IDs safely across create, runs, reload, and delete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-sched-proto-'))
    try {
      const filePath = join(dir, 'schedules.json')
      let now = NOW
      const store = new ScheduleStore({ filePath, now: () => now })
      for (const id of ['toString', 'constructor', '__proto__']) {
        const item = store.create(draft({ name: `Job ${id}` }), id)
        expect(item.id).toBe(id)
        now += 1_000
        const claim = store.claimRun(id, { slot: null, trigger: 'manual' })!
        expect(store.completeRun(id, claim.runId, { status: 'ok' })).toMatchObject({ status: 'ok' })
        expect(store.snapshot().history[id]).toHaveLength(1)
      }
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()

      const reloaded = new ScheduleStore({ filePath, now: () => now })
      for (const id of ['toString', 'constructor', '__proto__']) {
        expect(reloaded.get(id)?.id).toBe(id)
        expect(reloaded.snapshot().history[id]).toHaveLength(1)
      }
      expect(reloaded.delete('__proto__')).toBe(true)
      expect(reloaded.snapshot().history['__proto__']).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
