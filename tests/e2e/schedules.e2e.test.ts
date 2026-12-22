import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness, MockNotification } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import type { IncomingMessage, PlatformAdapter } from '@adapters/types'
import { adapterRegistry } from '@adapters/registry'
import { SCHEDULES_CHANNEL, type SchedulesRequest, type SchedulesStateView } from '@shared/schedules'
import {
  notifySchedulesRendererUnavailable,
  registerSchedulesIpc,
  resetSchedulesForTests,
  startSchedules,
  stopSchedules
} from '@main/schedules/schedulesIpc'
import { registerNotificationsIpc, resetNotificationsForTests } from '@main/notifications/notificationsIpc'
import { startSchedulesBridge } from '@/services/schedulesBridge'
import { useBotStore } from '@/store/botStore'
import { useSchedulesStore } from '@/store/schedulesStore'
import type { Bot, BotAccount } from '@/types'

function request(raw: SchedulesRequest | unknown): Promise<SchedulesStateView> {
  return electronHarness.invokeIpc<SchedulesStateView>(SCHEDULES_CHANNEL, raw)
}

function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('Timed out waiting for condition'))
      setTimeout(poll, 15)
    }
    poll()
  })
}

const bot: Bot = {
  id: 'bot-e2e',
  name: 'E2E Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-e2e'],
  activeAccountId: 'acc-e2e',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

function makeAccount(status: BotAccount['status']): BotAccount {
  return { id: 'acc-e2e', platformId: 'hermes', displayName: 'E2E', handle: 'e2e', status }
}

