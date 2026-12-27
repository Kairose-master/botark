import { app, ipcMain, Menu, Tray, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
  TRAY_CHANNEL,
  TRAY_DECISION_INBOX_READY_CHANNEL,
  TRAY_STATE_CHANGED_CHANNEL,
  TRAY_STATUS_CHANNEL,
  parseTrayRequest,
  sanitizeTrayStatusReport,
  type TrayRequest,
  type TrayView
} from '@shared/tray'
import { getTrayIcon } from './trayIcon'
import type { LoginItemQueryOptions, LoginItemReadSettings, LoginItemWriteSettings } from './trayLogic'
import { DesktopTrayManager, type TrayDockLike, type TrayLike } from './trayManager'
import { defaultTrayPrefsPath, TrayPreferencesStore } from './trayPrefs'

export interface TraySenderCandidate {
  sender: unknown
  senderFrame: unknown
}

export interface TrayWindowLike {
  isDestroyed(): boolean
  webContents: {
    isDestroyed(): boolean
    mainFrame: unknown
  }
}

/** Primary-window main-frame check shared by invoke and one-way tray channels. */
export function isTrayDesktopSender(
  event: TraySenderCandidate | null | undefined,
  getWindow: () => TrayWindowLike | null
): boolean {
  if (!event) return false
  const win = getWindow()
  if (!win || win.isDestroyed()) return false
  const contents = win.webContents
  if (!contents || contents.isDestroyed()) return false
  if (event.sender !== contents) return false
  if (!event.senderFrame || event.senderFrame !== contents.mainFrame) return false
  return true
}

export function assertTrayDesktopSender(
  event: TraySenderCandidate | null | undefined,
  getWindow: () => TrayWindowLike | null
): void {
  if (!isTrayDesktopSender(event, getWindow)) {
    throw new Error('Desktop window required')
  }
}

export interface TrayIpcOptions {
  getWindow: () => BrowserWindow | null
  manager: DesktopTrayManager
  prefs: TrayPreferencesStore
  onDecisionInboxRendererReady?: () => void
  onPreferencesChanged?: (view: TrayView) => void
}

export function handleTrayRequest(
  request: TrayRequest,
  prefs: TrayPreferencesStore,
  manager: DesktopTrayManager
): TrayView {
  switch (request.op) {
    case 'getState':
      return { state: prefs.getState() }
    case 'setMinimizeToTrayOnClose': {
      const view = prefs.setMinimizeToTrayOnClose(request.enabled)
      if (!request.enabled) void manager.ensureDockVisible()
      return view
    }
    case 'setLaunchAtLogin':
      return prefs.setLaunchAtLogin(request.enabled)
    case 'setStartMinimizedToTray':
      return prefs.setStartMinimizedToTray(request.enabled)
    case 'setHideDockIconInTray': {
      const view = prefs.setHideDockIconInTray(request.enabled)
      // Restore the Dock icon right away if the window is currently tray-hidden, without
      // marking the still-hidden window as visible.
      if (!request.enabled) void manager.ensureDockVisible()
      return view
    }
  }
}

let registered = false
let statusListener: ((event: IpcMainEvent, raw: unknown) => void) | null = null
let inboxReadyListener: ((event: IpcMainEvent) => void) | null = null

export function registerTrayIpc(options: TrayIpcOptions): void {
  const { getWindow, manager, prefs, onDecisionInboxRendererReady, onPreferencesChanged } = options
  if (registered) return
  registered = true

  ipcMain.handle(TRAY_CHANNEL, (event: IpcMainInvokeEvent, raw: unknown): TrayView => {
    assertTrayDesktopSender(event, getWindow)
    const view = handleTrayRequest(parseTrayRequest(raw), prefs, manager)
    onPreferencesChanged?.(view)
    return view
  })

  statusListener = (event: IpcMainEvent, raw: unknown) => {
    if (!isTrayDesktopSender(event, getWindow)) return
    manager.updateStatus(sanitizeTrayStatusReport(raw))
  }
  ipcMain.on(TRAY_STATUS_CHANNEL, statusListener)

  inboxReadyListener = (event: IpcMainEvent) => {
    if (!isTrayDesktopSender(event, getWindow)) return
    onDecisionInboxRendererReady?.()
  }
  ipcMain.on(TRAY_DECISION_INBOX_READY_CHANNEL, inboxReadyListener)
}

