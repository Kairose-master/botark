import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_WINDOW_CHANNELS, type UpdatePromptInfo } from '@shared/updatePrompt'

const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')

  class FakeWebContents extends EventEmitter {
    readonly mainFrame = { id: 'main-frame' }
    destroyed = false
    sent: Array<{ channel: string; payload: unknown }> = []
    windowOpenHandler?: (details: { url: string }) => { action: string }

    isDestroyed(): boolean {
      return this.destroyed
    }

    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void {
      this.windowOpenHandler = handler
    }

    send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload })
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    static instances: FakeBrowserWindow[] = []
    readonly webContents = new FakeWebContents()
    destroyed = false
    visible = false
    title = ''
    alwaysOnTopCalls: boolean[] = []
    loadedFiles: string[] = []
    loadedUrls: string[] = []
    focusCount = 0

    constructor(readonly options: Record<string, unknown>) {
      super()
      this.title = String(options['title'] ?? '')
      FakeBrowserWindow.instances.push(this)
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    isVisible(): boolean {
      return this.visible
    }

    show(): void {
      this.visible = true
    }

    focus(): void {
      this.focusCount++
    }

    setAlwaysOnTop(flag: boolean): void {
      this.alwaysOnTopCalls.push(flag)
    }

    setTitle(title: string): void {
      this.title = title
    }

    async loadFile(path: string): Promise<void> {
      this.loadedFiles.push(path)
    }

    async loadURL(url: string): Promise<void> {
      this.loadedUrls.push(url)
    }

    close(): void {
      if (this.destroyed) return
      this.emit('close', { preventDefault: () => undefined })
      this.destroy()
    }

    destroy(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.webContents.destroyed = true
      this.emit('closed')
    }
  }

  const appEvents = new EventEmitter()

  return {
    FakeBrowserWindow,
    appEvents,
    handlers: new Map<string, (event: unknown) => unknown>(),
    state: { locale: 'en-US' }
  }
})

type FakeBrowserWindow = InstanceType<typeof mocks.FakeBrowserWindow>
const FakeBrowserWindow = mocks.FakeBrowserWindow
const handlers = mocks.handlers

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getName: () => 'BotArk',
    getLocale: () => mocks.state.locale,
    on: (event: string, listener: () => void) => mocks.appEvents.on(event, listener),
    removeListener: (event: string, listener: () => void) => mocks.appEvents.removeListener(event, listener)
  },
  BrowserWindow: mocks.FakeBrowserWindow,
  ipcMain: {
    handle: (channel: string, handler: (event: unknown) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel)
  },
  nativeImage: undefined
}))

import {
  configureUpdateWindow,
  isUpdateWindowOpen,
  resetUpdateWindowForTests,
  showUpdateWindow,
  updateUpdateWindowInfo
} from './updateWindow'
import { setNativeDisplayLocale } from './nativeDisplayCopy'

const draft = {
  currentVersion: '0.27.0',
  version: '0.28.0',
  releaseNotes: '- New popup',
  releaseNotesTruncated: false,
  manualInstall: false,
  phase: 'available' as const,
  wasSkipped: false
}

function setup(mainWindow: FakeBrowserWindow | null = new FakeBrowserWindow({})) {
  const callbacks = {
    onUpdateNow: vi.fn(async () => undefined),
    onRemindLater: vi.fn(),
    onSkipVersion: vi.fn()
  }
  configureUpdateWindow({
    getMainWindow: () => mainWindow as unknown as Electron.BrowserWindow,
    callbacks
  })
  return callbacks
}

