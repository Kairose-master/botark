import { describe, expect, it, vi } from 'vitest'
import type { DesktopNotificationClick, NotificationPreferences, NotificationState } from '@shared/notifications'
import {
  DesktopNotificationCenter,
  clampBadgeCount,
  type NotificationTransport
} from './notificationCenter'

function createTransport(overrides: Partial<NotificationTransport> = {}) {
  const shown: Array<{ options: { title: string; body: string }; click: () => void }> = []
  const clicks: DesktopNotificationClick[] = []
  const badges: number[] = []
  const state = { focusCalls: 0 }
  const transport: NotificationTransport = {
    supported: true,
    show(options, click) {
      shown.push({ options, click })
      return true
    },
    focusWindow() {
      state.focusCalls += 1
    },
    emitClick(payload) {
      clicks.push(payload)
    },
    setBadgeCount(count) {
      badges.push(count)
      return true
    },
    ...overrides
  }
  return { transport, shown, clicks, badges, state }
}

describe('DesktopNotificationCenter', () => {
  it('reports state and persists enable/category changes', () => {
    const { transport } = createTransport()
    const persist = vi.fn<(prefs: NotificationPreferences) => void>()
    const changed: NotificationState[] = []
    const center = new DesktopNotificationCenter({
      transport,
      persist,
      onStateChanged: (state) => changed.push(state)
    })

    expect(center.request({ op: 'getState' })).toEqual({
      state: {
        supported: true,
        enabled: true,
        categories: { approvals: true, replies: true, rooms: true }
      }
    })

    let view = center.request({ op: 'setCategory', category: 'approvals', enabled: false })
    expect(view.state.categories).toEqual({ approvals: false, replies: true, rooms: true })
    expect(persist).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, categories: { approvals: false, replies: true, rooms: true } })
    )

    view = center.request({ op: 'setEnabled', enabled: false })
    expect(view.state.enabled).toBe(false)
    expect(persist).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false, categories: { approvals: false, replies: true, rooms: true } })
    )
    expect(changed.map((item) => item.enabled)).toEqual([true, false])
    expect(center.request({ op: 'setCategory', category: 'nope' as never, enabled: true }).state).toEqual(view.state)
  })

  it('enforces enablement, category switches, dedupe keys, and sanitises text', () => {
    const { transport, shown } = createTransport()
    const center = new DesktopNotificationCenter({ transport })
    const payload = {
      key: 'reply:bot-1:msg-1',
      category: 'replies' as const,
      kind: 'reply' as const,
      title: '  Bot\nOne  ',
      body: `Hello\tworld ${'x'.repeat(600)}`,
      botId: 'bot-1'
    }

    expect(center.request({ op: 'send', payload }).sendResult).toEqual({ shown: true })
    expect(shown).toHaveLength(1)
    expect(shown[0]!.options.title).toBe('Bot One')
    expect(shown[0]!.options.body.endsWith('…')).toBe(true)
    expect(Array.from(shown[0]!.options.body).length).toBeLessThanOrEqual(500)

    expect(center.request({ op: 'send', payload }).sendResult).toEqual({ shown: false, reason: 'duplicate' })
    expect(
      center.request({
        op: 'send',
        payload: { ...payload, key: 'reply:bot-1:msg-2', category: 'approvals' }
      }).sendResult
    ).toEqual({ shown: true })

    center.request({ op: 'setCategory', category: 'replies', enabled: false })
    expect(
      center.request({
        op: 'send',
        payload: { ...payload, key: 'reply:bot-1:msg-3' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'category-disabled' })

    center.request({ op: 'setEnabled', enabled: false })
    expect(
      center.request({
        op: 'send',
        payload: { ...payload, key: 'reply:bot-1:msg-4', category: 'approvals' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'disabled' })

    expect(
      center.request({
        op: 'send',
        payload: { key: '', category: 'replies', title: 'x', body: 'y' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'empty' })
  })

  it('rate limits bursts and recovers after the window', () => {
    let now = 1_000
    const { transport, shown } = createTransport()
    const center = new DesktopNotificationCenter({ transport, now: () => now })
    for (let i = 0; i < 10; i += 1) {
      expect(
        center.request({
          op: 'send',
          payload: { key: `k-${i}`, category: 'replies', title: 'Bot', body: `Reply ${i}` }
        }).sendResult
      ).toEqual({ shown: true })
    }
    expect(
      center.request({
        op: 'send',
        payload: { key: 'k-10', category: 'replies', title: 'Bot', body: 'Too many' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'rate-limited' })
    expect(shown).toHaveLength(10)

    now += 5_000
    expect(
      center.request({
        op: 'send',
        payload: { key: 'k-10', category: 'replies', title: 'Bot', body: 'After window' }
      }).sendResult
    ).toEqual({ shown: true })
  })

  it('exempts approvals from the chatty-reply rate limit and does not let them consume its budget', () => {
    let now = 1_000
    const { transport, shown } = createTransport()
    const center = new DesktopNotificationCenter({ transport, now: () => now })
    for (let i = 0; i < 10; i += 1) {
      expect(
        center.request({
          op: 'send',
          payload: { key: `reply-${i}`, category: 'replies', title: 'Bot', body: `Reply ${i}` }
        }).sendResult
      ).toEqual({ shown: true })
    }
    // 60-second auto-deny approvals must still notify even during a reply burst.
    expect(
      center.request({
        op: 'send',
        payload: {
          key: 'approval:dispatch:1',
          category: 'approvals',
          kind: 'approval',
          title: 'Allow dispatch?',
          body: 'Needs approval'
        }
      }).sendResult
    ).toEqual({ shown: true })
    expect(
      center.request({
        op: 'send',
        payload: { key: 'reply-overflow', category: 'replies', title: 'Bot', body: 'Too many' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'rate-limited' })

    // Approvals themselves never consume the reply budget.
    now += 5_000
    for (let i = 0; i < 10; i += 1) {
      expect(
        center.request({
          op: 'send',
          payload: {
            key: `approval-burst-${i}`,
            category: 'approvals',
            kind: 'approval',
            title: `Approval ${i}`,
            body: 'Needs approval'
          }
        }).sendResult
      ).toEqual({ shown: true })
    }
    expect(
      center.request({
        op: 'send',
        payload: { key: 'reply-after-approvals', category: 'replies', title: 'Bot', body: 'Still works' }
      }).sendResult
    ).toEqual({ shown: true })
    expect(shown.length).toBe(22)
  })

  it('focuses the window and routes the click target', () => {
    const { transport, shown, clicks, state } = createTransport()
    const center = new DesktopNotificationCenter({ transport })
    center.request({
      op: 'send',
      payload: {
        key: 'approval:dispatch:1',
        category: 'approvals',
        kind: 'approval',
        title: 'Allow dispatch?',
        body: 'Sends a task',
        decisionId: 'dispatch:1',
        roomId: 'room-1'
      }
    })
    shown[0]!.click()
    expect(state.focusCalls).toBe(1)
    expect(clicks).toEqual([{ kind: 'approval', roomId: 'room-1', decisionId: 'dispatch:1' }])
  })

  it('handles unsupported systems, show failures, and test notifications', () => {
    const unsupported = new DesktopNotificationCenter({
      transport: createTransport({ supported: false }).transport
    })
    expect(
      unsupported.request({
        op: 'send',
        payload: { key: 'k', category: 'replies', title: 't', body: 'b' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'unsupported' })
    expect(unsupported.request({ op: 'test', title: 't', body: 'b' }).sendResult).toEqual({
      shown: false,
      reason: 'unsupported'
    })

    const failing = new DesktopNotificationCenter({
      transport: createTransport({ show: () => false }).transport
    })
    expect(
      failing.request({
        op: 'send',
        payload: { key: 'k', category: 'replies', title: 't', body: 'b' }
      }).sendResult
    ).toEqual({ shown: false, reason: 'error' })
    expect(failing.request({ op: 'test', title: 't', body: 'b' }).sendResult).toEqual({
      shown: false,
      reason: 'error'
    })

    const { transport, shown } = createTransport()
    const center = new DesktopNotificationCenter({ transport })
    center.request({ op: 'setCategory', category: 'approvals', enabled: false })
    expect(center.request({ op: 'test', title: 'Test title', body: 'Test body' }).sendResult).toEqual({ shown: true })
    expect(shown[0]!.options).toEqual({ title: 'Test title', body: 'Test body' })
    center.request({ op: 'setEnabled', enabled: false })
    expect(center.request({ op: 'test', title: 'Test title', body: 'Test body' }).sendResult).toEqual({
      shown: false,
      reason: 'disabled'
    })
  })

  it('clamps badge counts, forwards them to the transport, and keeps the badge cleared while disabled', () => {
    const { transport, badges } = createTransport()
    const center = new DesktopNotificationCenter({ transport })
    expect(clampBadgeCount(-4)).toBe(0)
    expect(clampBadgeCount(Number.NaN)).toBe(0)
    expect(clampBadgeCount(12.9)).toBe(12)
    expect(clampBadgeCount(1_000_000)).toBe(9_999)
    expect(center.request({ op: 'setBadgeCount', count: 7 }).badgeCount).toBe(7)
    expect(center.request({ op: 'setBadgeCount', count: -1 }).badgeCount).toBe(0)
    expect(badges).toEqual([7, 0])

    center.request({ op: 'setEnabled', enabled: false })
    expect(center.request({ op: 'setBadgeCount', count: 9 }).badgeCount).toBe(0)
    expect(badges[badges.length - 1]).toBe(0)
  })
})
