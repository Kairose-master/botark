import { app, ipcMain, powerMonitor, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  SCHEDULES_CHANNEL,
  SCHEDULES_CHANGED_CHANNEL,
  SCHEDULES_DISPATCH_CHANNEL,
  parseSchedulesRequest,
  type SchedulesStateView
} from '@shared/schedules'
import { ScheduleStore } from './scheduleStore'
import { ScheduleScheduler } from './scheduler'

const SCHEDULES_FILE = 'schedules.json'

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let scheduler: ScheduleScheduler | null = null
let resumeHooked = false

function sendToMainWindow(channel: string, payload: unknown): boolean {
  const win = windowProvider?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
  win.webContents.send(channel, payload)
  return true
}

function getScheduler(): ScheduleScheduler {
  if (scheduler) return scheduler
  const store = new ScheduleStore({ filePath: join(app.getPath('userData'), SCHEDULES_FILE) })
  scheduler = new ScheduleScheduler({
    store,
    dispatch: (request) => sendToMainWindow(SCHEDULES_DISPATCH_CHANNEL, request),
    onChanged: (state: SchedulesStateView) => {
      sendToMainWindow(SCHEDULES_CHANGED_CHANNEL, state)
    }
  })
  if (!resumeHooked) {
    resumeHooked = true
    try {
      powerMonitor?.on?.('resume', () => {
        void scheduler?.tick()
      })
    } catch {
      /* powerMonitor unavailable in headless/test environments */
    }
  }
  return scheduler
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

export function registerSchedulesIpc(getWindow: () => BrowserWindow | null): void {
  windowProvider = getWindow
  if (registered) return
  registered = true
  ipcMain.handle(SCHEDULES_CHANNEL, async (event, raw: unknown): Promise<SchedulesStateView> => {
    assertDesktopSender(event)
    const request = parseSchedulesRequest(raw)
    const current = getScheduler()
    const store = current.store
    switch (request.op) {
      case 'list':
        return store.snapshot()
      case 'rendererReady':
        current.rendererReady()
        return store.snapshot()
      case 'ackRun':
        current.ackRun(request.scheduleId, request.runId)
        return store.snapshot()
      case 'completeRun':
        current.completeRun(request.result)
        return store.snapshot()
      case 'create':
        store.create(request.draft)
        sendToMainWindow(SCHEDULES_CHANGED_CHANNEL, store.snapshot())
        await current.tick()
        return store.snapshot()
      case 'update':
        store.update(request.id, request.draft)
        sendToMainWindow(SCHEDULES_CHANGED_CHANNEL, store.snapshot())
        await current.tick()
        return store.snapshot()
      case 'setEnabled':
        store.setEnabled(request.id, request.enabled)
        sendToMainWindow(SCHEDULES_CHANGED_CHANNEL, store.snapshot())
        await current.tick()
        return store.snapshot()
      case 'runNow':
        await current.runNow(request.id)
        return store.snapshot()
      case 'delete':
        store.delete(request.id)
        sendToMainWindow(SCHEDULES_CHANGED_CHANNEL, store.snapshot())
        return store.snapshot()
    }
  })
}

export function startSchedules(): void {
  getScheduler().start()
}

export function stopSchedules(): void {
  scheduler?.stop()
}

export function notifySchedulesRendererUnavailable(): void {
  scheduler?.rendererUnavailable()
}

export function resetSchedulesForTests(): void {
  scheduler?.stop()
  scheduler = null
  resumeHooked = false
  registered = false
  windowProvider = null
  try {
    ipcMain.removeHandler(SCHEDULES_CHANNEL)
  } catch {
    /* not registered */
  }
}
