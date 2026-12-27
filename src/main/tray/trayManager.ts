import type { MenuItemConstructorOptions, NativeImage } from 'electron'
import {
  clampTrayDecisionCount,
  type TrayServiceStates,
  type TrayStatusReport
} from '@shared/tray'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import {
  decideCloseAction,
  shouldStartHidden,
  type CloseAction,
  type LoginItemReadSettings
} from './trayLogic'
import {
  buildTrayMenuModel,
  formatTrayToolTip,
  toElectronMenuTemplate,
  type TrayCopyFn
} from './trayMenu'
import type { TrayPreferencesStore } from './trayPrefs'

export interface TrayLike {
  setToolTip(toolTip: string): void
  setContextMenu(menu: unknown): void
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown
  destroy(): void
  isDestroyed?(): boolean
}

export interface TrayDockLike {
  show(): Promise<void> | void
  hide(): void
  isVisible?(): boolean
}

export interface TrayManagerOptions {
  platform: NodeJS.Platform | string
  argv: readonly string[]
  prefs: TrayPreferencesStore
  resolveIcon: (platform: NodeJS.Platform | string) => NativeImage | string | undefined
  createTray: (icon: NativeImage | string) => TrayLike
  buildMenu: (template: MenuItemConstructorOptions[]) => unknown
  getLoginItemSettings?: () => LoginItemReadSettings | null | undefined
  dock?: TrayDockLike | null
  isWindowVisible: () => boolean
  isWindowFocused: () => boolean
  showWindow: () => void
  hideWindow: () => void
  emitOpenDecisionInbox: () => void
  requestQuit: () => void
  tr?: TrayCopyFn
}

function defaultServices(): TrayServiceStates {
  return { dispatchMcp: false, scheduler: false, mobileSync: false, peerSync: false }
}

export class DesktopTrayManager {
  private readonly platform: NodeJS.Platform | string
  private readonly argv: readonly string[]
  private readonly prefs: TrayPreferencesStore
  private readonly resolveIcon: TrayManagerOptions['resolveIcon']
  private readonly createTray: TrayManagerOptions['createTray']
  private readonly buildMenu: TrayManagerOptions['buildMenu']
  private readonly readLogin?: () => LoginItemReadSettings | null | undefined
  private readonly dock: TrayDockLike | null
  private readonly isWindowVisible: () => boolean
  private readonly isWindowFocused: () => boolean
  private readonly showWindow: () => void
  private readonly hideWindow: () => void
  private readonly emitOpenDecisionInbox: () => void
  private readonly requestQuit: () => void
  private readonly tr: TrayCopyFn

  private tray: TrayLike | null = null
  private clickListener: (() => void) | null = null
  private doubleClickListener: (() => void) | null = null
  private services: TrayServiceStates = defaultServices()
  private pendingDecisionCount = 0
  private dockHidden = false
  private lastMenuSignature = ''

  constructor(options: TrayManagerOptions) {
    this.platform = options.platform
    this.argv = options.argv
    this.prefs = options.prefs
    this.resolveIcon = options.resolveIcon
    this.createTray = options.createTray
    this.buildMenu = options.buildMenu
    if (options.getLoginItemSettings) this.readLogin = options.getLoginItemSettings
    this.dock = options.dock ?? null
    this.isWindowVisible = options.isWindowVisible
    this.isWindowFocused = options.isWindowFocused
    this.showWindow = options.showWindow
    this.hideWindow = options.hideWindow
    this.emitOpenDecisionInbox = options.emitOpenDecisionInbox
    this.requestQuit = options.requestQuit
    this.tr = options.tr ?? nativeDisplayCopy
  }

  /** Create the tray icon and context menu. Returns false (and keeps the Dock visible) on failure. */
  init(): boolean {
    if (this.isTrayAlive()) return true
    const icon = this.resolveIcon(this.platform)
    if (!icon) {
      console.warn('[tray] no tray icon available; close-to-tray disabled')
      this.prefs.setTrayAvailable(false)
      this.restoreDockSync()
      return false
    }
    let tray: TrayLike
    try {
      tray = this.createTray(icon)
    } catch (error) {
      console.warn('[tray] could not create tray', error instanceof Error ? error.message : error)
      this.tray = null
      this.prefs.setTrayAvailable(false)
      this.restoreDockSync()
      return false
    }
    this.tray = tray
    this.prefs.setTrayAvailable(true)
    // Windows: single-click toggles the main window, double-click opens it.
    // Linux: click opens the main window. macOS: click opens the attached menu (platform convention).
    if (this.platform === 'win32') {
      this.clickListener = () => this.toggleWindow()
      this.doubleClickListener = () => this.openWindow()
      tray.on('click', this.clickListener)
      tray.on('double-click', this.doubleClickListener)
    } else if (this.platform !== 'darwin') {
      this.clickListener = () => this.openWindow()
      tray.on('click', this.clickListener)
    }
    this.lastMenuSignature = ''
    this.refreshMenu()
    return true
  }

  isTrayAlive(): boolean {
    const tray = this.tray
    if (!tray) return false
    try {
      return typeof tray.isDestroyed !== 'function' || !tray.isDestroyed()
    } catch {
      return false
    }
  }

