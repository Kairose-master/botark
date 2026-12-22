import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness, MockNotification } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import {
  NOTIFICATIONS_CHANNEL,
  NOTIFICATIONS_CLICK_CHANNEL,
  NOTIFICATIONS_STATE_CHANGED_CHANNEL,
  type NotificationsRequest,
  type NotificationsView
} from '@shared/notifications'
import {
  clearNotificationBadge,
  registerNotificationsIpc,
  resetNotificationsForTests
} from '@main/notifications/notificationsIpc'

function notify(request: NotificationsRequest): Promise<NotificationsView> {
  return electronHarness.invokeIpc<NotificationsView>(NOTIFICATIONS_CHANNEL, request)
}

describe('E2E: unified desktop notifications bridge', () => {
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetNotificationsForTests()
    registerNotificationsIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(() => {
    resetNotificationsForTests()
  })

  it('defaults on, persists category toggles, and broadcasts state changes', async () => {
    const initial = await notify({ op: 'getState' })
    expect(initial.state).toEqual({
      supported: true,
      enabled: true,
      categories: { approvals: true, replies: true, rooms: true }
    })

    const toggled = await notify({ op: 'setCategory', category: 'approvals', enabled: false })
    expect(toggled.state.categories).toEqual({ approvals: false, replies: true, rooms: true })
    expect(win.webContents.sentMessages).toContainEqual({
      channel: NOTIFICATIONS_STATE_CHANGED_CHANNEL,
      args: [toggled.state]
    })

    resetNotificationsForTests()
    const reloaded = await notify({ op: 'getState' })
    expect(reloaded.state.categories.approvals).toBe(false)

    const invalid = await notify({ op: 'setCategory', category: 'bogus' as never, enabled: true })
    expect(invalid.state.categories).toEqual(reloaded.state.categories)

    const disabled = await notify({ op: 'setEnabled', enabled: false })
    expect(disabled.state.enabled).toBe(false)
    expect((await notify({ op: 'test', title: 'Title', body: 'Body' })).sendResult).toEqual({
      shown: false,
      reason: 'disabled'
    })
    expect(
      (
        await notify({
          op: 'send',
          payload: { key: 'k', category: 'replies', title: 'Bot', body: 'Hello' }
        })
      ).sendResult
    ).toEqual({ shown: false, reason: 'disabled' })
  })

  it('shows sanitized native notifications, dedupes keys, and routes clicks', async () => {
    await notify({ op: 'setCategory', category: 'approvals', enabled: false })
    expect(
      (
        await notify({
          op: 'send',
          payload: { key: 'approval:1', category: 'approvals', kind: 'approval', title: 'Approve?', body: 'Details' }
        })
      ).sendResult
    ).toEqual({ shown: false, reason: 'category-disabled' })

    await notify({ op: 'setCategory', category: 'approvals', enabled: true })
    const payload = {
      key: 'approval:1',
      category: 'approvals' as const,
      kind: 'approval' as const,
      title: 'Approve\nnow',
      body: `Please approve ${'x'.repeat(700)}`,
      decisionId: 'dispatch:1',
      roomId: 'room-1'
    }
    expect((await notify({ op: 'send', payload })).sendResult).toEqual({ shown: true })
    expect(MockNotification.instances).toHaveLength(1)
    const first = MockNotification.instances[0]!
    expect(first.shown).toBe(true)
    expect(first.options.title).toBe('Approve now')
    expect(first.options.body.endsWith('…')).toBe(true)
    expect((await notify({ op: 'send', payload })).sendResult).toEqual({ shown: false, reason: 'duplicate' })

    first.click()
    expect(win.webContents.sentMessages).toContainEqual({
      channel: NOTIFICATIONS_CLICK_CHANNEL,
      args: [{ kind: 'approval', decisionId: 'dispatch:1', roomId: 'room-1' }]
    })

    const test = await notify({ op: 'test', title: 'BotArk notifications are on', body: 'Testing' })
    expect(test.sendResult).toEqual({ shown: true })
    expect(MockNotification.instances).toHaveLength(2)
    expect(MockNotification.instances[1]!.options).toEqual({
      title: 'BotArk notifications are on',
      body: 'Testing'
    })

    expect((await notify({ op: 'test', title: ' ', body: '\n' })).sendResult).toEqual({
      shown: false,
      reason: 'empty'
    })
  })

  it('handles unsupported systems and updates the application badge count', async () => {
    expect((await notify({ op: 'setBadgeCount', count: 4 })).badgeCount).toBe(4)
    expect(electronHarness.badgeCount).toBe(4)
    expect((await notify({ op: 'setBadgeCount', count: -2 })).badgeCount).toBe(0)
    expect(electronHarness.badgeCount).toBe(0)

    await notify({ op: 'setEnabled', enabled: false })
    expect((await notify({ op: 'setBadgeCount', count: 9 })).badgeCount).toBe(0)
    expect(electronHarness.badgeCount).toBe(0)
    electronHarness.badgeCount = 5
    clearNotificationBadge()
    expect(electronHarness.badgeCount).toBe(0)

    MockNotification.isSupportedFn = () => false
    resetNotificationsForTests()
    const state = await notify({ op: 'getState' })
    expect(state.state.supported).toBe(false)
    expect(
      (
        await notify({
          op: 'send',
          payload: { key: 'k', category: 'replies', title: 'Bot', body: 'Hello' }
        })
      ).sendResult
    ).toEqual({ shown: false, reason: 'unsupported' })
  })

  it('rejects IPC calls from forged subframes/senders', async () => {
    const handler = electronHarness.ipcHandlers.get(NOTIFICATIONS_CHANNEL)!
    const payload = { key: 'forged', category: 'approvals', kind: 'approval', title: 'Forged', body: 'Toast' }
    expect(() => handler({ sender: {}, senderFrame: {} } as never, { op: 'send', payload })).toThrow(
      'Desktop window required'
    )
    expect(() =>
      handler(
        { sender: win.webContents, senderFrame: {} } as never,
        { op: 'setBadgeCount', count: 9 }
      )
    ).toThrow('Desktop window required')
    expect(() =>
      handler(
        { sender: {}, senderFrame: win.webContents.mainFrame } as never,
        { op: 'setEnabled', enabled: false }
      )
    ).toThrow('Desktop window required')
    expect(electronHarness.badgeCount).toBe(0)
    expect(MockNotification.instances).toHaveLength(0)
  })

  it('redacts secrets, URL query/userinfo, and local paths before creating the OS notification', async () => {
    const result = await notify({
      op: 'send',
      payload: {
        key: 'approval:privacy',
        category: 'approvals',
        kind: 'approval',
        title: 'Approve \u202Enow',
        body: 'Use sk-proj-AbCdEf123456 at https://user:passw0rd@api.example.com/cb?accesstoken=supersecrettoken from /Users/alice/.aws/credentials',
        decisionId: 'dispatch:privacy'
      }
    })
    expect(result.sendResult).toEqual({ shown: true })
    expect(MockNotification.instances[0]!.options).toEqual({
      title: 'Approve now',
      body: 'Use [REDACTED] at https://api.example.com/cb from [local path]'
    })
  })
})
