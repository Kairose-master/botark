import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LoginItemQueryOptions, LoginItemReadSettings, LoginItemWriteSettings } from './trayLogic'
import { loadTrayPreferences, saveTrayPreferences, TrayPreferencesStore } from './trayPrefs'
import { defaultTrayPreferences } from '@shared/tray'

let dir = ''
let file = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botark-tray-prefs-'))
  file = join(dir, 'tray.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('tray preference persistence', () => {
  it('returns safe defaults when no file exists', () => {
    expect(loadTrayPreferences(file)).toEqual(defaultTrayPreferences())
  })

  it('writes atomically with mode 0600 and round-trips values', () => {
    saveTrayPreferences(file, {
      ...defaultTrayPreferences(),
      minimizeToTrayOnClose: true,
      launchAtLogin: true,
      startMinimizedToTray: true
    })
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(dir)).toEqual(['tray.json'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      version: 1,
      minimizeToTrayOnClose: true,
      launchAtLogin: true,
      startMinimizedToTray: true,
      hideDockIconInTray: false
    })
    expect(loadTrayPreferences(file)).toEqual({
      version: 1,
      minimizeToTrayOnClose: true,
      launchAtLogin: true,
      startMinimizedToTray: true,
      hideDockIconInTray: false
    })
  })

  it('falls back safely on corrupt JSON and moves the bad file aside', () => {
    writeFileSync(file, '{not valid json', 'utf8')
    expect(loadTrayPreferences(file)).toEqual(defaultTrayPreferences())
    expect(readdirSync(dir).some((name) => name.startsWith('tray.json.corrupt-'))).toBe(true)
  })

  it('ignores wrong-typed fields and unknown keys on load', () => {
    writeFileSync(
      file,
      JSON.stringify({ minimizeToTrayOnClose: 'yes', launchAtLogin: 'on', startMinimizedToTray: true, extra: 1 }),
      'utf8'
    )
    expect(loadTrayPreferences(file)).toEqual({
      ...defaultTrayPreferences(),
      startMinimizedToTray: true
    })
  })
})

