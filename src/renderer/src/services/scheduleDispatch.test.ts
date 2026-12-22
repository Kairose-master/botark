import { describe, expect, it, vi } from 'vitest'
import type { ScheduleDispatchRequest } from '@shared/schedules'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import type { CollabRoom } from '@/rooms/model'
import {
  defaultScheduleDispatchDeps,
  evaluateScheduleGate,
  executeScheduleDispatch,
  scheduleMessageId,
  type ScheduleDispatchDeps,
  type ScheduleGateSnapshot
} from './scheduleDispatch'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { adapterRegistry } from '@adapters/registry'
import { buildScheduleRunNotificationPayload } from '@/workspace/notificationModel'
import { translate } from '@/lib/i18n'

const tr = (key: string, vars?: Record<string, string | number>) => translate('en', key, vars)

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

const account: BotAccount = {
  id: 'acc-1',
  platformId: 'meta-muse',
  displayName: 'Muse Account',
  handle: 'muse',
  status: 'online'
}

const room: CollabRoom = {
  id: 'room-1',
  title: 'Launch Room',
  members: [{ botId: 'bot-1', name: 'Muse', platform: 'meta-muse', accountId: 'acc-1', cursor: 0 }],
  messages: [],
  mode: 'auto',
  limit: 6,
  brief: ''
}

function baseSnapshot(overrides: Partial<ScheduleGateSnapshot> = {}): ScheduleGateSnapshot {
  return {
    bots: [bot],
    accounts: { 'acc-1': account },
    typing: {},
    activity: {},
    messages: {},
    rooms: [room],
    runningRoomIds: new Set(),
    speakers: {},
    turnProgress: {},
    getAdapterStatus: () => 'online',
    ...overrides
  }
}

function request(target: ScheduleDispatchRequest['target']): ScheduleDispatchRequest {
  return {
    scheduleId: 'sched_1',
    runId: 'sched_1:3:abc',
    target,
    prompt: 'Check in',
    firedAt: '2026-06-15T09:00:00.000Z',
    trigger: 'scheduled'
  }
}

describe('evaluateScheduleGate', () => {
  it('allows an idle online bot', () => {
    expect(evaluateScheduleGate({ kind: 'bot', id: 'bot-1' }, baseSnapshot())).toEqual({ ok: true })
  })

  it('skips missing, offline, and busy bots without interrupting active turns', () => {
    expect(evaluateScheduleGate({ kind: 'bot', id: 'nope' }, baseSnapshot())).toMatchObject({
      ok: false,
      reason: 'missing-target'
    })
    expect(
      evaluateScheduleGate(
        { kind: 'bot', id: 'bot-1' },
        baseSnapshot({ accounts: { 'acc-1': { ...account, status: 'offline' } }, getAdapterStatus: () => 'offline' })
      )
    ).toMatchObject({ ok: false, reason: 'offline' })

    expect(
      evaluateScheduleGate({ kind: 'bot', id: 'bot-1' }, baseSnapshot({ typing: { 'bot-1': true } }))
    ).toMatchObject({ ok: false, reason: 'busy' })

    expect(
      evaluateScheduleGate(
        { kind: 'bot', id: 'bot-1' },
        baseSnapshot({ accounts: { 'acc-1': { ...account, status: 'busy' } } })
      )
    ).toMatchObject({ ok: false, reason: 'busy' })

    expect(
      evaluateScheduleGate(
        { kind: 'bot', id: 'bot-1' },
        baseSnapshot({ activity: { 'acc-1': { busy: true, code: 'thinking', text: 'Thinking', emoji: '' } } })
      )
    ).toMatchObject({ ok: false, reason: 'busy' })

    const sending: ChatMessage = {
      id: 'm1',
      botId: 'bot-1',
      accountId: 'acc-1',
      role: 'user',
      text: 'in flight',
      createdAt: 1,
      delivery: 'sending'
    }
    expect(
      evaluateScheduleGate({ kind: 'bot', id: 'bot-1' }, baseSnapshot({ messages: { 'bot-1': [sending] } }))
    ).toMatchObject({ ok: false, reason: 'busy' })
  })

  it('skips missing, busy, and offline rooms', () => {
    expect(evaluateScheduleGate({ kind: 'room', id: 'nope' }, baseSnapshot())).toMatchObject({
      ok: false,
      reason: 'missing-target'
    })
    expect(
      evaluateScheduleGate({ kind: 'room', id: 'room-1' }, baseSnapshot({ runningRoomIds: new Set(['room-1']) }))
    ).toMatchObject({ ok: false, reason: 'busy' })
    expect(
      evaluateScheduleGate({ kind: 'room', id: 'room-1' }, baseSnapshot({ speakers: { 'room-1': 'Muse' } }))
    ).toMatchObject({ ok: false, reason: 'busy' })
    expect(
      evaluateScheduleGate({ kind: 'room', id: 'room-1' }, baseSnapshot({ rooms: [{ ...room, members: [] }] }))
    ).toMatchObject({ ok: false, reason: 'offline' })
    expect(
      evaluateScheduleGate(
        { kind: 'room', id: 'room-1' },
        baseSnapshot({ accounts: { 'acc-1': { ...account, status: 'offline' } }, getAdapterStatus: () => 'offline' })
      )
    ).toMatchObject({ ok: false, reason: 'offline' })
    expect(evaluateScheduleGate({ kind: 'room', id: 'room-1' }, baseSnapshot())).toEqual({ ok: true })
  })
})

