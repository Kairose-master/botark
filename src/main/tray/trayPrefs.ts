import { join } from 'node:path'
import { app } from 'electron'
import {
  defaultTrayPreferences,
  normalizeTrayPreferences,
  toStoredTrayPreferences,
  type TrayPreferences,
  type TrayStateView,
  type TrayView
} from '@shared/tray'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import {
  buildLoginItemSettings,
  getLaunchAtLoginSupport,
  HIDDEN_LAUNCH_ARG,
  readOsOpenAtLogin,
  reconcileLaunchAtLogin,
  resolveLoginItemExecPath,
  type LaunchAtLoginSupport,
  type LoginEnv,
  type LoginItemQueryOptions,
  type LoginItemReadSettings,
  type LoginItemWriteSettings
} from './trayLogic'

export const TRAY_PREFS_FILE = 'tray.json'

export function defaultTrayPrefsPath(userDataDir?: string): string {
  const dir = userDataDir ?? app.getPath('userData')
  return join(dir, TRAY_PREFS_FILE)
}

function isPlainObject(raw: unknown): boolean {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

/** Load preferences; corrupt or wrong-shaped files fall back to safe defaults. */
export function loadTrayPreferences(filePath: string): TrayPreferences {
  try {
    const raw = readJsonFile<Record<string, unknown>>(filePath, {}, isPlainObject)
    return normalizeTrayPreferences(raw)
  } catch (error) {
    console.warn('[tray] could not read preferences', error instanceof Error ? error.message : error)
    return defaultTrayPreferences()
  }
}

/** Atomic temp-file + rename write with mode `0600`. */
export function saveTrayPreferences(filePath: string, prefs: TrayPreferences): void {
  writeJsonAtomic(filePath, toStoredTrayPreferences(prefs), 0o600)
}

export interface TrayPreferencesStoreOptions {
  filePath: string
  platform: NodeJS.Platform | string
  isPackaged: boolean
  execPath?: string
  env?: LoginEnv
  getLoginItemSettings?: (query?: LoginItemQueryOptions) => LoginItemReadSettings | null | undefined
  setLoginItemSettings?: (settings: LoginItemWriteSettings) => void
  onChange?: (state: TrayStateView) => void
}

export class TrayPreferencesStore {
  private readonly filePath: string
  private readonly platform: NodeJS.Platform | string
  private readonly isPackaged: boolean
  private readonly execPath?: string
  private readonly env?: LoginEnv
  private readonly readOsLogin?: (query?: LoginItemQueryOptions) => LoginItemReadSettings | null | undefined
  private readonly writeOsLogin?: (settings: LoginItemWriteSettings) => void
  private readonly onChange?: (state: TrayStateView) => void

  private prefs: TrayPreferences
  private trayAvailable = false
  private windowHiddenToTray = false

  constructor(options: TrayPreferencesStoreOptions) {
    this.filePath = options.filePath
    this.platform = options.platform
    this.isPackaged = options.isPackaged
    if (options.execPath !== undefined) this.execPath = options.execPath
    if (options.env !== undefined) this.env = options.env
    this.readOsLogin = options.getLoginItemSettings
    this.writeOsLogin = options.setLoginItemSettings
    this.onChange = options.onChange
    this.prefs = loadTrayPreferences(this.filePath)
  }

  getPreferences(): Readonly<TrayPreferences> {
    return { ...this.prefs }
  }

  isTrayAvailable(): boolean {
    return this.trayAvailable
  }

  isWindowHiddenToTray(): boolean {
    return this.windowHiddenToTray
  }

  setTrayAvailable(alive: boolean): void {
    if (this.trayAvailable === alive) return
    this.trayAvailable = alive
    if (!alive && this.windowHiddenToTray) this.windowHiddenToTray = false
    this.emitChange()
  }

  setWindowHiddenToTray(hidden: boolean): void {
    if (this.windowHiddenToTray === hidden) return
    this.windowHiddenToTray = hidden
    this.emitChange()
  }

  getState(): TrayStateView {
    const support = this.loginSupport()
    const osSettings = support.supported ? this.safeReadOsSettings() : undefined
    const launchAtLogin = reconcileLaunchAtLogin({
      stored: this.prefs.launchAtLogin,
      supported: support.supported,
      osOpenAtLogin: readOsOpenAtLogin(osSettings, this.platform)
    })
    return {
      trayAvailable: this.trayAvailable,
      minimizeToTrayOnClose: this.prefs.minimizeToTrayOnClose,
      launchAtLogin,
      launchAtLoginSupported: support.supported,
      ...(support.reason ? { launchAtLoginUnsupportedReason: support.reason } : {}),
      ...(support.supported && osSettings?.status === 'requires-approval'
        ? { launchAtLoginRequiresApproval: true }
        : {}),
      startMinimizedToTray: this.prefs.startMinimizedToTray,
      hideDockIconInTray: this.prefs.hideDockIconInTray,
      windowHiddenToTray: this.windowHiddenToTray,
      platform: String(this.platform)
    }
  }

  setMinimizeToTrayOnClose(enabled: boolean): TrayView {
    const next = enabled === true
    if (this.prefs.minimizeToTrayOnClose !== next) {
      this.prefs = { ...this.prefs, minimizeToTrayOnClose: next }
      this.persist()
      this.emitChange()
    }
    return { state: this.getState() }
  }

  setHideDockIconInTray(enabled: boolean): TrayView {
    const next = enabled === true
    if (this.prefs.hideDockIconInTray !== next) {
      this.prefs = { ...this.prefs, hideDockIconInTray: next }
      this.persist()
      this.emitChange()
    }
    return { state: this.getState() }
  }

  setLaunchAtLogin(enabled: boolean): TrayView {
    const support = this.loginSupport()
    if (!support.supported) {
      return { state: this.getState(), error: `Launch at login is unsupported (${support.reason ?? 'unsupported'})` }
    }
    const next = enabled === true
    const error = this.applyOsLoginItem(next, this.prefs.startMinimizedToTray)
    if (error) {
      // Keep the previous preference untouched so the toggle reflects the real OS state.
      return { state: this.getState(), error }
    }
    this.prefs = { ...this.prefs, launchAtLogin: next }
    this.persist()
    this.emitChange()
    return { state: this.getState() }
  }

  setStartMinimizedToTray(enabled: boolean): TrayView {
    const next = enabled === true
    if (this.prefs.startMinimizedToTray === next) return { state: this.getState() }
    const support = this.loginSupport()
    let error: string | undefined
    if (support.supported && this.getState().launchAtLogin) {
      error = this.applyOsLoginItem(true, next)
      if (error) return { state: this.getState(), error }
    }
    this.prefs = { ...this.prefs, startMinimizedToTray: next }
    this.persist()
    this.emitChange()
    return { state: this.getState() }
  }

  private loginSupport(): LaunchAtLoginSupport {
    return getLaunchAtLoginSupport({
      platform: this.platform,
      isPackaged: this.isPackaged,
      ...(this.env ? { env: this.env } : {})
    })
  }

  private applyOsLoginItem(enabled: boolean, startMinimized: boolean): string | undefined {
    const settings = buildLoginItemSettings({
      platform: this.platform,
      isPackaged: this.isPackaged,
      enabled,
      startMinimizedToTray: startMinimized,
      ...(this.execPath ? { execPath: this.execPath } : {}),
      ...(this.env ? { env: this.env } : {})
    })
    if (!settings || typeof this.writeOsLogin !== 'function') {
      return 'Launch at login is unavailable'
    }
    try {
      this.writeOsLogin(settings)
      return undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn('[tray] setLoginItemSettings failed', message)
      return message
    }
  }

  /** Query Windows with the same path/args we register so `openAtLogin` is accurate with `--hidden`. */
  private safeReadOsSettings(): LoginItemReadSettings | undefined {
    if (typeof this.readOsLogin !== 'function') return undefined
    try {
      const path = resolveLoginItemExecPath({
        platform: this.platform,
        ...(this.execPath ? { execPath: this.execPath } : {}),
        ...(this.env ? { env: this.env } : {})
      })
      const query: LoginItemQueryOptions | undefined =
        this.platform === 'win32'
          ? {
              ...(path ? { path } : {}),
              args: this.prefs.startMinimizedToTray ? [HIDDEN_LAUNCH_ARG] : []
            }
          : undefined
      return this.readOsLogin(query) ?? undefined
    } catch {
      return undefined
    }
  }

  private persist(): void {
    try {
      saveTrayPreferences(this.filePath, this.prefs)
    } catch (error) {
      console.warn('[tray] persist failed', error instanceof Error ? error.message : error)
    }
  }

  private emitChange(): void {
    try {
      this.onChange?.(this.getState())
    } catch {
      /* state broadcast is best effort */
    }
  }
}
