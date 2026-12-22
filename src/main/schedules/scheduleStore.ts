import { chmodSync } from 'node:fs'
import { createId } from '@shared/id'
import { computeNextRunAt, isValidScheduleIdentifier, validateScheduleSpec } from '@shared/scheduleTime'
import {
  SCHEDULE_HISTORY_LIMIT,
  SCHEDULE_ID_MAX,
  SCHEDULE_MAX_COUNT,
  normalizeSchedulesDocument,
  type ScheduleDraft,
  type ScheduleItem,
  type ScheduleRunEntry,
  type ScheduleRunOutcome,
  type ScheduleRunTrigger,
  type SchedulesDocument,
  type SchedulesStateView
} from '@shared/schedules'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

export interface ScheduleStoreOptions {
  filePath: string
  now?: () => number
  defaultEnabledOnLoad?: boolean
}

interface PendingRun {
  scheduleId: string
  firedAt: string
  trigger: ScheduleRunTrigger
}

function sameSpec(a: ScheduleItem['schedule'], b: ScheduleItem['schedule']): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export class ScheduleStore {
  private readonly filePath: string
  private readonly now: () => number
  private doc: SchedulesDocument
  private readonly pending = new Map<string, PendingRun>()
  private snapshotCache: SchedulesStateView | null = null

  constructor(options: ScheduleStoreOptions) {
    this.filePath = options.filePath
    this.now = options.now ?? Date.now
    this.doc = this.load(options.defaultEnabledOnLoad ?? true)
  }

  private load(defaultEnabled: boolean): SchedulesDocument {
    const raw = readJsonFile<unknown>(
      this.filePath,
      null,
      (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))
    )
    if (raw !== null && process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    return normalizeSchedulesDocument(raw, { nowMs: this.now(), defaultEnabled })
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.doc, 0o600)
    this.snapshotCache = null
  }

  snapshot(): SchedulesStateView {
    if (this.snapshotCache) return this.snapshotCache
    const history: Record<string, ScheduleRunEntry[]> = Object.create(null) as Record<string, ScheduleRunEntry[]>
    for (const [id, list] of Object.entries(this.doc.history)) {
      history[id] = list.map((entry) => ({ ...entry }))
    }
    this.snapshotCache = {
      schedules: this.doc.schedules.map((item) => ({ ...item, target: { ...item.target } })),
      history
    }
    return this.snapshotCache
  }

  get schedules(): readonly ScheduleItem[] {
    return this.doc.schedules
  }

  get(id: string): ScheduleItem | undefined {
    return this.doc.schedules.find((item) => item.id === id)
  }

  private historyFor(scheduleId: string): ScheduleRunEntry[] {
    return Object.hasOwn(this.doc.history, scheduleId) ? (this.doc.history[scheduleId] ?? []) : []
  }

  private nextRunId(scheduleId: string): string {
    this.doc.runSeq += 1
    return `${scheduleId}:${this.doc.runSeq}:${this.now().toString(36)}`
  }

  create(input: ScheduleDraft, id = createId('sched')): ScheduleItem {
    if (this.doc.schedules.length >= SCHEDULE_MAX_COUNT) {
      throw new Error(`Maximum of ${SCHEDULE_MAX_COUNT} schedules reached`)
    }
    if (!isValidScheduleIdentifier(id, SCHEDULE_ID_MAX) || this.get(id)) {
      throw new Error('Invalid or duplicate schedule id')
    }
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const enabled = input.enabled ?? true
    const nextRunAt = enabled ? this.initialNextRun(input, nowMs) : null
    const item: ScheduleItem = {
      id,
      name: input.name,
      target: { ...input.target },
      prompt: input.prompt,
      schedule: input.schedule,
      timezone: input.timezone,
      enabled: enabled && nextRunAt !== null,
      nextRunAt,
      lastRunAt: null,
      lastFiredSlot: null,
      missedRunPolicy: input.missedRunPolicy ?? 'skip',
      graceMinutes: input.graceMinutes ?? 15,
      createdAt: nowIso,
      updatedAt: nowIso
    }
    this.doc.schedules.push(item)
    this.persist()
    return { ...item, target: { ...item.target } }
  }

  private initialNextRun(draft: Pick<ScheduleDraft, 'schedule' | 'timezone'>, nowMs: number): string | null {
    // Preserve a past/near `once.at` so the next tick applies missed-run policy.
    if (draft.schedule.kind === 'once') return validateScheduleSpec(draft.schedule).ok ? draft.schedule.at : null
    return computeNextRunAt(draft.schedule, draft.timezone, nowMs)
  }

  update(id: string, input: ScheduleDraft): ScheduleItem {
    const index = this.doc.schedules.findIndex((item) => item.id === id)
    const prev = this.doc.schedules[index]
    if (!prev) throw new Error('Schedule not found')
    const nowMs = this.now()
    const enabled = input.enabled ?? prev.enabled
    const timingChanged =
      !sameSpec(prev.schedule, input.schedule) || prev.timezone !== input.timezone || (!prev.enabled && enabled)
    let nextRunAt = enabled ? (timingChanged ? this.initialNextRun(input, nowMs) : prev.nextRunAt) : null
    if (enabled && !nextRunAt) nextRunAt = this.initialNextRun(input, nowMs)
    const next: ScheduleItem = {
      ...prev,
      name: input.name,
      target: { ...input.target },
      prompt: input.prompt,
      schedule: input.schedule,
      timezone: input.timezone,
      enabled: enabled && nextRunAt !== null,
      nextRunAt,
      lastFiredSlot: timingChanged ? null : prev.lastFiredSlot,
      missedRunPolicy: input.missedRunPolicy ?? prev.missedRunPolicy,
      graceMinutes: input.graceMinutes ?? prev.graceMinutes,
      updatedAt: new Date(nowMs).toISOString()
    }
    this.doc.schedules[index] = next
    this.persist()
    return { ...next, target: { ...next.target } }
  }

  setEnabled(id: string, enabled: boolean): ScheduleItem {
    const index = this.doc.schedules.findIndex((item) => item.id === id)
    const prev = this.doc.schedules[index]
    if (!prev) throw new Error('Schedule not found')
    if (prev.enabled === enabled && (!enabled || prev.nextRunAt !== null)) return { ...prev, target: { ...prev.target } }
    let nextRunAt: string | null = null
    if (enabled) {
      nextRunAt = computeNextRunAt(prev.schedule, prev.timezone, this.now())
      if (!nextRunAt) {
        throw new Error('One-time schedule is in the past; update its time before enabling')
      }
    }
    const next: ScheduleItem = {
      ...prev,
      enabled,
      nextRunAt,
      lastFiredSlot: enabled ? null : prev.lastFiredSlot,
      updatedAt: new Date(this.now()).toISOString()
    }
    this.doc.schedules[index] = next
    this.persist()
    return { ...next, target: { ...next.target } }
  }

  delete(id: string): boolean {
    const index = this.doc.schedules.findIndex((item) => item.id === id)
    if (index < 0) return false
    this.doc.schedules.splice(index, 1)
    if (Object.hasOwn(this.doc.history, id)) delete this.doc.history[id]
    for (const [runId, pending] of this.pending) {
      if (pending.scheduleId === id) this.pending.delete(runId)
    }
    this.persist()
    return true
  }

  /**
   * Atomically claim a slot (or manual run) and persist the advanced schedule
   * BEFORE the caller dispatches to the renderer, so crashes/reloads/overlapping
   * ticks can never charge the same scheduled slot twice.
   */
  claimRun(
    id: string,
    input: { slot: string | null; trigger: ScheduleRunTrigger }
  ): { runId: string; schedule: ScheduleItem; firedAt: string } | null {
    const index = this.doc.schedules.findIndex((item) => item.id === id)
    const prev = this.doc.schedules[index]
    if (!prev) return null
    const nowMs = this.now()
    const firedAt = new Date(nowMs).toISOString()

    if (input.slot !== null) {
      if (!prev.enabled || prev.nextRunAt !== input.slot || prev.lastFiredSlot === input.slot) return null
    }

    const runId = this.nextRunId(id)
    let next = prev
    if (input.slot !== null) {
      next = this.advanceAfterSlot(prev, input.slot, nowMs, firedAt)
      this.doc.schedules[index] = next
    }
    this.pending.set(runId, { scheduleId: id, firedAt, trigger: input.trigger })
    this.persist()
    return { runId, schedule: { ...next, target: { ...next.target } }, firedAt }
  }

  private advanceAfterSlot(prev: ScheduleItem, slot: string, nowMs: number, firedAt: string): ScheduleItem {
    if (prev.schedule.kind === 'once') {
      return { ...prev, enabled: false, nextRunAt: null, lastRunAt: firedAt, lastFiredSlot: slot }
    }
    const nextRunAt = computeNextRunAt(prev.schedule, prev.timezone, Math.max(nowMs, Date.parse(slot)))
    return {
      ...prev,
      enabled: nextRunAt !== null,
      nextRunAt,
      lastRunAt: firedAt,
      lastFiredSlot: slot
    }
  }

  skipMissed(id: string, slot: string): ScheduleRunEntry | null {
    const index = this.doc.schedules.findIndex((item) => item.id === id)
    const prev = this.doc.schedules[index]
    if (!prev || !prev.enabled || prev.lastFiredSlot === slot) return null
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const runId = this.nextRunId(id)
    this.doc.schedules[index] = this.advanceAfterSlot(prev, slot, nowMs, nowIso)
    const entry: ScheduleRunEntry = {
      runId,
      firedAt: nowIso,
      finishedAt: nowIso,
      status: 'skipped',
      trigger: 'scheduled',
      reason: 'missed',
      detail: `Missed scheduled slot ${slot}`
    }
    this.appendHistory(id, entry)
    this.persist()
    return entry
  }

  completeRun(
    scheduleId: string,
    runId: string,
    result: ScheduleRunOutcome
  ): ScheduleRunEntry | null {
    const existing = this.historyFor(scheduleId).find((entry) => entry.runId === runId)
    if (existing) return existing
    const pending = this.pending.get(runId)
    if (!pending || pending.scheduleId !== scheduleId) return null
    this.pending.delete(runId)
    const entry: ScheduleRunEntry = {
      runId,
      firedAt: pending.firedAt,
      finishedAt: new Date(this.now()).toISOString(),
      status: result.status,
      trigger: pending.trigger,
      ...(result.status === 'skipped' ? { reason: result.reason } : {}),
      ...(result.detail ? { detail: result.detail } : {})
    }
    this.appendHistory(scheduleId, entry)
    this.persist()
    return entry
  }

  hasPendingRun(scheduleId: string): boolean {
    for (const pending of this.pending.values()) {
      if (pending.scheduleId === scheduleId) return true
    }
    return false
  }

  private appendHistory(scheduleId: string, entry: ScheduleRunEntry): void {
    const list = [...this.historyFor(scheduleId), entry].slice(-SCHEDULE_HISTORY_LIMIT)
    Object.defineProperty(this.doc.history, scheduleId, {
      value: list,
      writable: true,
      enumerable: true,
      configurable: true
    })
  }
}
