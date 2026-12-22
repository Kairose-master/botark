import { computeNextRunAt } from '@shared/scheduleTime'
import type {
  ScheduleDispatchRequest,
  ScheduleItem,
  ScheduleRunResult,
  ScheduleRunTrigger,
  SchedulesStateView
} from '@shared/schedules'
import type { ScheduleStore } from './scheduleStore'

export const SCHEDULE_TICK_MS = 15_000
export const SCHEDULE_ON_TIME_TOLERANCE_MS = 60_000
export const SCHEDULE_RUN_TIMEOUT_MS = 5 * 60_000
/** Once the renderer ACKs that a multi-round room loop started, allow up to 60m before declaring it orphaned. */
export const SCHEDULE_ACCEPTED_RUN_TIMEOUT_MS = 60 * 60_000

export interface ScheduleSchedulerOptions {
  store: ScheduleStore
  dispatch: (request: ScheduleDispatchRequest) => boolean
  onChanged?: (state: SchedulesStateView) => void
  now?: () => number
  tickMs?: number
  onTimeToleranceMs?: number
  runTimeoutMs?: number
  acceptedRunTimeoutMs?: number
}

export class ScheduleScheduler {
  private readonly storeRef: ScheduleStore
  private readonly dispatch: (request: ScheduleDispatchRequest) => boolean
  private readonly onChanged?: (state: SchedulesStateView) => void
  private readonly now: () => number
  private readonly tickMs: number
  private readonly onTimeToleranceMs: number
  private readonly runTimeoutMs: number
  private readonly acceptedRunTimeoutMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly runTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private ready = false
  private stopped = false
  private ticking = false
  private tickQueued = false

  constructor(options: ScheduleSchedulerOptions) {
    this.storeRef = options.store
    this.dispatch = options.dispatch
    this.onChanged = options.onChanged
    this.now = options.now ?? Date.now
    this.tickMs = options.tickMs ?? SCHEDULE_TICK_MS
    this.onTimeToleranceMs = options.onTimeToleranceMs ?? SCHEDULE_ON_TIME_TOLERANCE_MS
    this.runTimeoutMs = options.runTimeoutMs ?? SCHEDULE_RUN_TIMEOUT_MS
    this.acceptedRunTimeoutMs = options.acceptedRunTimeoutMs ?? SCHEDULE_ACCEPTED_RUN_TIMEOUT_MS
  }