describe('E2E: local scheduled prompts & room automations', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalMessages = useBotStore.getState().messages
  const originalTyping = useBotStore.getState().typing
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let stopRenderer: (() => void) | undefined

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetSchedulesForTests()
    resetNotificationsForTests()
    registerNotificationsIpc(() => win as unknown as Electron.BrowserWindow)
    registerSchedulesIpc(() => win as unknown as Electron.BrowserWindow)

    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-e2e': makeAccount('online') },
      messages: {},
      typing: {},
      activity: {}
    })
    useSchedulesStore.setState({ hydrated: false, schedules: [], history: {}, busyIds: {}, error: null })

    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => false })
  })

  afterEach(() => {
    stopRenderer?.()
    stopRenderer = undefined
    stopSchedules()
    resetSchedulesForTests()
    resetNotificationsForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({
      bots: originalBots,
      accounts: originalAccounts,
      messages: originalMessages,
      typing: originalTyping
    })
  })

  it('persists 0600 schedules, validates inputs, and rejects forged frames', async () => {
    const created = await request({
      op: 'create',
      draft: {
        name: 'Morning brief',
        target: { kind: 'bot', id: bot.id },
        prompt: 'Summarize overnight updates',
        schedule: { kind: 'daily', time: '09:00' },
        timezone: 'Asia/Shanghai',
        missedRunPolicy: 'catch-up',
        graceMinutes: 20
      }
    })
    expect(created.schedules).toHaveLength(1)
    const id = created.schedules[0]!.id
    if (process.platform !== 'win32') {
      expect(statSync(join(electronHarness.userDataDir, 'schedules.json')).mode & 0o777).toBe(0o600)
    }

    await expect(
      request({
        op: 'create',
        draft: {
          name: 'Bad cron',
          target: { kind: 'bot', id: bot.id },
          prompt: 'hi',
          schedule: { kind: 'cron', expression: '*/0 * * * *' },
          timezone: 'UTC'
        }
      })
    ).rejects.toThrow(/cron/i)

    const handler = electronHarness.ipcHandlers.get(SCHEDULES_CHANNEL)!
    await expect(handler({ sender: win.webContents, senderFrame: {} }, { op: 'list' })).rejects.toThrow(
      'Desktop window required'
    )

    const paused = await request({ op: 'setEnabled', id, enabled: false })
    expect(paused.schedules[0]!.enabled).toBe(false)
    const deleted = await request({ op: 'delete', id })
    expect(deleted.schedules).toHaveLength(0)
  })

  it('dispatches Run now through the real renderer botStore pipeline and records history', async () => {
    const sendMessage = vi.fn<PlatformAdapter['sendMessage']>(async ({ userMessageId, onAccepted }) => {
      onAccepted?.('session-e2e')
      return { messageId: userMessageId ?? 'm1', acceptedAt: Date.now() }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'hermes',
      getStatus: () => 'online',
      sendMessage,
      subscribe: () => () => {}
    } as unknown as PlatformAdapter)

    startSchedules()
    stopRenderer = startSchedulesBridge()
    await waitFor(() => useSchedulesStore.getState().hydrated)

    const created = await request({
      op: 'create',
      draft: {
        name: 'Manual check',
        target: { kind: 'bot', id: bot.id },
        prompt: 'Hello from schedule',
        schedule: { kind: 'daily', time: '09:00' },
        timezone: 'UTC'
      }
    })
    const id = created.schedules[0]!.id
    await request({ op: 'runNow', id })
    await waitFor(() => useSchedulesStore.getState().history[id]?.length === 1)

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(useSchedulesStore.getState().history[id]![0]).toMatchObject({ status: 'ok', trigger: 'manual' })
    expect(useBotStore.getState().messages[bot.id]).toHaveLength(1)
    // Re-enabled recurring schedule keeps its nextRunAt after a manual run.
    expect(useSchedulesStore.getState().schedules[0]!.enabled).toBe(true)
    expect(useSchedulesStore.getState().schedules[0]!.nextRunAt).toBeTruthy()
  })

  it('skips busy and offline targets without interrupting active turns, and notifies when unfocused', async () => {
    const sendMessage = vi.fn<PlatformAdapter['sendMessage']>()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'hermes',
      getStatus: () => 'busy',
      sendMessage,
      subscribe: () => () => {}
    } as unknown as PlatformAdapter)

    useBotStore.setState({ typing: { [bot.id]: true } })
    startSchedules()
    stopRenderer = startSchedulesBridge()
    await waitFor(() => useSchedulesStore.getState().hydrated)

    const busyCreated = await request({
      op: 'create',
      draft: {
        name: 'Busy check sk-proj-AbCdEf123456',
        target: { kind: 'bot', id: bot.id },
        prompt: 'Do not interrupt',
        schedule: { kind: 'daily', time: '09:00' },
        timezone: 'UTC'
      }
    })
    const busyId = busyCreated.schedules[0]!.id
    await request({ op: 'runNow', id: busyId })
    await waitFor(() => useSchedulesStore.getState().history[busyId]?.length === 1)

    expect(sendMessage).not.toHaveBeenCalled()
    expect(useBotStore.getState().typing[bot.id]).toBe(true)
    expect(useSchedulesStore.getState().history[busyId]![0]).toMatchObject({ status: 'skipped', reason: 'busy' })
    expect(MockNotification.instances).toHaveLength(1)
    expect(MockNotification.instances[0]!.options.title).not.toContain('sk-proj-AbCdEf123456')

    // Now go offline and confirm reason becomes `offline`.
    useBotStore.setState({ typing: {}, accounts: { 'acc-e2e': makeAccount('offline') } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'hermes',
      getStatus: () => 'offline',
      sendMessage,
      subscribe: () => () => {}
    } as unknown as PlatformAdapter)
    await request({ op: 'runNow', id: busyId })
    await waitFor(() => useSchedulesStore.getState().history[busyId]?.length === 2)
    expect(useSchedulesStore.getState().history[busyId]![1]).toMatchObject({ status: 'skipped', reason: 'offline' })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('applies missed-run skip vs catch-up on launch and never double-fires across renderer reloads', async () => {
    const now = Date.now()
    const pastSlot = new Date(now - 5 * 60_000).toISOString()
    writeFileSync(
      join(electronHarness.userDataDir, 'schedules.json'),
      JSON.stringify({
        version: 1,
        runSeq: 0,
        schedules: [
          {
            id: 'sched_skip',
            name: 'Skip missed',
            target: { kind: 'bot', id: bot.id },
            prompt: 'skip me',
            schedule: { kind: 'interval', every: 10, unit: 'minutes' },
            timezone: 'UTC',
            enabled: true,
            nextRunAt: pastSlot,
            lastRunAt: null,
            lastFiredSlot: null,
            missedRunPolicy: 'skip',
            graceMinutes: 30,
            createdAt: pastSlot,
            updatedAt: pastSlot
          },
          {
            id: 'sched_catchup',
            name: 'Catch up once',
            target: { kind: 'bot', id: bot.id },
            prompt: 'catch up',
            schedule: { kind: 'interval', every: 10, unit: 'minutes' },
            timezone: 'UTC',
            enabled: true,
            nextRunAt: pastSlot,
            lastRunAt: null,
            lastFiredSlot: null,
            missedRunPolicy: 'catch-up',
            graceMinutes: 15,
            createdAt: pastSlot,
            updatedAt: pastSlot
          }
        ],
        history: {}
      })
    )

    const sendMessage = vi.fn<PlatformAdapter['sendMessage']>(async ({ userMessageId }) => ({
      messageId: userMessageId ?? 'm1',
      acceptedAt: Date.now()
    }))
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'hermes',
      getStatus: () => 'online',
      sendMessage,
      subscribe: () => () => {}
    } as unknown as PlatformAdapter)

    startSchedules()
    stopRenderer = startSchedulesBridge()
    await waitFor(
      () =>
        Boolean(useSchedulesStore.getState().history['sched_skip']?.length) &&
        Boolean(useSchedulesStore.getState().history['sched_catchup']?.length)
    )

    expect(useSchedulesStore.getState().history['sched_skip']![0]).toMatchObject({ status: 'skipped', reason: 'missed' })
    expect(useSchedulesStore.getState().history['sched_catchup']![0]).toMatchObject({ status: 'ok' })
    expect(sendMessage).toHaveBeenCalledTimes(1)

    // Simulate renderer reload + main tick at the same wall-clock instant: no second send.
    notifySchedulesRendererUnavailable()
    stopRenderer()
    stopRenderer = startSchedulesBridge()
    await request({ op: 'list' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(useSchedulesStore.getState().history['sched_catchup']).toHaveLength(1)
  })
})

