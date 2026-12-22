import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotificationsRequest } from '@shared/notifications'
import type { ScheduleDispatchRequest, SchedulesRequest } from '@shared/schedules'
import { useBotStore } from '@/store/botStore'
import { EMPTY_SCHEDULES, useSchedulesStore } from '@/store/schedulesStore'
import type { Bot } from '@/types'
import { startSchedulesBridge } from './schedulesBridge'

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

describe('startSchedulesBridge', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  let scheduleRequests: SchedulesRequest[]
  let notifications: NotificationsRequest[]
  let dispatchListener: ((req: ScheduleDispatchRequest) => void) | undefined
  let changedListener: ((state: { schedules: never[]; history: Record<string, never[]> }) => void) | undefined
  let focusState: { visibilityState: string; focused: boolean }

  beforeEach(() => {
    scheduleRequests = []
    notifications = []
    dispatchListener = undefined
    changedListener = undefined
    focusState = { visibilityState: 'hidden', focused: false }
    useBotStore.setState({
      bots: [bot],
      accounts: {
        'acc-1': { id: 'acc-1', platformId: 'meta-muse', displayName: 'Muse', handle: 'muse', status: 'offline' }
      },
      typing: {},
      activity: {},
      messages: {}
    })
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
            scheduleRequests.push(req)
            return { schedules: [], history: {} }
          }),
          onChanged: vi.fn((listener: typeof changedListener) => {
            changedListener = listener
            return () => {}
          }),
          onDispatch: vi.fn((listener: typeof dispatchListener) => {
            dispatchListener = listener
            return () => {}
          })
        },
        notifications: {
          request: vi.fn(async (req: NotificationsRequest) => {
            notifications.push(req)
            return {
              state: { supported: true, enabled: true, categories: { approvals: true, replies: true, rooms: true } },
              sendResult: { shown: true }
            }
          }),
          onClick: vi.fn(() => () => {})
        }
      }
    })
    vi.stubGlobal('document', {
      visibilityState: focusState.visibilityState,
      hasFocus: () => focusState.focused
    })
  })

  afterEach(() => {
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
    vi.unstubAllGlobals()
  })

  it('announces readiness, skips offline targets, reports completion, and notifies only when unfocused', async () => {
    const stop = startSchedulesBridge()
    await Promise.resolve()
    expect(scheduleRequests[0]).toEqual({ op: 'rendererReady' })
    expect(useSchedulesStore.getState().hydrated).toBe(true)

    dispatchListener?.({
      scheduleId: 'sched_1',
      runId: 'sched_1:1:abc',
      target: { kind: 'bot', id: 'bot-1' },
      prompt: 'Hello',
      firedAt: '2026-06-15T09:00:00.000Z',
      trigger: 'scheduled'
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(scheduleRequests).toContainEqual({
      op: 'completeRun',
      result: expect.objectContaining({
        scheduleId: 'sched_1',
        runId: 'sched_1:1:abc',
        status: 'skipped',
        reason: 'offline'
      })
    })
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({
      op: 'send',
      payload: { kind: 'schedule', category: 'replies', botId: 'bot-1' }
    })

    // Focused window suppresses the OS banner but still reports the run result.
    ;(document as { visibilityState: string }).visibilityState = 'visible'
    focusState.focused = true
    dispatchListener?.({
      scheduleId: 'sched_1',
      runId: 'sched_1:2:def',
      target: { kind: 'bot', id: 'bot-1' },
      prompt: 'Hello again',
      firedAt: '2026-06-15T09:10:00.000Z',
      trigger: 'scheduled'
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(notifications).toHaveLength(1)
    expect(scheduleRequests).toContainEqual({
      op: 'completeRun',
      result: expect.objectContaining({ runId: 'sched_1:2:def', status: 'skipped', reason: 'offline' })
    })
    stop()
  })
})