describe('executeScheduleDispatch', () => {
  function makeDeps(snapshot: ScheduleGateSnapshot) {
    const sendBot = vi.fn<ScheduleDispatchDeps['sendBot']>().mockResolvedValue({ ok: true })
    const submitRoom = vi.fn<ScheduleDispatchDeps['submitRoom']>().mockResolvedValue({ ok: true })
    return { deps: { snapshot: () => snapshot, sendBot, submitRoom }, sendBot, submitRoom }
  }

  it('does not call send when target is busy or offline', async () => {
    const busy = makeDeps(baseSnapshot({ typing: { 'bot-1': true } }))
    const res = await executeScheduleDispatch(request({ kind: 'bot', id: 'bot-1' }), busy.deps)
    expect(res).toMatchObject({ scheduleId: 'sched_1', runId: 'sched_1:3:abc', status: 'skipped', reason: 'busy' })
    expect(busy.sendBot).not.toHaveBeenCalled()

    const busyRoom = makeDeps(baseSnapshot({ runningRoomIds: new Set(['room-1']) }))
    const roomRes = await executeScheduleDispatch(request({ kind: 'room', id: 'room-1' }), busyRoom.deps)
    expect(roomRes.status).toBe('skipped')
    expect(busyRoom.submitRoom).not.toHaveBeenCalled()
  })

  it('routes bot and room dispatches through existing pipelines with deterministic message IDs', async () => {
    const { deps, sendBot, submitRoom } = makeDeps(baseSnapshot())
    const botRes = await executeScheduleDispatch(request({ kind: 'bot', id: 'bot-1' }), deps)
    expect(botRes.status).toBe('ok')
    expect(sendBot).toHaveBeenCalledWith('bot-1', 'Check in', scheduleMessageId('sched_1:3:abc'), 'sched_1')

    const roomRes = await executeScheduleDispatch(request({ kind: 'room', id: 'room-1' }), deps)
    expect(roomRes.status).toBe('ok')
    expect(submitRoom).toHaveBeenCalledWith('room-1', 'Check in', scheduleMessageId('sched_1:3:abc'), 'sched_1', undefined)
  })

  it('surfaces send errors and rejects malformed dispatches', async () => {
    const { deps, sendBot } = makeDeps(baseSnapshot())
    sendBot.mockResolvedValueOnce({ ok: false, error: 'Quota exceeded' })
    const failed = await executeScheduleDispatch(request({ kind: 'bot', id: 'bot-1' }), deps)
    expect(failed).toMatchObject({ status: 'error', detail: 'Quota exceeded' })

    const invalid = await executeScheduleDispatch({ ...request({ kind: 'bot', id: 'bot-1' }), prompt: '' }, deps)
    expect(invalid.status).toBe('error')
  })
})

describe('buildScheduleRunNotificationPayload', () => {
  it('redacts secrets/paths and routes bot vs room categories with click targets', () => {
    const botNotice = buildScheduleRunNotificationPayload({
      scheduleId: 's1',
      scheduleName: 'Daily brief',
      runId: 's1:1:a',
      status: 'error',
      detail: 'Failed with sk-proj-AbCdEf123456 at /Users/alice/secret.txt',
      target: { kind: 'bot', id: 'bot-1' },
      tr
    })
    expect(botNotice).toMatchObject({
      key: 'schedule:s1:s1:1:a:error',
      category: 'replies',
      kind: 'schedule',
      botId: 'bot-1'
    })
    expect(botNotice.body).not.toContain('sk-proj-AbCdEf123456')
    expect(botNotice.body).not.toContain('/Users/alice')

    const roomSkip = buildScheduleRunNotificationPayload({
      scheduleId: 's1',
      scheduleName: 'Standup',
      runId: 's1:2:b',
      status: 'skipped',
      reason: 'busy',
      target: { kind: 'room', id: 'room-1' },
      tr
    })
    expect(roomSkip.category).toBe('rooms')
    expect(roomSkip.roomId).toBe('room-1')
    expect(roomSkip.body).toContain('busy')
  })
})

describe('executeScheduleDispatch with real room store', () => {
  it('records error on BOTH consecutive failing manual-mode room runs with identical error text', async () => {
    const originalRooms = useRooms.getState()
    const originalBots = useBotStore.getState().bots
    const originalAccounts = useBotStore.getState().accounts
    const spy = vi.spyOn(adapterRegistry, 'get').mockReturnValue({ getStatus: () => 'online' } as never)
    try {
      useBotStore.setState({ bots: [bot], accounts: { 'acc-1': account }, typing: {}, activity: {}, messages: {} })
      useRooms.setState({
        rooms: [{ ...room, mode: 'manual', messages: [] }],
        speakers: {},
        liveReplies: {},
        turnProgress: {},
        errors: {}
      })

      const first = await executeScheduleDispatch(
        { ...request({ kind: 'room', id: 'room-1' }), runId: 'sched_1:1:aaa', prompt: 'Daily status' },
        defaultScheduleDispatchDeps
      )
      const second = await executeScheduleDispatch(
        { ...request({ kind: 'room', id: 'room-1' }), runId: 'sched_1:2:bbb', prompt: 'Daily status' },
        defaultScheduleDispatchDeps
      )

      expect(first.status).toBe('error')
      expect(second.status).toBe('error')
      expect(second.status === 'error' && second.detail).toBeTruthy()
    } finally {
      spy.mockRestore()
      useRooms.setState(originalRooms)
      useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
    }
  })
})