describe('E2E: scheduled room briefs (repeated failure + ACK)', () => {
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let stopRenderer: (() => void) | undefined

  beforeEach(async () => {
    const { useRooms } = await import('@/rooms/roomStore')
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetSchedulesForTests()
    resetNotificationsForTests()
    registerNotificationsIpc(() => win as unknown as Electron.BrowserWindow)
    registerSchedulesIpc(() => win as unknown as Electron.BrowserWindow)
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-e2e': makeAccount('online') },
      messages: {},
      typing: {},
      activity: {}
    })
    useRooms.setState({
      rooms: [
        {
          id: 'room-e2e',
          title: 'Manual Room',
          members: [{ botId: bot.id, name: 'E2E Bot', platform: 'hermes', accountId: 'acc-e2e', cursor: 0 }],
          messages: [],
          mode: 'manual',
          limit: 6,
          brief: ''
        }
      ],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {}
    })
    useSchedulesStore.setState({ hydrated: false, schedules: [], history: {}, busyIds: {}, error: null })
    let emitRoomReply!: (msg: IncomingMessage) => void
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'hermes',
      getStatus: () => 'online',
      onMessage: (listener: typeof emitRoomReply) => {
        emitRoomReply = listener
        return () => {}
      },
      sendMessage: vi.fn(async (m) => {
        m.onAccepted?.('session-e2e')
        emitRoomReply({
          id: `reply_${Date.now()}`,
          conversationId: m.conversationId,
          accountId: m.accountId,
          text: '[FINAL] All good',
          createdAt: Date.now()
        } as IncomingMessage)
        return { messageId: `m_${Date.now()}`, acceptedAt: Date.now(), sessionId: 'session-e2e' }
      }),
      subscribe: () => () => {}
    } as unknown as PlatformAdapter)
    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => false })
  })

  afterEach(() => {
    stopRenderer?.()
    stopRenderer = undefined
    stopSchedules()
    resetSchedulesForTests()
    resetNotificationsForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('records error on consecutive identical manual-room failures and never sends a success toast', async () => {
    startSchedules()
    stopRenderer = startSchedulesBridge()
    await waitFor(() => useSchedulesStore.getState().hydrated)

    const created = await request({
      op: 'create',
      draft: {
        name: 'Room status',
        target: { kind: 'room', id: 'room-e2e' },
        prompt: 'Daily status',
        schedule: { kind: 'daily', time: '09:00' },
        timezone: 'UTC'
      }
    })
    const id = created.schedules[0]!.id
    await request({ op: 'runNow', id })
    await waitFor(() => useSchedulesStore.getState().history[id]?.length === 1)
    await request({ op: 'runNow', id })
    await waitFor(() => useSchedulesStore.getState().history[id]?.length === 2)
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(useSchedulesStore.getState().history[id]!.map((r) => r.status)).toEqual(['error', 'error'])
    expect(MockNotification.instances.every((n) => n.options.title.startsWith('Schedule failed'))).toBe(true)
  })

  it('sends ackRun and tags scheduled room briefs with scheduleId when accepted', async () => {
    const { useRooms } = await import('@/rooms/roomStore')
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => ({ ...r, mode: 'auto' }))
    }))
    const acked: unknown[] = []
    const origHandler = electronHarness.ipcHandlers.get(SCHEDULES_CHANNEL)!
    electronHarness.ipcHandlers.set(SCHEDULES_CHANNEL, (event, raw) => {
      if ((raw as { op?: string })?.op === 'ackRun') acked.push(raw)
      return origHandler(event, raw)
    })

    startSchedules()
    stopRenderer = startSchedulesBridge()
    await waitFor(() => useSchedulesStore.getState().hydrated)
    const created = await request({
      op: 'create',
      draft: {
        name: 'Room ok',
        target: { kind: 'room', id: 'room-e2e' },
        prompt: 'Daily status',
        schedule: { kind: 'daily', time: '09:00' },
        timezone: 'UTC'
      }
    })
    const id = created.schedules[0]!.id
    await request({ op: 'runNow', id })
    await waitFor(() => useSchedulesStore.getState().history[id]?.length === 1)
    await waitFor(() => acked.length === 1)

    const brief = useRooms.getState().rooms[0]!.messages[0]!
    expect(brief.author).toBe('User')
    expect(brief.scheduleId).toBe(id)
    expect(useSchedulesStore.getState().history[id]![0]!.status).toBe('ok')
  })
})
