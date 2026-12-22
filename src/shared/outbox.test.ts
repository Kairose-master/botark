import { describe, expect, it } from 'vitest'
import {
  OUTBOX_MAX_ATTACHMENTS,
  OUTBOX_MAX_ITEMS,
  OUTBOX_TEXT_MAX,
  classifyOutboxSendError,
  normalizeOutboxDocument,
  outboxMessageId,
  outboxQueueKey,
  parseOutboxRequest,
  sanitizeOutboxStateView,
  validateOutboxEnqueueDraft,
  type OutboxDocument
} from './outbox'

const botTarget = { kind: 'bot' as const, botId: 'bot-1', accountId: 'acc-1', sessionId: 'sess-1' }
const roomTarget = { kind: 'room-member' as const, roomId: 'room-1', memberBotId: 'bot-2', accountId: 'acc-2' }

describe('shared outbox model', () => {
  it('classifies busy/offline rejections separately from auth and adapter failures', () => {
    expect(classifyOutboxSendError(new Error('@Muse 正忙或已断开连接'))).toBe('busy-offline')
    expect(classifyOutboxSendError(Object.assign(new Error('Dot is disconnected'), { code: 'not-connected' }))).toBe(
      'busy-offline'
    )
    expect(classifyOutboxSendError(new Error('Target bot is busy'))).toBe('busy-offline')
    expect(classifyOutboxSendError(new Error('HTTP 401 Unauthorized'))).toBe('auth')
    expect(classifyOutboxSendError(new Error('Refresh token is expired'))).toBe('auth')
    expect(classifyOutboxSendError(Object.assign(new Error('Upstream 502 Bad Gateway'), { code: 'network' }))).toBe(
      'adapter-error'
    )
  })

  it('computes deterministic queue keys and adapter-safe message ids', () => {
    expect(outboxQueueKey(botTarget)).toBe('bot:bot-1:acc-1')
    expect(outboxQueueKey(roomTarget)).toBe('room:room-1:bot-2')
    expect(outboxMessageId('out_abc:123/x')).toBe('outbox_out_abc_123_x')
  })

  it('validates enqueue drafts for 1:1 and room-member targets with attachments', () => {
    const okBot = validateOutboxEnqueueDraft({
      id: 'out_1',
      target: botTarget,
      text: '  Follow up  ',
      attachments: [{ id: 'a1', name: 'note.txt', size: 4, mimeType: 'text/plain', dataBase64: 'dGVzdA==' }]
    })
    expect(okBot).toEqual({
      ok: true,
      value: {
        id: 'out_1',
        target: botTarget,
        text: 'Follow up',
        attachments: [{ id: 'a1', name: 'note.txt', size: 4, mimeType: 'text/plain', dataBase64: 'dGVzdA==' }]
      }
    })

    const okRoom = validateOutboxEnqueueDraft({
      id: 'out_2',
      target: roomTarget,
      text: '@Beta please review',
      roomTriggerId: 'post_1',
      roomHandoffId: 'post_1',
      roomRoundBudget: 4
    })
    expect(okRoom.ok).toBe(true)

    expect(validateOutboxEnqueueDraft({ id: 'bad id!', target: botTarget, text: 'hi' }).ok).toBe(false)
    expect(validateOutboxEnqueueDraft({ id: 'out_3', target: botTarget, text: '' }).ok).toBe(false)
    expect(validateOutboxEnqueueDraft({ id: 'out_3', target: { kind: 'bot', botId: '', accountId: 'a' }, text: 'hi' }).ok).toBe(false)
    expect(
      validateOutboxEnqueueDraft({
        id: 'out_3',
        target: roomTarget,
        text: 'hi',
        attachments: Array.from({ length: OUTBOX_MAX_ATTACHMENTS + 1 }, (_, i) => ({
          id: `a${i}`,
          name: `f${i}.txt`,
          size: 1,
          mimeType: 'text/plain'
        }))
      }).ok
    ).toBe(false)
  })

  it('parses IPC requests strictly and rejects unknown operations', () => {
    expect(parseOutboxRequest({ op: 'list' })).toEqual({ op: 'list' })
    expect(parseOutboxRequest({ op: 'pause', key: 'bot:bot-1:acc-1', reason: 'stopped' })).toEqual({
      op: 'pause',
      key: 'bot:bot-1:acc-1',
      reason: 'stopped'
    })
    expect(parseOutboxRequest({ op: 'sendNow', id: 'out_1' })).toEqual({ op: 'sendNow', id: 'out_1' })
    expect(() => parseOutboxRequest({ op: 'dropAll' })).toThrow(TypeError)
    expect(() => parseOutboxRequest(null)).toThrow(TypeError)
    expect(() => parseOutboxRequest({ op: 'move', id: 'out_1', direction: 'sideways' })).toThrow(TypeError)
  })

  it('normalizes persisted documents and recovers unacknowledged sending items to paused', () => {
    const raw: OutboxDocument = {
      version: 1,
      queues: [
        {
          key: 'bot:bot-1:acc-1',
          target: botTarget,
          items: [
            {
              id: 'out_inflight',
              target: botTarget,
              text: 'Was sending during crash',
              status: 'sending',
              createdAt: '2026-06-15T08:00:00.000Z',
              updatedAt: '2026-06-15T08:00:01.000Z'
            },
            {
              id: 'out_next',
              target: botTarget,
              text: 'Next item',
              status: 'queued',
              createdAt: '2026-06-15T08:00:02.000Z',
              updatedAt: '2026-06-15T08:00:02.000Z'
            }
          ]
        },
        {
          key: 'bot:bot-2:acc-2',
          target: { kind: 'bot', botId: 'bot-2', accountId: 'acc-2' },
          items: [
            {
              id: 'out_acked',
              target: { kind: 'bot', botId: 'bot-2', accountId: 'acc-2' },
              text: 'Already accepted by adapter',
              status: 'sending',
              acknowledged: true,
              createdAt: '2026-06-15T08:00:00.000Z',
              updatedAt: '2026-06-15T08:00:01.000Z'
            }
          ]
        }
      ]
    }
    const doc = normalizeOutboxDocument(raw)
    expect(doc.queues).toHaveLength(1)
    const queue = doc.queues[0]!
    expect(queue.paused?.reason).toBe('interrupted')
    expect(queue.items[0]?.status).toBe('paused')
    expect(queue.items[1]?.status).toBe('queued')
  })

  it('drops malformed entries, dedupes ids, and caps total items on load', () => {
    const queues = ['bot-1', 'bot-2', 'bot-3'].map((botId, group) => {
      const target = { kind: 'bot' as const, botId, accountId: 'acc-1' }
      return {
        key: outboxQueueKey(target),
        target,
        items: Array.from({ length: 45 }, (_, i) => ({
          id: `out_${group}_${i}`,
          target,
          text: `msg ${i}`,
          status: 'queued' as const,
          createdAt: '2026-06-15T08:00:00.000Z',
          updatedAt: '2026-06-15T08:00:00.000Z'
        }))
      }
    })
    const doc = normalizeOutboxDocument({
      version: 1,
      queues: [
        { key: 'bad', target: { kind: 'bot', botId: '', accountId: 'a' }, items: [{ id: 'x' }] },
        ...queues
      ]
    })
    const loadedCount = doc.queues.reduce((sum, queue) => sum + queue.items.length, 0)
    expect(loadedCount).toBe(OUTBOX_MAX_ITEMS)
    const view = sanitizeOutboxStateView({ queues })
    expect(view?.queues.reduce((sum, queue) => sum + queue.items.length, 0)).toBe(OUTBOX_MAX_ITEMS)
    expect(OUTBOX_TEXT_MAX).toBeGreaterThan(0)
  })
})
