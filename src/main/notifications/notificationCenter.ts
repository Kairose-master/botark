import {
  createBoundedKeySet,
  isNotificationCategory,
  normalizeNotificationPreferences,
  sanitizeNotificationPayload,
  sanitizeNotificationText,
  type DesktopNotificationClick,
  type DesktopNotificationPayload,
  type NotificationPreferences,
  type NotificationSendResult,
  type NotificationState,
  type NotificationsRequest,
  type NotificationsView,
  NOTIFICATION_BADGE_MAX,
  NOTIFICATION_BODY_MAX,
  NOTIFICATION_RATE_LIMIT_MAX,
  NOTIFICATION_RATE_LIMIT_WINDOW_MS,
  NOTIFICATION_TITLE_MAX
} from '@shared/notifications'

export interface NotificationShowOptions {
  title: string
  body: string
}

/** Small transport seam over Electron so the decision logic stays unit-testable. */
export interface NotificationTransport {
  readonly supported: boolean
  show(options: NotificationShowOptions, onClick: () => void): boolean
  focusWindow(): void
  emitClick(payload: DesktopNotificationClick): void
  setBadgeCount?(count: number): boolean
}

export interface NotificationCenterOptions {
  transport: NotificationTransport
  prefs?: NotificationPreferences
  persist?: (prefs: NotificationPreferences) => void
  now?: () => number
  onStateChanged?: (state: NotificationState) => void
  dedupeLimit?: number
}

export function clampBadgeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.max(0, Math.min(NOTIFICATION_BADGE_MAX, Math.trunc(raw)))
}

export class DesktopNotificationCenter {
  private prefs: NotificationPreferences
  private readonly transport: NotificationTransport
  private readonly persist?: (prefs: NotificationPreferences) => void
  private readonly now: () => number
  private readonly onStateChanged?: (state: NotificationState) => void
  private readonly seenKeys
  private readonly recentSends: number[] = []

  constructor(options: NotificationCenterOptions) {
    this.transport = options.transport
    this.prefs = normalizeNotificationPreferences(options.prefs)
    this.persist = options.persist
    this.now = options.now ?? Date.now
    this.onStateChanged = options.onStateChanged
    this.seenKeys = createBoundedKeySet(options.dedupeLimit ?? 512)
  }

  state(): NotificationState {
    return {
      supported: this.transport.supported,
      enabled: this.prefs.enabled,
      categories: { ...this.prefs.categories }
    }
  }

  request(request: NotificationsRequest): NotificationsView {
    switch (request.op) {
      case 'getState':
        return { state: this.state() }
      case 'setEnabled':
        return { state: this.setEnabled(request.enabled === true) }
      case 'setCategory':
        return {
          state: isNotificationCategory(request.category)
            ? this.setCategory(request.category, request.enabled === true)
            : this.state()
        }
      case 'send':
        return { state: this.state(), sendResult: this.send(request.payload) }
      case 'test':
        return { state: this.state(), sendResult: this.sendTest(request.title, request.body) }
      case 'setBadgeCount': {
        const count = clampBadgeCount(request.count)
        return { state: this.state(), badgeCount: this.applyBadgeCount(count) }
      }
      default:
        return { state: this.state() }
    }
  }

  setEnabled(enabled: boolean): NotificationState {
    if (this.prefs.enabled !== enabled) {
      this.prefs = { ...this.prefs, enabled }
      this.persistPrefs()
      this.emitState()
      if (!enabled) this.applyBadgeCount(0)
    }
    return this.state()
  }

  setCategory(category: keyof NotificationPreferences['categories'], enabled: boolean): NotificationState {
    if (this.prefs.categories[category] === enabled) return this.state()
    this.prefs = {
      ...this.prefs,
      categories: { ...this.prefs.categories, [category]: enabled }
    }
    this.persistPrefs()
    this.emitState()
    return this.state()
  }

  send(raw: unknown): NotificationSendResult {
    const payload = sanitizeNotificationPayload(raw)
    if (!payload) return { shown: false, reason: 'empty' }
    if (!this.transport.supported) return { shown: false, reason: 'unsupported' }
    if (!this.prefs.enabled) return { shown: false, reason: 'disabled' }
    if (!this.prefs.categories[payload.category]) {
      return { shown: false, reason: 'category-disabled' }
    }
    if (this.seenKeys.has(payload.key)) return { shown: false, reason: 'duplicate' }
    const priority = payload.category === 'approvals'
    if (!priority && this.rateLimited()) return { shown: false, reason: 'rate-limited' }
    if (!this.show(payload)) return { shown: false, reason: 'error' }
    this.seenKeys.add(payload.key)
    if (!priority) this.recentSends.push(this.now())
    return { shown: true }
  }

  sendTest(rawTitle: unknown, rawBody: unknown): NotificationSendResult {
    const title = sanitizeNotificationText(rawTitle, NOTIFICATION_TITLE_MAX)
    const body = sanitizeNotificationText(rawBody, NOTIFICATION_BODY_MAX)
    if (!title && !body) return { shown: false, reason: 'empty' }
    if (!this.transport.supported) return { shown: false, reason: 'unsupported' }
    if (!this.prefs.enabled) return { shown: false, reason: 'disabled' }
    if (this.rateLimited()) return { shown: false, reason: 'rate-limited' }
    if (!this.show({ key: `test:${this.now()}`, category: 'approvals', title, body, kind: 'test' })) {
      return { shown: false, reason: 'error' }
    }
    this.recentSends.push(this.now())
    return { shown: true }
  }

  setBadgeCount(raw: unknown): number {
    return this.applyBadgeCount(clampBadgeCount(raw))
  }

  private show(payload: DesktopNotificationPayload): boolean {
    try {
      const ok = this.transport.show({ title: payload.title, body: payload.body }, () => {
        this.transport.focusWindow()
        this.transport.emitClick({
          ...(payload.kind ? { kind: payload.kind } : {}),
          ...(payload.botId ? { botId: payload.botId } : {}),
          ...(payload.roomId ? { roomId: payload.roomId } : {}),
          ...(payload.decisionId ? { decisionId: payload.decisionId } : {})
        })
      })
      return ok === true
    } catch (error) {
      console.warn('[notifications] show failed', error instanceof Error ? error.message : error)
      return false
    }
  }

  private rateLimited(): boolean {
    const now = this.now()
    while (
      this.recentSends.length > 0 &&
      now - this.recentSends[0]! >= NOTIFICATION_RATE_LIMIT_WINDOW_MS
    ) {
      this.recentSends.shift()
    }
    return this.recentSends.length >= NOTIFICATION_RATE_LIMIT_MAX
  }

  private applyBadgeCount(count: number): number {
    // Disabled notifications must not leave a stale/updated badge behind.
    const clamped = this.prefs.enabled ? clampBadgeCount(count) : 0
    try {
      this.transport.setBadgeCount?.(clamped)
    } catch (error) {
      console.warn('[notifications] badge update failed', error instanceof Error ? error.message : error)
    }
    return clamped
  }

  private persistPrefs(): void {
    try {
      this.persist?.(this.prefs)
    } catch (error) {
      console.warn('[notifications] persist failed', error instanceof Error ? error.message : error)
    }
  }

  private emitState(): void {
    try {
      this.onStateChanged?.(this.state())
    } catch {
      /* state broadcast is best effort */
    }
  }
}