export function broadcastTrayState(getWindow: () => BrowserWindow | null, prefs: TrayPreferencesStore): void {
  const win = getWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try {
    win.webContents.send(TRAY_STATE_CHANGED_CHANNEL, prefs.getState())
  } catch {
    /* renderer may be unloading */
  }
}

export interface CreateDesktopTrayOptions {
  argv: readonly string[]
  getWindow: () => BrowserWindow | null
  isWindowVisible: () => boolean
  isWindowFocused: () => boolean
  showWindow: () => void
  hideWindow: () => void
  emitOpenDecisionInbox: () => void
  requestQuit: () => void
}

function readElectronDock(): TrayDockLike | null {
  if (process.platform !== 'darwin') return null
  try {
    const dock = app.dock
    if (!dock || typeof dock.hide !== 'function' || typeof dock.show !== 'function') return null
    return dock
  } catch {
    return null
  }
}

function readElectronLoginSettings(query?: LoginItemQueryOptions): LoginItemReadSettings | null {
  try {
    if (typeof app.getLoginItemSettings !== 'function') return null
    return app.getLoginItemSettings(query) as LoginItemReadSettings
  } catch {
    return null
  }
}

function writeElectronLoginSettings(settings: LoginItemWriteSettings): void {
  if (typeof app.setLoginItemSettings !== 'function') {
    throw new Error('setLoginItemSettings is unavailable')
  }
  app.setLoginItemSettings(settings)
}

export function createDesktopTray(options: CreateDesktopTrayOptions): {
  manager: DesktopTrayManager
  prefs: TrayPreferencesStore
} {
  let manager: DesktopTrayManager | null = null
  const prefs = new TrayPreferencesStore({
    filePath: defaultTrayPrefsPath(),
    platform: process.platform,
    isPackaged: app.isPackaged === true,
    execPath: process.execPath,
    env: process.env,
    getLoginItemSettings: readElectronLoginSettings,
    setLoginItemSettings: writeElectronLoginSettings,
    onChange: () => {
      broadcastTrayState(options.getWindow, prefs)
      manager?.refreshMenu()
    }
  })
  manager = new DesktopTrayManager({
    platform: process.platform,
    argv: options.argv,
    prefs,
    resolveIcon: (platform) => getTrayIcon(platform),
    createTray: (icon) => new Tray(icon) as unknown as TrayLike,
    buildMenu: (template) => Menu.buildFromTemplate(template),
    getLoginItemSettings: readElectronLoginSettings,
    dock: readElectronDock(),
    isWindowVisible: options.isWindowVisible,
    isWindowFocused: options.isWindowFocused,
    showWindow: options.showWindow,
    hideWindow: options.hideWindow,
    emitOpenDecisionInbox: options.emitOpenDecisionInbox,
    requestQuit: options.requestQuit
  })
  return { manager, prefs }
}

export function resetTrayIpcForTests(): void {
  if (!registered) return
  registered = false
  try {
    ipcMain.removeHandler(TRAY_CHANNEL)
  } catch {
    /* not registered */
  }
  try {
    if (statusListener) ipcMain.removeListener(TRAY_STATUS_CHANNEL, statusListener)
    if (inboxReadyListener) ipcMain.removeListener(TRAY_DECISION_INBOX_READY_CHANNEL, inboxReadyListener)
  } catch {
    /* ignore */
  }
  statusListener = null
  inboxReadyListener = null
}
