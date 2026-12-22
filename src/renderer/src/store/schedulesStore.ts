import { create } from 'zustand'
import {
  sanitizeSchedulesStateView,
  validateScheduleDraft,
  type ScheduleDraft,
  type ScheduleItem,
  type ScheduleRunEntry,
  type ScheduleTarget,
  type SchedulesRequest,
  type SchedulesStateView
} from '@shared/schedules'
import { getBridge } from '@/lib/bridge'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from './botStore'

export const EMPTY_SCHEDULES: readonly ScheduleItem[] = Object.freeze([])
export const EMPTY_SCHEDULE_RUNS: readonly ScheduleRunEntry[] = Object.freeze([])

interface SchedulesStoreState {
  available: boolean
  hydrated: boolean
  schedules: readonly ScheduleItem[]
  history: Record<string, ScheduleRunEntry[]>
  busyIds: Record<string, boolean>
  error: string | null
  applyState: (view: SchedulesStateView) => void
  refresh: () => Promise<void>
  create: (draft: ScheduleDraft) => Promise<void>
  update: (id: string, draft: ScheduleDraft) => Promise<void>
  setEnabled: (id: string, enabled: boolean) => Promise<void>
  runNow: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
}

export function assertScheduleTargetExists(target: ScheduleTarget): void {
  const exists =
    target.kind === 'bot'
      ? useBotStore.getState().bots.some((bot) => bot.id === target.id)
      : useRooms.getState().rooms.some((room) => room.id === target.id)
  if (!exists) {
    throw new Error(target.kind === 'bot' ? 'Target bot no longer exists' : 'Target room no longer exists')
  }
}

function setBusy(id: string, busy: boolean): Partial<SchedulesStoreState> {
  const current = useSchedulesStore.getState().busyIds
  if (Boolean(current[id]) === busy) return {}
  const next = { ...current }
  if (busy) next[id] = true
  else delete next[id]
  return { busyIds: next }
}

export const useSchedulesStore = create<SchedulesStoreState>()((set, get) => {
  const mutate = async (id: string, request: SchedulesRequest): Promise<void> => {
    const bridge = getBridge()?.schedules
    if (!bridge) throw new Error('Schedules are available in the desktop app')
    set({ ...setBusy(id, true), error: null })
    try {
      const view = await bridge.request(request)
      get().applyState(view)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      set({ error: message })
      throw error
    } finally {
      set(setBusy(id, false))
    }
  }

  return {
    available: Boolean(getBridge()?.schedules),
    hydrated: false,
    schedules: EMPTY_SCHEDULES,
    history: {},
    busyIds: {},
    error: null,

    applyState: (view) => {
      const safe = sanitizeSchedulesStateView(view)
      if (!safe) return
      const sameSchedules =
        safe.schedules.length === get().schedules.length &&
        safe.schedules.every((item, index) => JSON.stringify(item) === JSON.stringify(get().schedules[index]))
      set({
        available: true,
        hydrated: true,
        schedules: sameSchedules ? get().schedules : safe.schedules,
        history: safe.history
      })
    },

    refresh: async () => {
      const bridge = getBridge()?.schedules
      if (!bridge) return
      try {
        const view = await bridge.request({ op: 'list' })
        get().applyState(view)
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) })
      }
    },

    create: async (draft) => {
      const validated = validateScheduleDraft(draft)
      if (!validated.ok) throw new Error(validated.error)
      assertScheduleTargetExists(validated.value.target)
      await mutate('new', { op: 'create', draft: validated.value })
    },

    update: async (id, draft) => {
      const validated = validateScheduleDraft(draft)
      if (!validated.ok) throw new Error(validated.error)
      assertScheduleTargetExists(validated.value.target)
      await mutate(id, { op: 'update', id, draft: validated.value })
    },

    setEnabled: async (id, enabled) => {
      await mutate(id, { op: 'setEnabled', id, enabled })
    },

    runNow: async (id) => {
      await mutate(id, { op: 'runNow', id })
    },

    remove: async (id) => {
      await mutate(id, { op: 'delete', id })
    }
  }
})

export const selectSchedulesList = (state: Pick<SchedulesStoreState, 'schedules'>): readonly ScheduleItem[] =>
  state.schedules.length > 0 ? state.schedules : EMPTY_SCHEDULES

export const selectScheduleHistory =
  (id: string) =>
  (state: Pick<SchedulesStoreState, 'history'>): readonly ScheduleRunEntry[] =>
    Object.hasOwn(state.history, id) && state.history[id]?.length ? state.history[id]! : EMPTY_SCHEDULE_RUNS
