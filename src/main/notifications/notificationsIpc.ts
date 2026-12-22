import { app, ipcMain, Notification, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  NOTIFICATIONS_CHANNEL,
  NOTIFICATIONS_CLICK_CHANNEL,
  NOTIFICATIONS_STATE_CHANGED_CHANNEL,
  defaultNotificationPreferences,
  isNotificationCategory,
  type DesktopNotificationClick,
  type DesktopNotificationPayload,
  type NotificationPreferences,
  type NotificationState,
  type NotificationsRequest
} from '@shared/notifications'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import {
  DesktopNotificationCenter,
  type NotificationShowOptions,
  type NotificationTransport
} from './notificationCenter'

const NOTIFICATIONS_FILE = 'notifications.json'

function prefsPath(): string {
  return join(app.getPath('userData'), NOTIFICATIONS_FILE)
}

function loadPrefs(path: string): NotificationPreferences {
  try {
    return readJsonFile(
      path,
      defaultNotificationPreferences(),
      (raw) => raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    )
  } catch (error) {
    console.warn('[notifications] could not read preferences', error instanceof Error ? error.message : error)
    return defaultNotificationPreferences()
  }
}

function savePrefs(path: string, prefs: NotificationPreferences): void {
  writeJsonAtomic(path, prefs)
}

function createTransport(getWindow: () => BrowserWindow | null): NotificationTransport {
  const supported = (): boolean => {
    try {
      return typeof Notification.isSupported === 'function' && Notification.isSupported()
    } catch {
      return false
    }
  }
  return {
    get supported() {
      return supported()
    },
    show(options: NotificationShowOptions, onClick: () => void): boolean {
      if (!supported()) return false
      try {
        const notification = new Notification({ title: options.title, body: options.body })
        notification.on('click', onClick)
        notification.show()
        return true
      } catch (error) {
        console.warn('[notifications] could not show notification', error instanceof Error ? error.message : error)
        return false
      }
    },
    focusWindow(): void {
      const win = getWindow()
      if (!win || win.isDestroyed()) return
      if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore()
      if (typeof win.isVisible === 'function' && !win.isVisible()) win.show()
      win.focus()
    },
    emitClick(payload: DesktopNotificationClick): void {
      const win = getWindow()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
      win.webContents.send(NOTIFICATIONS_CLICK_CHANNEL, payload)
    },
    setBadgeCount(count: number): boolean {
      try {
        if (typeof app.setBadgeCount !== 'function') return false
        return app.setBadgeCount(count) === true
      } catch {
        return false
      }
    }
  }
}

function parseRequest(raw: unknown): NotificationsRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { op: 'getState' }
  const record = raw as Record<string, unknown>
  switch (record['op']) {
    case 'setEnabled':
      return { op: 'setEnabled', enabled: record['enabled'] === true }
    case 'setCategory': {
      const category = record['category']
      if (!isNotificationCategory(category)) return { op: 'getState' }
      return { op: 'setCategory', category, enabled: record['enabled'] === true }
    }
    case 'send':
      return {
        op: 'send',
        payload: record['payload'] as DesktopNotificationPayload
      }
    case 'test':
      return {
        op: 'test',
        title: typeof record['title'] === 'string' ? record['title'] : '',
        body: typeof record['body'] === 'string' ? record['body'] : ''
      }
    case 'setBadgeCount':
      return {
        op: 'setBadgeCount',
        count: typeof record['count'] === 'number' ? record['count'] : 0
      }
    default:
      return { op: 'getState' }
  }
}

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let center: DesktopNotificationCenter | null = null

function getCenter(): DesktopNotificationCenter {
  if (center) return center
  const path = prefsPath()
  center = new DesktopNotificationCenter({
    transport: createTransport(() => windowProvider?.() ?? null),
    prefs: loadPrefs(path),
    persist: (prefs) => savePrefs(path, prefs),
    onStateChanged: (state: NotificationState) => {
      const win = windowProvider?.()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
      win.webContents.send(NOTIFICATIONS_STATE_CHANGED_CHANNEL, state)
    }
  })
  return center
}

function assertDesktopSender(event: IpcMainInvokeEvent): void {
  const win = windowProvider?.()
  const contents = win?.webContents
  if (
    !win ||
    win.isDestroyed() ||
    !contents ||
    contents.isDestroyed() ||
    event.sender !== contents ||
    !event.senderFrame ||
    event.senderFrame !== contents.mainFrame
  ) {
    throw new Error('Desktop window required')
  }
}

export function registerNotificationsIpc(getWindow: () => BrowserWindow | null): void {
  windowProvider = getWindow
  if (registered) return
  registered = true
  ipcMain.handle(NOTIFICATIONS_CHANNEL, (event, raw: unknown) => {
    assertDesktopSender(event)
    return getCenter().request(parseRequest(raw))
  })
}

/** Clear the OS badge on app quit even if the renderer never unmounts. */
export function clearNotificationBadge(): void {
  try {
    if (typeof app.setBadgeCount === 'function') app.setBadgeCount(0)
  } catch {
    /* unsupported platform / quitting */
  }
}

/** Local approval toast. No-ops until notification IPC is registered. */
export function tryNotify(payload: DesktopNotificationPayload): void {
  if (!registered) return
  try {
    getCenter().request({ op: 'send', payload })
  } catch {
    /* A toast must not block the Decision Inbox. */
  }
}

/** Drop the cached controller/preferences so tests can start from a fresh userData dir. */
export function resetNotificationsForTests(): void {
  center = null
}