  decideClose(isQuitting: boolean): CloseAction {
    return decideCloseAction({
      platform: this.platform,
      isQuitting,
      minimizeToTrayOnClose: this.prefs.getPreferences().minimizeToTrayOnClose,
      trayAlive: this.isTrayAlive()
    })
  }

  shouldStartHidden(): boolean {
    return shouldStartHidden({
      startMinimizedToTray: this.prefs.getPreferences().startMinimizedToTray,
      trayAlive: this.isTrayAlive(),
      platform: this.platform,
      argv: this.argv,
      loginItemSettings: this.safeReadLoginSettings()
    })
  }

  getServices(): TrayServiceStates {
    return { ...this.services }
  }

  getPendingDecisionCount(): number {
    return this.pendingDecisionCount
  }

  updateStatus(report: TrayStatusReport): void {
    let changed = false
    if (report.services) {
      const next: TrayServiceStates = { ...this.services }
      for (const key of ['dispatchMcp', 'scheduler', 'mobileSync', 'peerSync'] as const) {
        const value = report.services[key]
        if (typeof value === 'boolean' && next[key] !== value) {
          next[key] = value
          changed = true
        }
      }
      if (changed) this.services = next
    }
    if (report.pendingDecisionCount !== undefined) {
      const count = clampTrayDecisionCount(report.pendingDecisionCount)
      if (count !== this.pendingDecisionCount) {
        this.pendingDecisionCount = count
        changed = true
      }
    }
    if (changed) this.refreshMenu()
  }

  refreshMenu(): void {
    const tray = this.tray
    if (!tray || !this.isTrayAlive()) return
    const entries = buildTrayMenuModel({
      services: this.services,
      pendingDecisionCount: this.pendingDecisionCount,
      onOpen: () => this.openWindow(),
      onOpenDecisionInbox: () => this.openDecisionInbox(),
      onQuit: () => this.quit(),
      tr: this.tr
    })
    const toolTip = formatTrayToolTip(this.pendingDecisionCount, this.tr)
    const signature = JSON.stringify(entries.map((entry) => (entry.type === 'separator' ? '-' : `${entry.id}:${entry.label}`)))
    if (signature === this.lastMenuSignature) return
    this.lastMenuSignature = signature
    try {
      tray.setToolTip(toolTip)
      tray.setContextMenu(this.buildMenu(toElectronMenuTemplate(entries)))
    } catch (error) {
      console.warn('[tray] could not refresh menu', error instanceof Error ? error.message : error)
    }
  }

  /** Called after the main window hides to the tray. */
  onWindowHiddenToTray(): void {
    this.prefs.setWindowHiddenToTray(true)
    if (
      this.platform === 'darwin' &&
      this.dock &&
      this.isTrayAlive() &&
      this.prefs.getPreferences().hideDockIconInTray
    ) {
      try {
        this.dock.hide()
        // Electron documents that a second dock.hide() within ~1s is a no-op; only record a
        // hidden Dock when the hide actually took effect so reveal logic stays accurate.
        this.dockHidden = typeof this.dock.isVisible === 'function' ? !this.dock.isVisible() : true
      } catch {
        /* dock unavailable */
      }
    }
  }

  /** Called whenever the main window becomes visible again. */
  onWindowShown(): void {
    this.prefs.setWindowHiddenToTray(false)
    this.restoreDockSync()
  }

  /** Restore the macOS Dock icon before focusing a previously tray-hidden window. */
  async ensureDockVisible(): Promise<void> {
    if (this.platform !== 'darwin' || !this.dock || !this.dockHidden) return
    this.dockHidden = false
    try {
      await this.dock.show()
    } catch {
      /* dock unavailable */
    }
  }

  isDockHidden(): boolean {
    return this.dockHidden
  }

  openWindow(): void {
    this.showWindow()
  }

  toggleWindow(): void {
    if (this.isWindowVisible() && this.isWindowFocused()) {
      this.hideWindow()
      this.onWindowHiddenToTray()
      return
    }
    this.openWindow()
  }

  openDecisionInbox(): void {
    this.openWindow()
    this.emitOpenDecisionInbox()
  }

  quit(): void {
    this.requestQuit()
  }

  destroy(): void {
    const tray = this.tray
    this.tray = null
    this.lastMenuSignature = ''
    if (tray) {
      try {
        if (this.clickListener && typeof tray.removeListener === 'function') {
          tray.removeListener('click', this.clickListener)
        }
        if (this.doubleClickListener && typeof tray.removeListener === 'function') {
          tray.removeListener('double-click', this.doubleClickListener)
        }
      } catch {
        /* ignore */
      }
      this.clickListener = null
      this.doubleClickListener = null
      try {
        if (typeof tray.isDestroyed !== 'function' || !tray.isDestroyed()) tray.destroy()
      } catch {
        /* ignore */
      }
    }
    this.restoreDockSync()
    this.prefs.setTrayAvailable(false)
  }

  private restoreDockSync(): void {
    if (this.platform !== 'darwin' || !this.dock || !this.dockHidden) return
    this.dockHidden = false
    try {
      void Promise.resolve(this.dock.show()).catch(() => undefined)
    } catch {
      /* dock unavailable */
    }
  }

  private safeReadLoginSettings(): LoginItemReadSettings | null {
    if (typeof this.readLogin !== 'function') return null
    try {
      return this.readLogin() ?? null
    } catch {
      return null
    }
  }
}
