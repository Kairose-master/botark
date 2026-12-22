import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DoubaoChatRequest, DoubaoEvent } from '@shared/doubao'
import type { AdapterEvent } from '../types'
import { DoubaoAdapter } from './adapter'

const listeners = new Set<(event: DoubaoEvent) => void>()
const api = {
  listAccounts: vi.fn(async () => ['a']), config: vi.fn(async () => ({ model: 'doubao-seed-2-2-turbo-261215' })),
  verifyAndListModels: vi.fn(async () => []), getHistory: vi.fn(async () => []),
  onEvent: (fn: (event: DoubaoEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn) },
  streamChat: vi.fn(), cancelChat: vi.fn(async () => {})
}
const send = { accountId: 'a', conversationId: 'room-turn-1', text: 'hello' }
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('window', { electron: { doubao: api } }) })
afterEach(() => { vi.unstubAllGlobals(); listeners.clear() })

it('connects and delivers progressive and final replies', async () => {
  const adapter = new DoubaoAdapter()
  expect(await adapter.connect('a')).toBe('online')
  expect(await adapter.listAccounts()).toMatchObject([{ platformId: 'doubao', id: 'a' }])
  const events: AdapterEvent[] = []
  adapter.subscribe((event) => events.push(event))
  api.streamChat.mockImplementationOnce(async (req: DoubaoChatRequest) => {
    const ids = { accountId: 'a', requestId: req.requestId, sessionId: 's' }
    for (const fn of listeners) {
      fn({ ...ids, type: 'accepted' })
      fn({ ...ids, type: 'progress', text: 'hello' })
    }
    return { sessionId: 's', message: { id: req.requestId, text: 'hello!', createdAt: 10 } }
  })
  const receipt = await adapter.sendMessage(send)
  expect(receipt.sessionId).toBe('s')
  expect(events).toContainEqual(expect.objectContaining({ type: 'message', message: expect.objectContaining({ text: 'hello!' }) }))
})