describe('TrayPreferencesStore', () => {
  function createStore(opts: {
    platform?: NodeJS.Platform
    isPackaged?: boolean
    os?: LoginItemReadSettings
    env?: Record<string, string | undefined>
    onQuery?: (query: LoginItemQueryOptions | undefined) => void
    setLogin?: (settings: LoginItemWriteSettings) => void
  } = {}) {
    const writes: LoginItemWriteSettings[] = []
    let osState: LoginItemReadSettings = opts.os ?? { openAtLogin: false }
    const store = new TrayPreferencesStore({
      filePath: file,
      platform: opts.platform ?? 'darwin',
      isPackaged: opts.isPackaged ?? true,
      execPath: '/Applications/BotArk.app/Contents/MacOS/BotArk',
      ...(opts.env ? { env: opts.env } : {}),
      getLoginItemSettings: (query) => {
        opts.onQuery?.(query)
        return osState
      },
      setLoginItemSettings:
        opts.setLogin ??
        ((settings) => {
          writes.push(settings)
          osState = { ...osState, openAtLogin: settings.openAtLogin }
        })
    })
    return { store, writes }
  }

  it('defaults minimizeToTrayOnClose to false for existing users and persists toggles at 0600', () => {
    const { store } = createStore()
    expect(store.getState()).toMatchObject({
      trayAvailable: false,
      minimizeToTrayOnClose: false,
      startMinimizedToTray: false,
      windowHiddenToTray: false
    })
    const view = store.setMinimizeToTrayOnClose(true)
    expect(view.state.minimizeToTrayOnClose).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    const { store: reloaded } = createStore()
    expect(reloaded.getState().minimizeToTrayOnClose).toBe(true)
  })

  it('reflects current OS login-item state on first read without persisting it', () => {
    const { store } = createStore({ os: { openAtLogin: true } })
    expect(store.getState()).toMatchObject({
      launchAtLogin: true,
      launchAtLoginSupported: true
    })
    expect(readdirSync(dir)).toEqual([])

    const { store: offStore } = createStore({ os: { openAtLogin: false } })
    expect(offStore.getState().launchAtLogin).toBe(false)
  })

  it('applies login-item writes and reconciles start-minimized changes while enabled', () => {
    const { store, writes } = createStore({ platform: 'win32' })
    const enabled = store.setLaunchAtLogin(true)
    expect(enabled.error).toBeUndefined()
    expect(enabled.state.launchAtLogin).toBe(true)
    expect(writes).toEqual([
      { openAtLogin: true, path: '/Applications/BotArk.app/Contents/MacOS/BotArk', args: [] }
    ])

    const minimized = store.setStartMinimizedToTray(true)
    expect(minimized.state.startMinimizedToTray).toBe(true)
    expect(writes[writes.length - 1]).toEqual({
      openAtLogin: true,
      path: '/Applications/BotArk.app/Contents/MacOS/BotArk',
      args: ['--hidden']
    })

    // Once stored, the user's choice wins over a diverging OS read.
    const { store: reloaded } = createStore({ platform: 'win32', os: { openAtLogin: false } })
    expect(reloaded.getState().launchAtLogin).toBe(true)
    expect(reloaded.getState().startMinimizedToTray).toBe(true)
  })

  it('does not touch OS login items when toggling start-minimized while launch-at-login is off', () => {
    const { store, writes } = createStore({ platform: 'darwin' })
    store.setStartMinimizedToTray(true)
    expect(writes).toEqual([])
  })

  it('reports unsupported launch-at-login on Linux and unpackaged dev builds without calling the OS', () => {
    const setLogin = vi.fn()
    const { store: linux } = createStore({ platform: 'linux', setLogin })
    expect(linux.getState()).toMatchObject({
      launchAtLogin: false,
      launchAtLoginSupported: false,
      launchAtLoginUnsupportedReason: 'linux'
    })
    const view = linux.setLaunchAtLogin(true)
    expect(view.state.launchAtLogin).toBe(false)
    expect(view.error).toContain('linux')
    expect(setLogin).not.toHaveBeenCalled()

    const { store: dev } = createStore({ platform: 'darwin', isPackaged: false, os: { openAtLogin: true }, setLogin })
    expect(dev.getState()).toMatchObject({
      launchAtLogin: false,
      launchAtLoginSupported: false,
      launchAtLoginUnsupportedReason: 'unpackaged'
    })
    expect(dev.setLaunchAtLogin(true).error).toContain('unpackaged')
    expect(setLogin).not.toHaveBeenCalled()
  })

  it('does not persist launchAtLogin when the OS login-item write throws (#324 review)', () => {
    let shouldThrow = true
    const { store } = createStore({
      platform: 'win32',
      setLogin: () => {
        if (shouldThrow) throw new Error('registry denied')
      }
    })
    const failed = store.setLaunchAtLogin(true)
    expect(failed.error).toBe('registry denied')
    expect(failed.state.launchAtLogin).toBe(false)
    expect(failed.state.launchAtLoginUnsupportedReason).toBeUndefined()
    // Nothing was written to disk, so a reload still reflects the real OS state (off).
    expect(readdirSync(dir)).toEqual([])

    // Once the OS accepts the write, the preference persists as enabled.
    shouldThrow = false
    expect(store.setLaunchAtLogin(true).state.launchAtLogin).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8')).launchAtLogin).toBe(true)

    // A failing disable keeps the stored enabled value instead of falsely persisting false.
    shouldThrow = true
    const failedOff = store.setLaunchAtLogin(false)
    expect(failedOff.error).toBe('registry denied')
    expect(failedOff.state.launchAtLogin).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8')).launchAtLogin).toBe(true)

    // Same rule for the start-minimized sub-option while launch-at-login is enabled.
    const failedMin = store.setStartMinimizedToTray(true)
    expect(failedMin.error).toBe('registry denied')
    expect(failedMin.state.startMinimizedToTray).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8')).startMinimizedToTray).toBe(false)
  })

  it('surfaces macOS requires-approval status so Settings can prompt the user', () => {
    const { store } = createStore({
      platform: 'darwin',
      os: { openAtLogin: true, status: 'requires-approval' }
    })
    expect(store.getState()).toMatchObject({
      launchAtLogin: true,
      launchAtLoginSupported: true,
      launchAtLoginRequiresApproval: true
    })

    const { store: approved } = createStore({
      platform: 'darwin',
      os: { openAtLogin: true, status: 'enabled' }
    })
    expect(approved.getState().launchAtLoginRequiresApproval).toBeUndefined()
  })

  it('queries Windows login items with the registered --hidden args and trusts executableWillLaunchAtLogin', () => {
    const queries: Array<LoginItemQueryOptions | undefined> = []
    const { store } = createStore({
      platform: 'win32',
      os: { openAtLogin: false, executableWillLaunchAtLogin: true },
      onQuery: (query) => queries.push(query)
    })
    // Registered with --hidden, so openAtLogin reads false under default args while the app IS registered.
    expect(store.getState().launchAtLogin).toBe(true)
    expect(queries[0]).toEqual({ path: '/Applications/BotArk.app/Contents/MacOS/BotArk', args: [] })

    store.setStartMinimizedToTray(true)
    expect(queries[queries.length - 1]).toEqual({
      path: '/Applications/BotArk.app/Contents/MacOS/BotArk',
      args: ['--hidden']
    })
  })

  it('registers PORTABLE_EXECUTABLE_FILE on Windows Portable and disables launch-at-login when only the dir is known', () => {
    const portable = createStore({
      platform: 'win32',
      env: {
        PORTABLE_EXECUTABLE_DIR: 'D:\\Tools',
        PORTABLE_EXECUTABLE_FILE: 'D:\\Tools\\BotArk-Portable.exe'
      }
    })
    expect(portable.store.getState().launchAtLoginSupported).toBe(true)
    portable.store.setLaunchAtLogin(true)
    expect(portable.writes[0]).toEqual({
      openAtLogin: true,
      path: 'D:\\Tools\\BotArk-Portable.exe',
      args: []
    })

    const dirOnly = createStore({
      platform: 'win32',
      env: { PORTABLE_EXECUTABLE_DIR: 'D:\\Tools' }
    })
    expect(dirOnly.store.getState()).toMatchObject({
      launchAtLogin: false,
      launchAtLoginSupported: false,
      launchAtLoginUnsupportedReason: 'portable'
    })
    expect(dirOnly.store.setLaunchAtLogin(true).error).toContain('portable')
    expect(dirOnly.writes).toEqual([])
  })

  it('broadcasts state changes when tray availability or window visibility changes', () => {
    const onChange = vi.fn()
    const store = new TrayPreferencesStore({
      filePath: file,
      platform: 'darwin',
      isPackaged: true,
      onChange
    })
    store.setTrayAvailable(true)
    store.setWindowHiddenToTray(true)
    expect(store.getState().windowHiddenToTray).toBe(true)
    // Losing the tray clears the hidden flag so the UI never claims a stranded window.
    store.setTrayAvailable(false)
    expect(store.getState().windowHiddenToTray).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(3)
  })
})
