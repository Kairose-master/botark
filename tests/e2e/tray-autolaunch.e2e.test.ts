import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import {
  TRAY_CHANNEL,
  TRAY_DECISION_INBOX_READY_CHANNEL,
  TRAY_STATE_CHANGED_CHANNEL,
  TRAY_STATUS_CHANNEL,
  type TrayRequest,
  type TrayView
} from '@shared/tray'
import type { LoginItemWriteSettings } from '@main/tray/trayLogic'
import { DesktopTrayManager, type TrayLike } from '@main/tray/trayManager'
import { createTrayCopyTranslator } from '@main/tray/trayMenu'
import { TrayPreferencesStore } from '@main/tray/trayPrefs'
import { registerTrayIpc, resetTrayIpcForTests } from '@main/tray/trayIpc'

class FakeTray implements TrayLike {
  toolTip = ''
  menu: MenuItemConstructorOptions[] = []
  destroyed = false
  setToolTip(toolTip: string): void {
    this.toolTip = toolTip
  }
  setContextMenu(menu: unknown): void {
    this.menu = menu as MenuItemConstructorOptions[]
  }
  on(): void {
    /* click routing covered by unit tests */
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  destroy(): void {
    this.destroyed = true
  }
}

function request(req: TrayRequest): Promise<TrayView> {
  return electronHarness.invokeIpc<TrayView>(TRAY_CHANNEL, req)
}

describe('E2E: system tray residence & launch-at-login bridge', () => {
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let loginWrites: LoginItemWriteSettings[]
  let tray: FakeTray
  let actions: { show: number; inbox: number; quit: number; inboxReady: number }

  function boot(opts: { platform?: NodeJS.Platform; isPackaged?: boolean; failLogin?: boolean } = {}): {
    manager: DesktopTrayManager
    prefs: TrayPreferencesStore
  } {
    loginWrites = []
    tray = new FakeTray()
    actions = { show: 0, inbox: 0, quit: 0, inboxReady: 0 }
    const platform = opts.platform ?? process.platform
    const prefs = new TrayPreferencesStore({
      filePath: join(electronHarness.userDataDir, 'tray.json'),
      platform,
      isPackaged: opts.isPackaged ?? false,
      execPath: '/opt/BotArk/BotArk',
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings: (settings) => {
        if (opts.failLogin) throw new Error('OS denied login item')
        loginWrites.push(settings)
      },
      onChange: (state) => {
        win.webContents.send(TRAY_STATE_CHANGED_CHANNEL, state)
      }
    })
    const manager = new DesktopTrayManager({
      platform,
      argv: ['BotArk'],
      prefs,
      resolveIcon: () => 'tray-icon' as never,
      createTray: () => tray,
      buildMenu: (template) => template,
      isWindowVisible: () => win.visible,
      isWindowFocused: () => true,
      showWindow: () => {
        actions.show += 1
        win.show()
        manager.onWindowShown()
      },
      hideWindow: () => {
        win.hide()
      },
      emitOpenDecisionInbox: () => {
        actions.inbox += 1
      },
      requestQuit: () => {
        actions.quit += 1
      },
      tr: createTrayCopyTranslator('en')
    })
    manager.init()
    registerTrayIpc({
      getWindow: () => win as unknown as Electron.BrowserWindow,
      manager,
      prefs,
      onDecisionInboxRendererReady: () => {
        actions.inboxReady += 1
      }
    })
    return { manager, prefs }
  }

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: false })
    resetTrayIpcForTests()
    win = electronHarness.ensurePrimaryWindow()
  })

  afterEach(() => {
    resetTrayIpcForTests()
  })

  it('defaults minimize-to-tray off, persists toggles at 0600, and broadcasts state changes', async () => {
    boot({ platform: 'darwin', isPackaged: true })
    const initial = await request({ op: 'getState' })
    expect(initial.state).toMatchObject({
      trayAvailable: true,
      minimizeToTrayOnClose: false,
      launchAtLogin: false,
      launchAtLoginSupported: true,
      startMinimizedToTray: false,
      windowHiddenToTray: false
    })

    const toggled = await request({ op: 'setMinimizeToTrayOnClose', enabled: true })
    expect(toggled.state.minimizeToTrayOnClose).toBe(true)
    expect(win.webContents.sentMessages).toContainEqual({
      channel: TRAY_STATE_CHANGED_CHANNEL,
      args: [expect.objectContaining({ minimizeToTrayOnClose: true })]
    })
    if (process.platform !== 'win32') {
      expect(statSync(join(electronHarness.userDataDir, 'tray.json')).mode & 0o777).toBe(0o600)
    }
  })

  it('disables launch-at-login gracefully on unpackaged builds and writes --hidden on packaged Windows', async () => {
    boot({ platform: 'win32', isPackaged: false })
    const dev = await request({ op: 'setLaunchAtLogin', enabled: true })
    expect(dev.state.launchAtLoginSupported).toBe(false)
    expect(dev.state.launchAtLoginUnsupportedReason).toBe('unpackaged')
    expect(dev.error).toContain('unpackaged')
    expect(loginWrites).toEqual([])

    resetTrayIpcForTests()
    boot({ platform: 'win32', isPackaged: true })
    await request({ op: 'setLaunchAtLogin', enabled: true })
    const minimized = await request({ op: 'setStartMinimizedToTray', enabled: true })
    expect(minimized.state).toMatchObject({ launchAtLogin: true, startMinimizedToTray: true })
    expect(loginWrites[loginWrites.length - 1]).toEqual({
      openAtLogin: true,
      path: '/opt/BotArk/BotArk',
      args: ['--hidden']
    })
  })

  it('keeps launchAtLogin false when the OS login-item write fails', async () => {
    boot({ platform: 'win32', isPackaged: true, failLogin: true })
    const view = await request({ op: 'setLaunchAtLogin', enabled: true })
    expect(view.error).toBe('OS denied login item')
    expect(view.state.launchAtLogin).toBe(false)
    expect((await request({ op: 'getState' })).state.launchAtLogin).toBe(false)
  })

  it('updates the tray menu from validated status reports and routes Open / Decision Inbox / Quit', async () => {
    const { manager } = boot({ platform: 'win32', isPackaged: true })
    const statusListener = electronHarness.ipcListeners.get(TRAY_STATUS_CHANNEL)!
    statusListener(
      { sender: win.webContents, senderFrame: win.webContents.mainFrame },
      { services: { dispatchMcp: true, scheduler: true, mobileSync: true, peerSync: false }, pendingDecisionCount: 5 }
    )
    expect(manager.decideClose(false)).toBe('allow-close')
    await request({ op: 'setMinimizeToTrayOnClose', enabled: true })
    expect(manager.decideClose(false)).toBe('hide-to-tray')
    expect(manager.decideClose(true)).toBe('allow-close')

    expect(tray.toolTip).toBe('BotArk (5 pending)')
    expect(tray.menu[2]?.label).toBe('MCP connector: On · Scheduler: On · Mobile sync: On · Peer sync: Off')
    expect(tray.menu[4]?.label).toBe('Decision Inbox (5)')

    const readyListener = electronHarness.ipcListeners.get(TRAY_DECISION_INBOX_READY_CHANNEL)!
    readyListener({ sender: win.webContents, senderFrame: win.webContents.mainFrame })
    expect(actions.inboxReady).toBe(1)

    ;(tray.menu[0]?.click as () => void)()
    ;(tray.menu[4]?.click as () => void)()
    ;(tray.menu[6]?.click as () => void)()
    expect(actions).toMatchObject({ show: 2, inbox: 1, quit: 1 })
  })

  it('rejects forged subframes, non-primary senders, and undefined senderFrame on every tray channel', async () => {
    const { manager } = boot({ platform: 'win32', isPackaged: true })
    const handler = electronHarness.ipcHandlers.get(TRAY_CHANNEL)!
    const badEvents = [
      { sender: {}, senderFrame: win.webContents.mainFrame },
      { sender: win.webContents, senderFrame: {} },
      { sender: win.webContents, senderFrame: undefined },
      { sender: win.webContents }
    ]
    for (const event of badEvents) {
      expect(() => handler(event as never, { op: 'setMinimizeToTrayOnClose', enabled: true })).toThrow(
        'Desktop window required'
      )
    }
    expect((await request({ op: 'getState' })).state.minimizeToTrayOnClose).toBe(false)

    const statusListener = electronHarness.ipcListeners.get(TRAY_STATUS_CHANNEL)!
    const readyListener = electronHarness.ipcListeners.get(TRAY_DECISION_INBOX_READY_CHANNEL)!
    for (const event of badEvents) {
      statusListener(event as never, { services: { dispatchMcp: true }, pendingDecisionCount: 9 })
      readyListener(event as never)
    }
    expect(manager.getServices().dispatchMcp).toBe(false)
    expect(manager.getPendingDecisionCount()).toBe(0)
    expect(actions.inboxReady).toBe(0)
  })
})
