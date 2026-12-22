import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  OUTBOX_CHANNEL,
  OUTBOX_CHANGED_CHANNEL,
  parseOutboxRequest,
  type OutboxStateView
} from '@shared/outbox'
import { OutboxStore } from './outboxStore'

const OUTBOX_FILE = 'outbox.json'

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let store: OutboxStore | null = null

function sendToMainWindow(channel: string, payload: unknown): boolean {
  const win = windowProvider?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
  win.webContents.send(channel, payload)
  return true
}

function getStore(): OutboxStore {
  if (!store) {
    store = new OutboxStore({ filePath: join(app.getPath('userData'), OUTBOX_FILE) })
  }
  return store
}

function emitChanged(current: OutboxStore): OutboxStateView {
  const view = current.snapshot()
  sendToMainWindow(OUTBOX_CHANGED_CHANNEL, view)
  return view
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

export function registerOutboxIpc(getWindow: () => BrowserWindow | null): void {
  windowProvider = getWindow
  if (registered) return
  registered = true
  ipcMain.handle(OUTBOX_CHANNEL, async (event, raw: unknown): Promise<OutboxStateView> => {
    assertDesktopSender(event)
    const request = parseOutboxRequest(raw)
    const current = getStore()
    switch (request.op) {
      case 'list':
      case 'rendererReady':
        return current.snapshot()
      case 'enqueue':
        current.enqueue(request.draft)
        return emitChanged(current)
      case 'update':
        current.update(request.id, request.text, request.attachments)
        return emitChanged(current)
      case 'delete':
        current.delete(request.id)
        return emitChanged(current)
      case 'move':
        current.move(request.id, request.direction)
        return emitChanged(current)
      case 'sendNow':
        current.sendNow(request.id)
        return emitChanged(current)
      case 'rebindSession':
        current.rebindSession(request.key, request.ids, request.sessionId)
        return emitChanged(current)
      case 'claim':
        current.claim(request.id)
        return emitChanged(current)
      case 'ack':
        current.ack(request.id)
        return emitChanged(current)
      case 'release':
        current.release(request.id, {
          outcome: request.outcome,
          ...(request.error ? { error: request.error } : {}),
          ...(request.reason ? { reason: request.reason } : {})
        })
        return emitChanged(current)
      case 'pause':
        current.pause(request.key, request.reason, request.detail)
        return emitChanged(current)
      case 'resume':
        current.resume(request.key)
        return emitChanged(current)
      case 'pauseRoom':
        current.pauseRoom(request.roomId, request.reason, request.detail)
        return emitChanged(current)
      case 'clearRoom':
        current.clearRoom(request.roomId)
        return emitChanged(current)
    }
  })
}

export function notifyOutboxRendererUnavailable(): void {
  if (!store) return
  store.rendererUnavailable()
  sendToMainWindow(OUTBOX_CHANGED_CHANNEL, store.snapshot())
}

export function resetOutboxForTests(): void {
  store = null
  registered = false
  windowProvider = null
  try {
    ipcMain.removeHandler(OUTBOX_CHANNEL)
  } catch {
    /* not registered */
  }
}
