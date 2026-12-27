import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTrayCopyTranslator } from './trayMenu'
import { DesktopTrayManager, type TrayLike } from './trayManager'
import { TrayPreferencesStore } from './trayPrefs'

vi.mock('electron', () => ({ app: { getLocale: () => 'en' } }))

class FakeTray implements TrayLike {
  toolTip = ''
  menus: MenuItemConstructorOptions[][] = []
  destroyed = false
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()

  setToolTip(toolTip: string): void {
    this.toolTip = toolTip
  }

  setContextMenu(menu: unknown): void {
    this.menus.push(menu as MenuItemConstructorOptions[])
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((fn) => fn !== listener))
  }

  emit(event: string): void {
    for (const fn of this.listeners.get(event) ?? []) fn()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    this.destroyed = true
  }

  lastMenu(): MenuItemConstructorOptions[] {
    return this.menus[this.menus.length - 1] ?? []
  }
}

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botark-tray-manager-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function setup(opts: {
  platform?: NodeJS.Platform
  argv?: string[]
  createTray?: () => TrayLike
  icon?: unknown
  login?: { openAtLogin?: boolean; wasOpenedAtLogin?: boolean }
  dock?: { show: () => Promise<void>; hide: () => void; isVisible?: () => boolean } | null
} = {}) {
  const platform = opts.platform ?? 'win32'
  const prefs = new TrayPreferencesStore({
    filePath: join(dir, 'tray.json'),
    platform,
    isPackaged: true,
    getLoginItemSettings: () => opts.login ?? { openAtLogin: false },
    setLoginItemSettings: () => undefined
  })
  const fakeTray = new FakeTray()
  const state = { visible: true, focused: true }
  const calls = { show: 0, hide: 0, inbox: 0, quit: 0 }
  const manager = new DesktopTrayManager({
    platform,
    argv: opts.argv ?? ['BotArk'],
    prefs,
    resolveIcon: () => ('icon' in opts ? (opts.icon as never) : ('tray-icon' as never)),
    createTray: opts.createTray ?? (() => fakeTray),
    buildMenu: (template) => template,
    getLoginItemSettings: () => opts.login ?? { openAtLogin: false },
    dock: opts.dock ?? null,
    isWindowVisible: () => state.visible,
    isWindowFocused: () => state.focused,
    showWindow: () => {
      calls.show += 1
      state.visible = true
      manager.onWindowShown()
    },
    hideWindow: () => {
      calls.hide += 1
      state.visible = false
    },
    emitOpenDecisionInbox: () => {
      calls.inbox += 1
    },
    requestQuit: () => {
      calls.quit += 1
    },
    tr: createTrayCopyTranslator('en')
  })
  return { manager, prefs, fakeTray, state, calls }
}

