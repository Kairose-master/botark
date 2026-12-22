import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SchedulesRequest, SchedulesStateView } from '@shared/schedules'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import {
  EMPTY_SCHEDULE_RUNS,
  EMPTY_SCHEDULES,
  selectScheduleHistory,
  selectSchedulesList,
  useSchedulesStore
} from './schedulesStore'

const bot: Bot = {
  id: 'bot-1',
  name: 'Muse',
  emoji: '',
  description: '',
  platformId: 'meta-muse',
  groupId: 'g1',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const snapshot: SchedulesStateView = {
  schedules: [
    {
      id: 'sched_1',
      name: 'Morning',
      target: { kind: 'bot', id: 'bot-1' },
      prompt: 'Hi',
      schedule: { kind: 'daily', time: '09:00' },
      timezone: 'UTC',
      enabled: true,
      nextRunAt: '2026-06-16T09:00:00.000Z',
      lastRunAt: null,
      lastFiredSlot: null,
      missedRunPolicy: 'skip',
      graceMinutes: 15,
      createdAt: '2026-06-15T08:00:00.000Z',
      updatedAt: '2026-06-15T08:00:00.000Z'
    }
  ],
  history: {}
}

describe('useSchedulesStore', () => {
  const originalBots = useBotStore.getState().bots
  const originalRooms = useRooms.getState().rooms
  let requests: SchedulesRequest[]

  beforeEach(() => {
    requests = []
    useBotStore.setState({ bots: [bot] })
    useRooms.setState({ rooms: [] })
    useSchedulesStore.setState({
      available: true,
      hydrated: false,
      schedules: EMPTY_SCHEDULES,
      history: {},
      busyIds: {},
      error: null
    })
    vi.stubGlobal('window', {
      electron: {
        schedules: {
          request: vi.fn(async (req: SchedulesRequest) => {
            requests.push(req)
            return snapshot
          }),
          onChanged: vi.fn(() => () => {}),
          onDispatch: vi.fn(() => () => {})
        }
      }
    })
  })

  afterEach(() => {
    useBotStore.setState({ bots: originalBots })
    useRooms.setState({ rooms: originalRooms })
    vi.unstubAllGlobals()
  })

  it('keeps selectors referentially stable across unrelated updates', () => {
    const firstList = selectSchedulesList(useSchedulesStore.getState())
    const firstHistory = selectScheduleHistory('missing')(useSchedulesStore.getState())
    expect(firstList).toBe(EMPTY_SCHEDULES)
    expect(firstHistory).toBe(EMPTY_SCHEDULE_RUNS)

    useSchedulesStore.getState().applyState(snapshot)
    const listAfterHydrate = selectSchedulesList(useSchedulesStore.getState())
    useSchedulesStore.setState({ error: 'unrelated' })
    expect(selectSchedulesList(useSchedulesStore.getState())).toBe(listAfterHydrate)
    expect(selectScheduleHistory('missing')(useSchedulesStore.getState())).toBe(EMPTY_SCHEDULE_RUNS)
  })

  it('validates target existence in renderer before creating schedules', async () => {
    await expect(
      useSchedulesStore.getState().create({
        name: 'Ghost',
        target: { kind: 'bot', id: 'deleted-bot' },
        prompt: 'Hello',
        schedule: { kind: 'daily', time: '09:00' },
        timezone: 'UTC'
      })
    ).rejects.toThrow(/no longer exists/i)
    expect(requests).toHaveLength(0)

    await useSchedulesStore.getState().create({
      name: 'Real',
      target: { kind: 'bot', id: 'bot-1' },
      prompt: 'Hello',
      schedule: { kind: 'daily', time: '09:00' },
      timezone: 'UTC'
    })
    expect(requests[0]?.op).toBe('create')
    expect(useSchedulesStore.getState().schedules).toHaveLength(1)
  })
})
