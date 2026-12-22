import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboxRequest, OutboxStateView } from '@shared/outbox'
import {
  EMPTY_OUTBOX_ITEMS,
  EMPTY_ROOM_OUTBOX_QUEUES,
  selectOutboxItems,
  selectOutboxQueue,
  selectRoomOutboxQueues,
  useOutboxStore
} from './outboxStore'

const target = { kind: 'bot' as const, botId: 'bot-1', accountId: 'acc-1' }
const roomTarget = { kind: 'room-member' as const, roomId: 'room-1', memberBotId: 'bot-2' }

const sampleView: OutboxStateView = {
  queues: [
    {
      key: 'bot:bot-1:acc-1',
      target,
      items: [
        {
          id: 'out_1',
          target,
          text: 'Follow up',
          status: 'queued',
          createdAt: '2026-06-15T08:00:00.000Z',
          updatedAt: '2026-06-15T08:00:00.000Z'
        }
      ]
    },
    {
      key: 'room:room-1:bot-2',
      target: roomTarget,
      items: [
        {
          id: 'out_r1',
          target: roomTarget,
          text: '@Beta review',
          status: 'queued',
          createdAt: '2026-06-15T08:00:00.000Z',
          updatedAt: '2026-06-15T08:00:00.000Z'
        }
      ]
    }
  ]
}

describe('useOutboxStore', () => {
  let requests: OutboxRequest[]

  beforeEach(() => {
    requests = []
    useOutboxStore.setState({
      available: true,
      hydrated: false,
      queues: {},
      forceSendIds: new Set<string>(),
      error: null
    })
    vi.stubGlobal('window', {
      electron: {
        outbox: {
          request: vi.fn(async (req: OutboxRequest) => {
            requests.push(req)
            return sampleView
          }),
          onChanged: vi.fn(() => () => {})
        }
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('keeps selectors referentially stable across unrelated updates (React #185)', () => {
    expect(selectOutboxItems('missing')(useOutboxStore.getState())).toBe(EMPTY_OUTBOX_ITEMS)
    expect(selectRoomOutboxQueues('missing')(useOutboxStore.getState())).toBe(EMPTY_ROOM_OUTBOX_QUEUES)

    useOutboxStore.getState().applyState(sampleView)
    const roomQueues = selectRoomOutboxQueues('room-1')(useOutboxStore.getState())
    const botItems = selectOutboxItems('bot:bot-1:acc-1')(useOutboxStore.getState())

    useOutboxStore.setState({ error: 'unrelated error' })
    expect(selectRoomOutboxQueues('room-1')(useOutboxStore.getState())).toBe(roomQueues)
    expect(selectOutboxItems('bot:bot-1:acc-1')(useOutboxStore.getState())).toBe(botItems)

    const botQueueBefore = selectOutboxQueue('bot:bot-1:acc-1')(useOutboxStore.getState())
    useOutboxStore.getState().applyState({
      queues: [
        sampleView.queues[0]!,
        {
          ...sampleView.queues[1]!,
          paused: { reason: 'room-stopped', at: '2026-06-15T08:01:00.000Z' }
        }
      ]
    })
    expect(selectOutboxQueue('bot:bot-1:acc-1')(useOutboxStore.getState())).toBe(botQueueBefore)
    expect(selectRoomOutboxQueues('room-1')(useOutboxStore.getState())).not.toBe(roomQueues)
    expect(selectRoomOutboxQueues('room-1')(useOutboxStore.getState())).toBe(
      selectRoomOutboxQueues('room-1')(useOutboxStore.getState())
    )
  })

  it('sends validated IPC mutations and marks explicit sendNow items for immediate dispatch', async () => {
    await useOutboxStore.getState().enqueue({ id: 'out_2', target, text: '  hello  ' })
    expect(requests[0]).toEqual({ op: 'enqueue', draft: { id: 'out_2', target, text: 'hello' } })

    await useOutboxStore.getState().sendNow('out_1')
    expect(requests[1]).toEqual({ op: 'sendNow', id: 'out_1' })
    expect(useOutboxStore.getState().isForceSend('out_1')).toBe(true)

    useOutboxStore.getState().clearForceSend('out_1')
    expect(useOutboxStore.getState().isForceSend('out_1')).toBe(false)
  })

  it('supports an in-memory fallback when the desktop bridge is unavailable', async () => {
    vi.stubGlobal('window', {})
    useOutboxStore.setState({ available: false, hydrated: false, queues: {}, forceSendIds: new Set<string>(), error: null })

    await useOutboxStore.getState().enqueue({ id: 'web_1', target, text: 'Web queued' })
    await useOutboxStore.getState().enqueue({ id: 'web_2', target, text: 'Second' })
    expect(useOutboxStore.getState().queues['bot:bot-1:acc-1']?.items.map((i) => i.id)).toEqual(['web_1', 'web_2'])

    await useOutboxStore.getState().move('web_2', 'up')
    expect(useOutboxStore.getState().queues['bot:bot-1:acc-1']?.items.map((i) => i.id)).toEqual(['web_2', 'web_1'])

    await useOutboxStore.getState().pause('bot:bot-1:acc-1', 'manual')
    expect(useOutboxStore.getState().queues['bot:bot-1:acc-1']?.paused?.reason).toBe('manual')

    await useOutboxStore.getState().resume('bot:bot-1:acc-1')
    expect(useOutboxStore.getState().queues['bot:bot-1:acc-1']?.paused).toBeUndefined()

    await useOutboxStore.getState().remove('web_1')
    await useOutboxStore.getState().remove('web_2')
    expect(useOutboxStore.getState().queues['bot:bot-1:acc-1']).toBeUndefined()
  })
})