function popupEvent(win: FakeBrowserWindow) {
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

beforeEach(() => {
  FakeBrowserWindow.instances = []
  handlers.clear()
  mocks.appEvents.removeAllListeners()
  mocks.state.locale = 'en-US'
  vi.stubEnv('ELECTRON_RENDERER_URL', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

afterEach(() => {
  resetUpdateWindowForTests()
  setNativeDisplayLocale('en')
})

describe('updateWindow', () => {
  it('creates a hardened, non-resizable, centered, non-modal child window and shows it above others once', () => {
    const main = new FakeBrowserWindow({})
    main.visible = true
    setup(main)
    const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow

    const prefs = win.options['webPreferences'] as Record<string, unknown>
    expect(prefs['contextIsolation']).toBe(true)
    expect(prefs['sandbox']).toBe(true)
    expect(prefs['nodeIntegration']).toBe(false)
    expect(prefs['webSecurity']).toBe(true)
    expect(prefs['allowRunningInsecureContent']).toBe(false)
    expect(String(prefs['preload'])).toMatch(/preload[/\\]updateWindow\.js$/)
    expect(win.options['resizable']).toBe(false)
    expect(win.options['center']).toBe(true)
    expect(win.options['modal']).toBe(false)
    expect(win.options['parent']).toBe(main)
    expect(win.options['show']).toBe(false)

    expect(win.visible).toBe(false)
    win.emit('ready-to-show')
    expect(win.visible).toBe(true)
    expect(win.alwaysOnTopCalls).toEqual([true, false])
    expect(win.loadedFiles[0]).toMatch(/renderer[/\\]update-window\.html$/)

    expect(win.webContents.windowOpenHandler?.({ url: 'https://evil.test' })).toEqual({ action: 'deny' })
    const preventDefault = vi.fn()
    win.webContents.emit('will-navigate', { preventDefault })
    win.webContents.emit('will-attach-webview', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(2)
  })

  it('still opens without a parent when the main window is unavailable (hidden / tray mode)', () => {
    setup(null)
    const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    expect('parent' in win.options).toBe(false)
    win.webContents.emit('did-finish-load')
    expect(win.visible).toBe(true)
  })

  it('does not parent to a hidden main window so the popup is not hidden with it', () => {
    const hiddenMain = new FakeBrowserWindow({})
    hiddenMain.visible = false
    setup(hiddenMain)
    const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    expect('parent' in win.options).toBe(false)
    win.emit('ready-to-show')
    expect(win.visible).toBe(true)
  })

  it('does not snooze ("Remind me later") when the popup closes because the app is quitting', () => {
    const callbacks = setup(null)
    const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    mocks.appEvents.emit('before-quit')
    win.close()
    expect(callbacks.onRemindLater).not.toHaveBeenCalled()
    expect(callbacks.onSkipVersion).not.toHaveBeenCalled()
  })

  it('reuses the open window and pushes updated info instead of opening a second popup', () => {
    setup(null)
    const first = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    const second = showUpdateWindow({ ...draft, phase: 'downloaded' })
    expect(second).toBe(first as unknown as Electron.BrowserWindow)
    expect(FakeBrowserWindow.instances).toHaveLength(1)

    updateUpdateWindowInfo({ phase: 'downloading', percent: 40 })
    const last = first.webContents.sent.at(-1)
    expect(last?.channel).toBe(UPDATE_WINDOW_CHANNELS.event)
    expect((last?.payload as { info: UpdatePromptInfo }).info).toMatchObject({ phase: 'downloading', percent: 40 })
  })

  it('treats closing via the X button as "Remind me later"', () => {
    const callbacks = setup(null)
    const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    win.close()
    expect(callbacks.onRemindLater).toHaveBeenCalledTimes(1)
    expect(callbacks.onRemindLater).toHaveBeenCalledWith('0.28.0')
    expect(isUpdateWindowOpen()).toBe(false)
  })

  it('routes Remind me later, Skip, and Update now without double-firing remind-later on close', async () => {
    const callbacks = setup(null)
    let win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    await handlers.get(UPDATE_WINDOW_CHANNELS.skipVersion)!(popupEvent(win))
    expect(callbacks.onSkipVersion).toHaveBeenCalledWith('0.28.0')
    expect(callbacks.onRemindLater).not.toHaveBeenCalled()
    expect(win.isDestroyed()).toBe(true)

    win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    await handlers.get(UPDATE_WINDOW_CHANNELS.remindLater)!(popupEvent(win))
    expect(callbacks.onRemindLater).toHaveBeenCalledTimes(1)
    expect(win.isDestroyed()).toBe(true)

    win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    await handlers.get(UPDATE_WINDOW_CHANNELS.updateNow)!(popupEvent(win))
    expect(callbacks.onUpdateNow).toHaveBeenCalledTimes(1)
    expect(win.isDestroyed()).toBe(false)
  })

  it('rejects subframes, foreign windows, missing frames, and destroyed popups on every channel', async () => {
    const channels = [
      UPDATE_WINDOW_CHANNELS.getInfo,
      UPDATE_WINDOW_CHANNELS.updateNow,
      UPDATE_WINDOW_CHANNELS.remindLater,
      UPDATE_WINDOW_CHANNELS.skipVersion
    ]

    for (const channel of channels) {
      resetUpdateWindowForTests()
      const callbacks = setup(null)
      const foreign = new FakeBrowserWindow({})
      const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
      const handler = handlers.get(channel)!
      const badEvents = [
        ['subframe', { sender: win.webContents, senderFrame: { id: 'subframe' } }],
        ['undefined senderFrame', { sender: win.webContents, senderFrame: undefined }],
        ['foreign window', { sender: foreign.webContents, senderFrame: foreign.webContents.mainFrame }],
        ['missing sender', { sender: undefined, senderFrame: win.webContents.mainFrame }]
      ] as const

      for (const [label, event] of badEvents) {
        await expect(Promise.resolve().then(() => handler(event)), `${channel} ${label}`).rejects.toThrow(
          'Update window required'
        )
      }
      expect(callbacks.onUpdateNow).not.toHaveBeenCalled()
      expect(callbacks.onRemindLater).not.toHaveBeenCalled()
      expect(callbacks.onSkipVersion).not.toHaveBeenCalled()

      await expect(Promise.resolve().then(() => handler(popupEvent(win)))).resolves.toBeDefined()

      if (!win.isDestroyed()) win.destroy()
      await expect(
        Promise.resolve().then(() => handler(popupEvent(win))),
        `${channel} destroyed`
      ).rejects.toThrow('Update window required')
    }
  })

  it('pushes locale changes from the main window to an open popup', async () => {
    setup(null)
    const win = showUpdateWindow(draft) as unknown as FakeBrowserWindow
    setNativeDisplayLocale('ko')
    const info = (await handlers.get(UPDATE_WINDOW_CHANNELS.getInfo)!(popupEvent(win))) as UpdatePromptInfo
    expect(info.locale).toBe('ko')
    expect(win.title).toBe('BotArk 업데이트')
  })
})