describe('DesktopTrayManager', () => {
  it('creates the tray with tooltip and menu, and degrades safely when creation fails', () => {
    const ok = setup()
    expect(ok.manager.init()).toBe(true)
    expect(ok.manager.isTrayAlive()).toBe(true)
    expect(ok.prefs.isTrayAvailable()).toBe(true)
    expect(ok.fakeTray.toolTip).toBe('BotArk')
    expect(ok.fakeTray.lastMenu().map((item) => item.label ?? item.type)).toEqual([
      'Open BotArk',
      'separator',
      'MCP connector: Off · Scheduler: Off · Mobile sync: Off · Peer sync: Off',
      'separator',
      'Decision Inbox',
      'separator',
      'Quit BotArk'
    ])

    const noIcon = setup({ icon: undefined })
    expect(noIcon.manager.init()).toBe(false)
    expect(noIcon.manager.isTrayAlive()).toBe(false)
    expect(noIcon.prefs.isTrayAvailable()).toBe(false)
    noIcon.prefs.setMinimizeToTrayOnClose(true)
    expect(noIcon.manager.decideClose(false)).toBe('allow-close')

    const throwing = setup({
      platform: 'darwin',
      createTray: () => {
        throw new Error('no status bar')
      }
    })
    expect(throwing.manager.init()).toBe(false)
    throwing.prefs.setMinimizeToTrayOnClose(true)
    expect(throwing.manager.decideClose(false)).toBe('hide-to-dock')
    expect(throwing.manager.decideClose(true)).toBe('allow-close')
  })

  it('toggles the window on Windows single-click and opens on double-click', () => {
    const { manager, prefs, fakeTray, state, calls } = setup({ platform: 'win32' })
    manager.init()
    fakeTray.emit('click')
    expect(calls.hide).toBe(1)
    expect(state.visible).toBe(false)
    expect(prefs.isWindowHiddenToTray()).toBe(true)
    fakeTray.emit('click')
    expect(calls.show).toBe(1)
    expect(state.visible).toBe(true)
    expect(prefs.isWindowHiddenToTray()).toBe(false)
    fakeTray.emit('double-click')
    expect(calls.show).toBe(2)
  })

  it('does not bind click-to-toggle on macOS (menu bar click opens the menu)', () => {
    const { manager, fakeTray } = setup({ platform: 'darwin' })
    manager.init()
    expect(fakeTray.listeners.get('click') ?? []).toHaveLength(0)
  })

  it('rebuilds the menu when service states or Decision Inbox counts change, skipping no-op updates', () => {
    const { manager, fakeTray } = setup()
    manager.init()
    const initialMenus = fakeTray.menus.length
    manager.updateStatus({ services: { dispatchMcp: true, mobileSync: true }, pendingDecisionCount: 3 })
    expect(fakeTray.menus.length).toBe(initialMenus + 1)
    expect(fakeTray.toolTip).toBe('BotArk (3 pending)')
    expect(fakeTray.lastMenu()[2]?.label).toBe(
      'MCP connector: On · Scheduler: Off · Mobile sync: On · Peer sync: Off'
    )
    expect(fakeTray.lastMenu()[4]?.label).toBe('Decision Inbox (3)')

    manager.updateStatus({ services: { dispatchMcp: true, mobileSync: true }, pendingDecisionCount: 3 })
    expect(fakeTray.menus.length).toBe(initialMenus + 1)
  })

  it('routes Open, Decision Inbox, and Quit menu clicks to real actions', () => {
    const { manager, fakeTray, calls } = setup()
    manager.init()
    const menu = fakeTray.lastMenu()
    ;(menu[0]?.click as () => void)()
    ;(menu[4]?.click as () => void)()
    ;(menu[6]?.click as () => void)()
    expect(calls.show).toBe(2)
    expect(calls.inbox).toBe(1)
    expect(calls.quit).toBe(1)
  })

  it('hides and restores the macOS Dock icon only when the sub-option is enabled', async () => {
    const dock = { show: vi.fn(async () => undefined), hide: vi.fn() }
    const { manager, prefs } = setup({ platform: 'darwin', dock })
    manager.init()
    manager.onWindowHiddenToTray()
    expect(dock.hide).not.toHaveBeenCalled()

    prefs.setHideDockIconInTray(true)
    manager.onWindowHiddenToTray()
    expect(dock.hide).toHaveBeenCalledTimes(1)
    expect(manager.isDockHidden()).toBe(true)

    await manager.ensureDockVisible()
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(manager.isDockHidden()).toBe(false)

    manager.onWindowHiddenToTray()
    expect(manager.isDockHidden()).toBe(true)
    manager.destroy()
    expect(dock.show).toHaveBeenCalledTimes(2)
    expect(manager.isTrayAlive()).toBe(false)
  })

  it('only records dockHidden when app.dock.hide() actually hid the Dock icon', async () => {
    let visible = true
    let hideTakesEffect = false
    const dock = {
      show: vi.fn(async () => {
        visible = true
      }),
      hide: vi.fn(() => {
        // Electron: a second dock.hide() within ~1s is a no-op and leaves the Dock visible.
        if (hideTakesEffect) visible = false
      }),
      isVisible: vi.fn(() => visible)
    }
    const { manager, prefs } = setup({ platform: 'darwin', dock })
    manager.init()
    prefs.setHideDockIconInTray(true)

    manager.onWindowHiddenToTray()
    expect(dock.hide).toHaveBeenCalledTimes(1)
    expect(manager.isDockHidden()).toBe(false)
    await manager.ensureDockVisible()
    expect(dock.show).not.toHaveBeenCalled()

    hideTakesEffect = true
    manager.onWindowHiddenToTray()
    expect(manager.isDockHidden()).toBe(true)
    await manager.ensureDockVisible()
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(manager.isDockHidden()).toBe(false)
  })

  it('detects a login-item hidden start only when the tray is alive', () => {
    const { manager, prefs } = setup({ platform: 'win32', argv: ['BotArk.exe', '--hidden'] })
    prefs.setStartMinimizedToTray(true)
    expect(manager.shouldStartHidden()).toBe(false)
    manager.init()
    expect(manager.shouldStartHidden()).toBe(true)
  })
})
