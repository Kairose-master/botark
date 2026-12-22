import { describe, expect, it } from 'vitest'
import type { TFn } from '@/lib/i18n'
import { stripMarkdownForPreview } from './canvasModel'
import {
  buildApprovalNotificationPayload,
  buildReplyNotificationPayload,
  buildRoomErrorNotificationPayload,
  buildRoomFinalNotificationPayload,
  notificationPreview,
  shouldSuppressNotification
} from './notificationModel'

const tr: TFn = (text, vars) =>
  vars
    ? text.replace(/\{([^{}]+)\}/g, (part, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : part))
    : text

const context = {
  visibilityState: 'visible',
  hasFocusedWindow: true,
  selectedBotId: null as string | null,
  settingsOpen: false,
  canvasOpen: false,
  webSessionOpen: false,
  canvasLens: 'overview' as const
}

describe('notificationPreview', () => {
  it('strips Markdown, collapses whitespace, and truncates by code point', () => {
    expect(notificationPreview('# Heading\n\n**bold** [link](https://example.com)\n\n```js\nconst x = 1\n```')).toBe(
      'Heading bold link'
    )
    const truncated = notificationPreview('😀'.repeat(5), 4)
    expect(Array.from(truncated)).toHaveLength(4)
    expect(truncated.endsWith('…')).toBe(true)
  })

  it('preserves underscores in URLs/identifiers while stripping real emphasis', () => {
    expect(
      stripMarkdownForPreview('see https://x.test/a_b_c?access_token=x_y_z&refresh_token=q')
    ).toBe('see https://x.test/a_b_c?access_token=x_y_z&refresh_token=q')
    expect(stripMarkdownForPreview('**Bold** _italic_ snake_case_name access_token')).toBe(
      'Bold italic snake_case_name access_token'
    )
    expect(notificationPreview('Use access_token and refresh_token')).toBe('Use access_token and refresh_token')
  })

  it('redacts secrets, URL query/userinfo, and local paths before truncation', () => {
    expect(
      notificationPreview(
        'Use sk-proj-AbCdEf123456 at https://user:passw0rd@api.example.com/cb?access_token=supersecrettoken from /Users/alice/.aws/credentials',
        500
      )
    ).toBe('Use [REDACTED] at https://api.example.com/cb from [local path]')
    expect(notificationPreview('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2Nzg5MA')).toBe(
      'Bearer [REDACTED]'
    )
    expect(notificationPreview('C:\\Users\\alice\\secret.txt')).not.toContain('alice')
  })
})

describe('shouldSuppressNotification', () => {
  it('suppresses approvals only while focused on the visible Decision Inbox', () => {
    expect(shouldSuppressNotification(context, { kind: 'approval' })).toBe(false)
    expect(shouldSuppressNotification({ ...context, canvasOpen: true }, { kind: 'approval' })).toBe(true)
    expect(
      shouldSuppressNotification({ ...context, canvasOpen: true, settingsOpen: true }, { kind: 'approval' })
    ).toBe(false)
    expect(
      shouldSuppressNotification({ ...context, canvasOpen: true, canvasLens: 'artifacts' }, { kind: 'approval' })
    ).toBe(false)
    expect(shouldSuppressNotification({ ...context, canvasOpen: true, hasFocusedWindow: false }, { kind: 'approval' })).toBe(
      false
    )
    expect(shouldSuppressNotification({ ...context, canvasOpen: true, visibilityState: 'hidden' }, { kind: 'approval' })).toBe(
      false
    )
  })

  it('suppresses replies/rooms only when the focused window shows that exact target', () => {
    const selected = { ...context, selectedBotId: 'bot-1' }
    expect(shouldSuppressNotification(selected, { kind: 'reply', botId: 'bot-1' })).toBe(true)
    expect(shouldSuppressNotification(selected, { kind: 'reply', botId: 'bot-2' })).toBe(false)
    expect(shouldSuppressNotification({ ...selected, webSessionOpen: true }, { kind: 'reply', botId: 'bot-1' })).toBe(
      false
    )
    expect(shouldSuppressNotification({ ...selected, settingsOpen: true }, { kind: 'reply', botId: 'bot-1' })).toBe(false)
    expect(shouldSuppressNotification({ ...selected, canvasOpen: true }, { kind: 'reply', botId: 'bot-1' })).toBe(false)
    expect(shouldSuppressNotification({ ...selected, hasFocusedWindow: false }, { kind: 'reply', botId: 'bot-1' })).toBe(
      false
    )
    expect(shouldSuppressNotification({ ...context, selectedBotId: 'room-1' }, { kind: 'room-final', roomId: 'room-1' })).toBe(
      true
    )
    expect(shouldSuppressNotification({ ...context, selectedBotId: 'room-2' }, { kind: 'room-error', roomId: 'room-1' })).toBe(
      false
    )
  })
})