  start(): void {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => {
      void this.tick()
    }, this.tickMs)
    this.timer.unref?.()
    // Let the renderer finish its initial load and signal rendererReady before
    // claiming catch-up slots on launch.
    if (this.ready) void this.tick()
  }

  stop(): void {
    this.stopped = true
    this.ready = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const timer of this.runTimers.values()) clearTimeout(timer)
    this.runTimers.clear()
  }

  rendererReady(): void {
    if (this.stopped) return
    this.ready = true
    void this.tick()
  }

  rendererUnavailable(): void {
    this.ready = false
    // Slots in flight were already claimed & persisted; never re-fire them after
    // a reload. Close out their pending bookkeeping so Run now is not blocked.
    for (const schedule of this.store.schedules) {
      if (!this.store.hasPendingRun(schedule.id)) continue
      for (const [runId] of this.runTimers) {
        if (!runId.startsWith(`${schedule.id}:`)) continue
        this.clearRunTimer(runId)
        this.store.completeRun(schedule.id, runId, {
          status: 'error',
          detail: 'Renderer reloaded before run completed'
        })
      }
    }
    this.emitChanged()
  }

  async tick(): Promise<void> {
    if (this.stopped) return
    if (this.ticking) {
      this.tickQueued = true
      return
    }
    this.ticking = true
    try {
      do {
        this.tickQueued = false
        await this.runTickPass()
      } while (this.tickQueued && !this.stopped)
    } finally {
      this.ticking = false
    }
  }

  private async runTickPass(): Promise<void> {
    const nowMs = this.now()
    let changed = false
    for (const item of this.store.schedules) {
      if (this.stopped) return
      if (!item.enabled) continue
      const slot = item.nextRunAt ?? this.recomputeMissingSlot(item)
      if (!slot) {
        changed = true
        continue
      }
      const slotMs = Date.parse(slot)
      if (!Number.isFinite(slotMs) || slotMs > nowMs) continue
      if (item.lastFiredSlot === slot) continue

      const ageMs = nowMs - slotMs
      const graceMs = item.graceMinutes * 60_000
      if (ageMs > this.onTimeToleranceMs && (item.missedRunPolicy === 'skip' || ageMs > graceMs)) {
        if (this.store.skipMissed(item.id, slot)) changed = true
        continue
      }

      const claimed = this.store.claimRun(item.id, { slot, trigger: 'scheduled' })
      if (!claimed) continue
      changed = true
      this.dispatchClaimed(claimed.schedule, claimed.runId, claimed.firedAt, 'scheduled')
    }
    if (changed) this.emitChanged()
  }

  private recomputeMissingSlot(item: ScheduleItem): string | null {
    const next = computeNextRunAt(item.schedule, item.timezone, this.now())
    if (next) {
      this.store.update(item.id, { ...item, enabled: true, schedule: item.schedule })
      return this.store.get(item.id)?.nextRunAt ?? null
    }
    try {
      this.store.setEnabled(item.id, false)
    } catch {
      /* already disabled */
    }
    return null
  }

  async runNow(id: string): Promise<void> {
    const item = this.store.get(id)
    if (!item) throw new Error('Schedule not found')
    if (this.stopped || this.store.hasPendingRun(id)) return
    const nowMs = this.now()
    const slotMs = item.nextRunAt ? Date.parse(item.nextRunAt) : NaN
    // Claim an already-due or imminent slot with this manual run so the next
    // periodic tick cannot fire (or busy-skip) the same paid prompt twice.
    const dueSlot =
      item.enabled &&
      item.nextRunAt &&
      Number.isFinite(slotMs) &&
      slotMs <= nowMs + this.onTimeToleranceMs &&
      item.lastFiredSlot !== item.nextRunAt
        ? item.nextRunAt
        : null
    const claimed = this.store.claimRun(id, { slot: dueSlot, trigger: 'manual' })
    if (!claimed) return
    this.dispatchClaimed(claimed.schedule, claimed.runId, claimed.firedAt, 'manual')
    this.emitChanged()
  }

  completeRun(result: ScheduleRunResult): void {
    this.clearRunTimer(result.runId)
    const entry = this.store.completeRun(result.scheduleId, result.runId, result)
    if (entry) this.emitChanged()
  }

  ackRun(scheduleId: string, runId: string): void {
    if (this.stopped || !this.runTimers.has(runId) || !runId.startsWith(`${scheduleId}:`)) return
    this.armRunTimer(scheduleId, runId, this.acceptedRunTimeoutMs)
  }

  private dispatchClaimed(
    schedule: ScheduleItem,
    runId: string,
    firedAt: string,
    trigger: ScheduleRunTrigger
  ): void {
    if (this.stopped) return
    const request: ScheduleDispatchRequest = {
      scheduleId: schedule.id,
      runId,
      target: { ...schedule.target },
      prompt: schedule.prompt,
      firedAt,
      trigger
    }
    let accepted = false
    if (this.ready) {
      try {
        accepted = this.dispatch(request)
      } catch {
        accepted = false
      }
    }
    if (!accepted) {
      this.store.completeRun(schedule.id, runId, {
        status: 'skipped',
        reason: 'offline',
        detail: 'Desktop renderer unavailable'
      })
      return
    }
    this.armRunTimer(schedule.id, runId, this.runTimeoutMs)
  }

  private armRunTimer(scheduleId: string, runId: string, timeoutMs: number): void {
    this.clearRunTimer(runId)
    const timer = setTimeout(() => {
      this.runTimers.delete(runId)
      const entry = this.store.completeRun(scheduleId, runId, {
        status: 'error',
        detail: 'Timed out waiting for scheduled run result'
      })
      if (entry) this.emitChanged()
    }, timeoutMs)
    timer.unref?.()
    this.runTimers.set(runId, timer)
  }

  private clearRunTimer(runId: string): void {
    const timer = this.runTimers.get(runId)
    if (timer) clearTimeout(timer)
    this.runTimers.delete(runId)
  }

  get store(): ScheduleStore {
    return this.storeRef
  }

  private emitChanged(): void {
    try {
      this.onChanged?.(this.store.snapshot())
    } catch {
      /* state broadcast is best effort */
    }
  }
}
