import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  UPDATE_WINDOW_CHANNELS,
  type UpdatePromptInfo,
  type UpdateWindowEvent
} from '@shared/updatePrompt'
import { getAppWindowIcon } from './appIcon'
import { getNativeDisplayLocale, nativeDisplayCopy, onNativeDisplayLocaleChange } from './nativeDisplayCopy'

export type UpdatePromptDraft = Omit<UpdatePromptInfo, 'appName' | 'locale'>

export interface UpdateWindowCallbacks {
  onUpdateNow: () => Promise<void> | void
  onRemindLater: (version: string) => void
  onSkipVersion: (version: string) => void
}

const WINDOW_WIDTH = 520
const WINDOW_HEIGHT = 600

let popup: BrowserWindow | null = null
let currentInfo: UpdatePromptInfo | null = null
let actionHandled = false
let quitting = false
let quitHookRegistered = false
let ipcRegistered = false
let getMainWindow: () => BrowserWindow | null = () => null
let callbacks: UpdateWindowCallbacks | null = null
let unsubscribeLocale: (() => void) | null = null

/** Quitting closes every window; that must not be mistaken for the user clicking X ("Remind me later"). */
function markQuitting(): void {
  quitting = true
  actionHandled = true
}

function registerQuitHookOnce(): void {
  if (quitHookRegistered || typeof app.on !== 'function') return
  quitHookRegistered = true
  app.on('before-quit', markQuitting)
}

function isVisibleParent(win: BrowserWindow | null): win is BrowserWindow {
  if (!win || win.isDestroyed()) return false
  return typeof win.isVisible !== 'function' || win.isVisible()
}

function windowTitle(): string {
  return nativeDisplayCopy('BotArk 更新', 'BotArk Update')
}

function livePopup(): BrowserWindow | null {
  if (!popup || popup.isDestroyed() || popup.webContents.isDestroyed()) return null
  return popup
}

/** Accept only the update popup's own main frame; reject subframes, other windows, and missing frames. */
export function isUpdateWindowSender(event: { sender?: unknown; senderFrame?: unknown } | null | undefined): boolean {
  const win = livePopup()
  if (!win || !event) return false
  const contents = win.webContents
  return event.sender === contents && Boolean(event.senderFrame) && event.senderFrame === contents.mainFrame
}

function assertUpdateWindowSender(event: IpcMainInvokeEvent): BrowserWindow {
  const win = livePopup()
  if (!win || !isUpdateWindowSender(event)) throw new Error('Update window required')
  return win
}

function pushInfo(win: BrowserWindow, info: UpdatePromptInfo): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return
  const event: UpdateWindowEvent = { type: 'info', info }
  win.webContents.send(UPDATE_WINDOW_CHANNELS.event, event)
}

/** Close without treating it as an X-button dismissal ("Remind me later"). */
export function closeUpdateWindow(): void {
  const win = livePopup()
  actionHandled = true
  if (win) win.close()
  popup = null
}

export function isUpdateWindowOpen(): boolean {
  return livePopup() !== null
}

export function getUpdateWindow(): BrowserWindow | null {
  return livePopup()
}

/** Merge new state into the open popup (download progress, downloaded, errors, install mode). */
export function updateUpdateWindowInfo(patch: Partial<UpdatePromptDraft>): void {
  if (!currentInfo) return
  const next: UpdatePromptInfo = { ...currentInfo, ...patch }
  if (patch.percent === undefined && 'percent' in patch) delete next.percent
  if (patch.errorMessage === undefined && 'errorMessage' in patch) delete next.errorMessage
  currentInfo = next
  const win = livePopup()
  if (win) pushInfo(win, next)
}

function registerIpcOnce(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle(UPDATE_WINDOW_CHANNELS.getInfo, (event): UpdatePromptInfo => {
    assertUpdateWindowSender(event)
    if (!currentInfo) throw new Error('No update information available')
    return currentInfo
  })

  ipcMain.handle(UPDATE_WINDOW_CHANNELS.updateNow, async (event) => {
    assertUpdateWindowSender(event)
    actionHandled = true
    await callbacks?.onUpdateNow()
    return { ok: true as const }
  })

  ipcMain.handle(UPDATE_WINDOW_CHANNELS.remindLater, (event) => {
    assertUpdateWindowSender(event)
    actionHandled = true
    if (currentInfo) callbacks?.onRemindLater(currentInfo.version)
    closeUpdateWindow()
    return { ok: true as const }
  })

  ipcMain.handle(UPDATE_WINDOW_CHANNELS.skipVersion, (event) => {
    assertUpdateWindowSender(event)
    actionHandled = true
    if (currentInfo) callbacks?.onSkipVersion(currentInfo.version)
    closeUpdateWindow()
    return { ok: true as const }
  })
}

