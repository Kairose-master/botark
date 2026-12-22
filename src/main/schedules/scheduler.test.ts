import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduleDispatchRequest, ScheduleDraft } from '@shared/schedules'
import { ScheduleStore } from './scheduleStore'
import { ScheduleScheduler } from './scheduler'

const START = Date.parse('2026-06-15T08:00:00.000Z')

function draft(overrides: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: 'Check-in',
    target: { kind: 'room', id: 'room-1' },
    prompt: '@Muse status update',
    schedule: { kind: 'interval', every: 10, unit: 'minutes' },
    timezone: 'UTC',
    enabled: true,
    missedRunPolicy: 'catch-up',
    graceMinutes: 15,
    ...overrides
  }
}

describe('ScheduleScheduler', () => {
  let dir: string
  let now: number
  let store: ScheduleStore
  let dispatched: ScheduleDispatchRequest[]
  let scheduler: ScheduleScheduler

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-scheduler-'))
    now = START
    store = new ScheduleStore({ filePath: join(dir, 'schedules.json'), now: () => now })
    dispatched = []
    scheduler = new ScheduleScheduler({
      store,
      now: () => now,
      dispatch: (req) => {
        dispatched.push(req)
        return true
      }
    })
  })

  afterEach(() => {
    scheduler.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('fires an on-time slot once even under concurrent ticks and advances to the next future slot', async () => {
    const item = store.create(draft())
    expect(item.nextRunAt).toBe('2026-06-15T08:10:00.000Z')
    scheduler.rendererReady()

    now = Date.parse('2026-06-15T08:10:04.000Z')
    await Promise.all([scheduler.tick(), scheduler.tick(), scheduler.tick()])

    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.scheduleId).toBe(item.id)
    expect(dispatched[0]!.trigger).toBe('scheduled')
    expect(store.get(item.id)!.nextRunAt).toBe('2026-06-15T08:20:00.000Z')

    scheduler.completeRun({
      scheduleId: item.id,
      runId: dispatched[0]!.runId,
      status: 'ok'
    })
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)
    expect(store.snapshot().history[item.id]).toHaveLength(1)
    expect(store.snapshot().history[item.id]![0]!.status).toBe('ok')
  })

  it('records skipped (missed) without firing when policy is skip or the slot exceeds grace', async () => {
    const skipPolicy = store.create(draft({ name: 'Skip', missedRunPolicy: 'skip', graceMinutes: 30 }))
    const expiredGrace = store.create(draft({ name: 'Expired', missedRunPolicy: 'catch-up', graceMinutes: 15 }))
    scheduler.rendererReady()

    // First slot is 08:10. Wake at 08:26: 08:10 is 16m old (within 30m but policy=skip; past 15m grace).
    now = Date.parse('2026-06-15T08:26:00.000Z')
    await scheduler.tick()

    expect(dispatched).toHaveLength(0)
    const history = store.snapshot().history
    expect(history[skipPolicy.id]).toHaveLength(1)
    expect(history[skipPolicy.id]![0]).toMatchObject({ status: 'skipped', reason: 'missed' })
    expect(history[expiredGrace.id]).toHaveLength(1)
    expect(history[expiredGrace.id]![0]).toMatchObject({ status: 'skipped', reason: 'missed' })
    expect(store.get(skipPolicy.id)!.nextRunAt).toBe('2026-06-15T08:30:00.000Z')
    expect(store.get(expiredGrace.id)!.nextRunAt).toBe('2026-06-15T08:30:00.000Z')
  })

  it('still fires on-time ticks when missedRunPolicy is skip', async () => {
    const item = store.create(draft({ missedRunPolicy: 'skip' }))
    scheduler.rendererReady()
    now = Date.parse('2026-06-15T08:10:10.000Z')
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)
    expect(store.get(item.id)!.nextRunAt).toBe('2026-06-15T08:20:00.000Z')
  })

  it('catch-up within grace fires exactly once and never burst-fires multiple missed slots', async () => {
    const item = store.create(draft({ missedRunPolicy: 'catch-up', graceMinutes: 15 }))
    scheduler.rendererReady()

    // First slot is 08:10. Wake at 08:19:30: 08:10 is 9.5m old (within grace); 08:20 is in the future.
    now = Date.parse('2026-06-15T08:19:30.000Z')
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)
    expect(store.get(item.id)!.nextRunAt).toBe('2026-06-15T08:20:00.000Z')

    scheduler.completeRun({ scheduleId: item.id, runId: dispatched[0]!.runId, status: 'ok' })
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)
  })

  it('does not double-fire across a renderer reload or process restart for an already-claimed slot', async () => {
    const item = store.create(draft())
    scheduler.rendererReady()
    now = Date.parse('2026-06-15T08:10:02.000Z')
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)

    // Renderer reloads before reporting completion.
    scheduler.rendererUnavailable()
    scheduler.rendererReady()
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)

    // Simulate full main-process restart at the same wall-clock instant.
    scheduler.stop()
    const restartedStore = new ScheduleStore({ filePath: join(dir, 'schedules.json'), now: () => now })
    const restartedDispatches: ScheduleDispatchRequest[] = []
    const restarted = new ScheduleScheduler({
      store: restartedStore,
      now: () => now,
      dispatch: (req) => {
        restartedDispatches.push(req)
        return true
      }
    })
    restarted.rendererReady()
    await restarted.tick()
    expect(restartedDispatches).toHaveLength(0)
    expect(restartedStore.get(item.id)!.nextRunAt).toBe('2026-06-15T08:20:00.000Z')
    restarted.stop()
  })

  it('records skipped when renderer is unavailable rather than leaving a stuck slot', async () => {
    const item = store.create(draft())
    now = Date.parse('2026-06-15T08:10:02.000Z')
    await scheduler.tick()
    expect(dispatched).toHaveLength(0)
    expect(store.get(item.id)!.nextRunAt).toBe('2026-06-15T08:20:00.000Z')
    expect(store.snapshot().history[item.id]![0]).toMatchObject({ status: 'skipped', reason: 'offline' })
  })

  it('guards manual Run now against overlapping invocations', async () => {
    const item = store.create(draft())
    scheduler.rendererReady()
    await Promise.all([scheduler.runNow(item.id), scheduler.runNow(item.id)])
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.trigger).toBe('manual')

    scheduler.completeRun({ scheduleId: item.id, runId: dispatched[0]!.runId, status: 'skipped', reason: 'busy' })
    await scheduler.runNow(item.id)
    expect(dispatched).toHaveLength(2)
  })

  it('stops timers cleanly on stop()', async () => {
    vi.useFakeTimers()
    try {
      scheduler.start()
      scheduler.rendererReady()
      const item = store.create(draft())
      now = Date.parse('2026-06-15T08:10:30.000Z')
      scheduler.stop()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(dispatched).toHaveLength(0)
      expect(store.get(item.id)!.nextRunAt).toBe('2026-06-15T08:10:00.000Z')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ScheduleScheduler: Run now near a due slot', () => {
  let dir: string
  let now: number
  let store: ScheduleStore
  let dispatched: ScheduleDispatchRequest[]
  let scheduler: ScheduleScheduler

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-runnow-slot-'))
    now = Date.parse('2026-06-15T08:00:00.000Z')
    store = new ScheduleStore({ filePath: join(dir, 'schedules.json'), now: () => now })
    dispatched = []
    scheduler = new ScheduleScheduler({
      store,
      now: () => now,
      dispatch: (req) => {
        dispatched.push(req)
        return true
      }
    })
    scheduler.rendererReady()
  })

  afterEach(() => {
    scheduler.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('claims a due interval slot on Run now so the next tick does not double-fire', async () => {
    const item = store.create(draft({ schedule: { kind: 'interval', every: 10, unit: 'minutes' } }))
    now = Date.parse('2026-06-15T08:10:05.000Z') // 08:10 slot is due, tick has not run yet
    await scheduler.runNow(item.id)
    expect(dispatched).toHaveLength(1)
    expect(store.get(item.id)!.nextRunAt).toBe('2026-06-15T08:20:00.000Z')
    expect(store.get(item.id)!.lastFiredSlot).toBe('2026-06-15T08:10:00.000Z')

    scheduler.completeRun({ scheduleId: item.id, runId: dispatched[0]!.runId, status: 'ok' })
    now = Date.parse('2026-06-15T08:10:15.000Z')
    await scheduler.tick()
    expect(dispatched).toHaveLength(1)
    expect(store.snapshot().history[item.id]).toHaveLength(1)
  })

  it('claims due daily and cron slots on Run now without disturbing future slots when not due', async () => {
    const daily = store.create(draft({ name: 'Daily', schedule: { kind: 'daily', time: '09:00' } }))
    const cron = store.create(draft({ name: 'Cron', schedule: { kind: 'cron', expression: '*/10 * * * *' } }))

    now = Date.parse('2026-06-15T09:00:05.000Z')
    await scheduler.runNow(daily.id)
    await scheduler.runNow(cron.id)
    expect(dispatched).toHaveLength(2)
    expect(store.get(daily.id)!.nextRunAt).toBe('2026-06-16T09:00:00.000Z')
    expect(store.get(cron.id)!.nextRunAt).toBe('2026-06-15T09:10:00.000Z')

    for (const req of dispatched) scheduler.completeRun({ scheduleId: req.scheduleId, runId: req.runId, status: 'ok' })
    await scheduler.tick()
    expect(dispatched).toHaveLength(2)

    // Far-ahead slot is not consumed by Run now.
    const future = store.create(draft({ name: 'Future', schedule: { kind: 'daily', time: '23:00' } }))
    await scheduler.runNow(future.id)
    expect(store.get(future.id)!.nextRunAt).toBe('2026-06-15T23:00:00.000Z')
    expect(store.get(future.id)!.lastFiredSlot).toBeNull()
  })
})

describe('ScheduleScheduler: ACK vs long room-loop completion', () => {
  it('does not time out an acknowledged long room run at 5m, but still bounds abandoned ACKed runs', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'botark-room-ack-'))
    try {
      const now = Date.parse('2026-06-15T08:00:00.000Z')
      vi.setSystemTime(now)
      const store = new ScheduleStore({ filePath: join(dir, 'schedules.json') })
      const dispatched: ScheduleDispatchRequest[] = []
      const scheduler = new ScheduleScheduler({ store, dispatch: (req) => (dispatched.push(req), true) })
      scheduler.rendererReady()

      const unacked = store.create(draft({ name: 'Unacked' }))
      const acked = store.create(draft({ name: 'Acked long room' }))
      await scheduler.runNow(unacked.id)
      await scheduler.runNow(acked.id)
      expect(dispatched).toHaveLength(2)
      const ackedRun = dispatched.find((d) => d.scheduleId === acked.id)!

      scheduler.ackRun(acked.id, ackedRun.runId)

      // Advance 20 minutes: unacked hits the 5m dispatch timeout, acked room loop stays alive.
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(store.snapshot().history[unacked.id]?.[0]?.status).toBe('error')
      expect(store.snapshot().history[acked.id]).toBeUndefined()
      expect(store.hasPendingRun(acked.id)).toBe(true)

      // Healthy 25-minute room loop completes as ok.
      scheduler.completeRun({ scheduleId: acked.id, runId: ackedRun.runId, status: 'ok' })
      expect(store.snapshot().history[acked.id]?.[0]?.status).toBe('ok')

      // An ACKed run abandoned past 60m still times out instead of leaking.
      await scheduler.runNow(acked.id)
      const abandoned = dispatched.at(-1)!
      scheduler.ackRun(acked.id, abandoned.runId)
      await vi.advanceTimersByTimeAsync(61 * 60_000)
      expect(store.snapshot().history[acked.id]?.[1]?.status).toBe('error')
      scheduler.stop()
    } finally {
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
