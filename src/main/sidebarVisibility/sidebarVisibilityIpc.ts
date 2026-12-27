import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  SIDEBAR_VISIBILITY_CHANGED_CHANNEL,
  SIDEBAR_VISIBILITY_CHANNEL,
  SIDEBAR_VISIBILITY_FILE,
  parseSidebarVisibilityRequest,
  type SidebarVisibilityPreferences
} from '@shared/sidebarVisibility'
import { SidebarVisibilityStore } from './sidebarVisibilityStore'

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let store: SidebarVisibilityStore | null = null

function sendToMainWindow(channel: string, payload: unknown): boolean {
  const win = windowProvider?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
  win.webContents.send(channel, payload)
  return true
}

function getStore(): SidebarVisibilityStore {
  if (!store) {
    store = new SidebarVisibilityStore(join(app.getPath('userData'), SIDEBAR_VISIBILITY_FILE))
  }
  return store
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

export function registerSidebarVisibilityIpc(getWindow: () => BrowserWindow | null): void {
  windowProvider = getWindow
  if (registered) return
  registered = true
  ipcMain.handle(
    SIDEBAR_VISIBILITY_CHANNEL,
    async (event, raw: unknown): Promise<SidebarVisibilityPreferences> => {
      assertDesktopSender(event)
      const request = parseSidebarVisibilityRequest(raw)
      const next = getStore().apply(request)
      if (request.op !== 'get') sendToMainWindow(SIDEBAR_VISIBILITY_CHANGED_CHANNEL, next)
      return next
    }
  )
}

export function resetSidebarVisibilityForTests(): void {
  store = null
  registered = false
  windowProvider = null
  try {
    ipcMain.removeHandler(SIDEBAR_VISIBILITY_CHANNEL)
  } catch {
    /* not registered */
  }
}