export function configureUpdateWindow(options: {
  getMainWindow: () => BrowserWindow | null
  callbacks: UpdateWindowCallbacks
}): void {
  getMainWindow = options.getMainWindow
  callbacks = options.callbacks
  registerIpcOnce()
  registerQuitHookOnce()
  if (!unsubscribeLocale) {
    unsubscribeLocale = onNativeDisplayLocaleChange((locale) => {
      if (!currentInfo) return
      currentInfo = { ...currentInfo, locale }
      const win = livePopup()
      if (!win) return
      if (typeof win.setTitle === 'function') win.setTitle(windowTitle())
      pushInfo(win, currentInfo)
    })
  }
}

/**
 * Show (or focus) the dedicated update popup. Parented to the main window when it exists,
 * non-modal so it still appears while the main window is hidden (e.g. future close-to-tray).
 */
export function showUpdateWindow(draft: UpdatePromptDraft): BrowserWindow {
  const info: UpdatePromptInfo = {
    ...draft,
    appName: app.getName(),
    locale: getNativeDisplayLocale()
  }
  currentInfo = info

  const existing = livePopup()
  if (existing) {
    pushInfo(existing, info)
    if (typeof existing.isVisible === 'function' && !existing.isVisible()) existing.show()
    existing.focus()
    return existing
  }

  // Parent only to a visible main window: some platforms hide/close children along with a hidden
  // (e.g. close-to-tray) parent, which would swallow the popup.
  const candidateParent = getMainWindow()
  const parent = isVisibleParent(candidateParent) ? candidateParent : undefined
  const windowIcon = getAppWindowIcon()
  actionHandled = false
  quitting = false

  const win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    show: false,
    modal: false,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    backgroundColor: '#f7f7f8',
    title: windowTitle(),
    ...(parent ? { parent } : {}),
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/updateWindow.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false
    }
  })
  popup = win

  // The popup renders local bundled assets only: no child windows, navigations, or webviews.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())

  let revealed = false
  const reveal = (): void => {
    if (revealed || win.isDestroyed()) return
    revealed = true
    if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(true)
    win.show()
    win.focus()
    // Surface above other windows on show, then let it stack normally.
    if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(false)
  }
  win.once('ready-to-show', reveal)
  win.webContents.once('did-finish-load', reveal)

  // Closing via the window's X button is equivalent to "Remind me later" (but not on app quit).
  win.on('close', () => {
    if (actionHandled || quitting) return
    actionHandled = true
    if (currentInfo) callbacks?.onRemindLater(currentInfo.version)
  })
  win.on('closed', () => {
    if (popup === win) popup = null
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) {
    void win.loadURL(`${devUrl.replace(/\/+$/, '')}/update-window.html`)
  } else {
    void win.loadFile(join(__dirname, '../renderer/update-window.html'))
  }

  return win
}

export function resetUpdateWindowForTests(): void {
  const win = livePopup()
  actionHandled = true
  if (win) win.destroy()
  popup = null
  currentInfo = null
  callbacks = null
  getMainWindow = () => null
  unsubscribeLocale?.()
  unsubscribeLocale = null
  if (quitHookRegistered && typeof app.removeListener === 'function') {
    app.removeListener('before-quit', markQuitting)
  }
  quitHookRegistered = false
  quitting = false
  if (ipcRegistered) {
    for (const channel of [
      UPDATE_WINDOW_CHANNELS.getInfo,
      UPDATE_WINDOW_CHANNELS.updateNow,
      UPDATE_WINDOW_CHANNELS.remindLater,
      UPDATE_WINDOW_CHANNELS.skipVersion
    ]) {
      try {
        ipcMain.removeHandler(channel)
      } catch {
        /* not registered */
      }
    }
  }
  ipcRegistered = false
}