describe('notification payload builders', () => {
  it('builds reply payloads with key, category, target, and attachment fallback', () => {
    expect(
      buildReplyNotificationPayload({
        botId: 'bot-1',
        messageId: 'msg-1',
        botName: 'Muse',
        text: '  **Done** with [the task](https://example.com)  ',
        tr
      })
    ).toEqual({
      key: 'reply:bot-1:msg-1',
      category: 'replies',
      kind: 'reply',
      title: 'Muse',
      body: 'Done with the task',
      botId: 'bot-1'
    })
    expect(
      buildReplyNotificationPayload({
        botId: 'bot-1',
        messageId: 'msg-2',
        botName: 'Muse',
        text: '',
        hasMedia: true,
        tr
      })?.body
    ).toBe('Sent an attachment')
    expect(
      buildReplyNotificationPayload({ botId: 'bot-1', messageId: 'msg-3', botName: 'Muse', text: '', tr })
    ).toBeNull()
  })

  it('builds room final/error payloads with target ids', () => {
    expect(
      buildRoomFinalNotificationPayload({
        roomId: 'room-1',
        roomTitle: 'Launch room',
        messageId: 'post-1',
        text: 'Final answer ready for review',
        tr
      })
    ).toEqual({
      key: 'room-final:room-1:post-1',
      category: 'rooms',
      kind: 'room-final',
      title: 'Launch room',
      body: 'Final answer ready for review',
      roomId: 'room-1'
    })
    expect(
      buildRoomFinalNotificationPayload({
        roomId: 'room-1',
        roomTitle: 'Launch room',
        messageId: 'post-2',
        text: '',
        tr
      }).body
    ).toBe('Final answer ready')
    expect(
      buildRoomErrorNotificationPayload({
        roomId: 'room-1',
        roomTitle: 'Launch room',
        error: '@Muse 正忙或已断开连接',
        tr
      })
    ).toMatchObject({
      key: 'room-error:room-1:@Muse 正忙或已断开连接',
      category: 'rooms',
      kind: 'room-error',
      title: 'Launch room needs attention',
      body: '@Muse 正忙或已断开连接',
      roomId: 'room-1'
    })
  })

  it('builds approval payloads with source label, fallback copy, and click ids', () => {
    expect(
      buildApprovalNotificationPayload({
        key: 'approval:dispatch:1',
        decisionId: 'dispatch:1',
        title: '',
        detail: 'Claude Desktop wants to delegate a task',
        sourceLabel: 'MCP · Claude Desktop',
        roomId: 'room-1',
        tr
      })
    ).toEqual({
      key: 'approval:dispatch:1',
      category: 'approvals',
      kind: 'approval',
      title: 'Approval needed',
      body: 'MCP · Claude Desktop · Claude Desktop wants to delegate a task',
      decisionId: 'dispatch:1',
      roomId: 'room-1'
    })
    expect(
      buildApprovalNotificationPayload({
        key: 'approval:x',
        title: 'Allow?',
        tr
      }).body
    ).toBe('Review in Decision Inbox')
  })
})
