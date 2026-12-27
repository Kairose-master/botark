import { describe, expect, it } from 'vitest'
import {
  buildLoginItemSettings,
  decideCloseAction,
  getLaunchAtLoginSupport,
  HIDDEN_LAUNCH_ARG,
  parseLoginLaunchContext,
  readOsOpenAtLogin,
  reconcileLaunchAtLogin,
  resolveLoginItemExecPath,
  shouldStartHidden
} from './trayLogic'

describe('decideCloseAction', () => {
  it.each(['darwin', 'win32', 'linux'] as const)(
    'hides to tray on %s when enabled, tray is alive, and not quitting',
    (platform) => {
      expect(
        decideCloseAction({ platform, isQuitting: false, minimizeToTrayOnClose: true, trayAlive: true })
      ).toBe('hide-to-tray')
    }
  )

  it('keeps the existing close behavior when minimize-to-tray is disabled', () => {
    expect(
      decideCloseAction({ platform: 'win32', isQuitting: false, minimizeToTrayOnClose: false, trayAlive: true })
    ).toBe('allow-close')
    expect(
      decideCloseAction({ platform: 'linux', isQuitting: false, minimizeToTrayOnClose: false, trayAlive: true })
    ).toBe('allow-close')
    expect(
      decideCloseAction({ platform: 'darwin', isQuitting: false, minimizeToTrayOnClose: false, trayAlive: true })
    ).toBe('hide-to-dock')
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'always allows close during an explicit quit on %s',
    (platform) => {
      expect(
        decideCloseAction({ platform, isQuitting: true, minimizeToTrayOnClose: true, trayAlive: true })
      ).toBe('allow-close')
    }
  )

  it('falls back safely when tray creation failed so the window is never stranded', () => {
    expect(
      decideCloseAction({ platform: 'win32', isQuitting: false, minimizeToTrayOnClose: true, trayAlive: false })
    ).toBe('allow-close')
    expect(
      decideCloseAction({ platform: 'linux', isQuitting: false, minimizeToTrayOnClose: true, trayAlive: false })
    ).toBe('allow-close')
    expect(
      decideCloseAction({ platform: 'darwin', isQuitting: false, minimizeToTrayOnClose: true, trayAlive: false })
    ).toBe('hide-to-dock')
  })
})

describe('launch-at-login support and settings', () => {
  it('disables launch at login on Linux and unpackaged dev builds with a reason', () => {
    expect(getLaunchAtLoginSupport({ platform: 'linux', isPackaged: true })).toEqual({
      supported: false,
      reason: 'linux'
    })
    expect(getLaunchAtLoginSupport({ platform: 'darwin', isPackaged: false })).toEqual({
      supported: false,
      reason: 'unpackaged'
    })
    expect(getLaunchAtLoginSupport({ platform: 'win32', isPackaged: false })).toEqual({
      supported: false,
      reason: 'unpackaged'
    })
    expect(getLaunchAtLoginSupport({ platform: 'freebsd', isPackaged: true })).toEqual({
      supported: false,
      reason: 'unsupported-platform'
    })
    expect(getLaunchAtLoginSupport({ platform: 'darwin', isPackaged: true })).toEqual({ supported: true })
    expect(getLaunchAtLoginSupport({ platform: 'win32', isPackaged: true })).toEqual({ supported: true })
  })

  it('builds macOS and Windows --hidden login item settings without legacy openAsHidden', () => {
    const macEnabled = buildLoginItemSettings({
      platform: 'darwin',
      isPackaged: true,
      enabled: true,
      startMinimizedToTray: true
    })
    expect(macEnabled).toEqual({ openAtLogin: true })
    expect(macEnabled).not.toHaveProperty('openAsHidden')
    expect(
      buildLoginItemSettings({
        platform: 'darwin',
        isPackaged: true,
        enabled: false,
        startMinimizedToTray: true
      })
    ).toEqual({ openAtLogin: false })

    expect(
      buildLoginItemSettings({
        platform: 'win32',
        isPackaged: true,
        enabled: true,
        startMinimizedToTray: true,
        execPath: 'C:\\Program Files\\BotArk\\BotArk.exe'
      })
    ).toEqual({
      openAtLogin: true,
      path: 'C:\\Program Files\\BotArk\\BotArk.exe',
      args: [HIDDEN_LAUNCH_ARG]
    })
    expect(
      buildLoginItemSettings({
        platform: 'win32',
        isPackaged: true,
        enabled: true,
        startMinimizedToTray: false,
        execPath: 'C:\\BotArk.exe'
      })
    ).toEqual({ openAtLogin: true, path: 'C:\\BotArk.exe', args: [] })
  })

  it('returns null login settings on unsupported platforms', () => {
    expect(
      buildLoginItemSettings({ platform: 'linux', isPackaged: true, enabled: true, startMinimizedToTray: true })
    ).toBeNull()
    expect(
      buildLoginItemSettings({ platform: 'win32', isPackaged: false, enabled: true, startMinimizedToTray: false })
    ).toBeNull()
  })

  it('registers PORTABLE_EXECUTABLE_FILE instead of the ephemeral %TEMP% execPath on Windows Portable', () => {
    const portableEnv = {
      PORTABLE_EXECUTABLE_DIR: 'D:\\Tools',
      PORTABLE_EXECUTABLE_FILE: 'D:\\Tools\\BotArk-Portable-0.27.0-x64.exe'
    }
    expect(
      resolveLoginItemExecPath({
        platform: 'win32',
        execPath: 'C:\\Users\\me\\AppData\\Local\\Temp\\3Hf9\\BotArk.exe',
        env: portableEnv
      })
    ).toBe('D:\\Tools\\BotArk-Portable-0.27.0-x64.exe')
    expect(getLaunchAtLoginSupport({ platform: 'win32', isPackaged: true, env: portableEnv })).toEqual({
      supported: true
    })
    expect(
      buildLoginItemSettings({
        platform: 'win32',
        isPackaged: true,
        enabled: true,
        startMinimizedToTray: true,
        execPath: 'C:\\Users\\me\\AppData\\Local\\Temp\\3Hf9\\BotArk.exe',
        env: portableEnv
      })
    ).toEqual({
      openAtLogin: true,
      path: 'D:\\Tools\\BotArk-Portable-0.27.0-x64.exe',
      args: [HIDDEN_LAUNCH_ARG]
    })
  })

  it('reports launch-at-login unsupported when only PORTABLE_EXECUTABLE_DIR is set', () => {
    const dirOnly = { PORTABLE_EXECUTABLE_DIR: 'D:\\Tools' }
    expect(getLaunchAtLoginSupport({ platform: 'win32', isPackaged: true, env: dirOnly })).toEqual({
      supported: false,
      reason: 'portable'
    })
    expect(
      resolveLoginItemExecPath({ platform: 'win32', execPath: 'C:\\Temp\\BotArk.exe', env: dirOnly })
    ).toBeUndefined()
    expect(
      buildLoginItemSettings({
        platform: 'win32',
        isPackaged: true,
        enabled: true,
        startMinimizedToTray: false,
        execPath: 'C:\\Temp\\BotArk.exe',
        env: dirOnly
      })
    ).toBeNull()
    // Non-Windows platforms ignore portable env vars.
    expect(getLaunchAtLoginSupport({ platform: 'darwin', isPackaged: true, env: dirOnly })).toEqual({
      supported: true
    })
  })
})

describe('login launch detection and start-hidden decision', () => {
  it('detects Windows --hidden argv and macOS login-item launches', () => {
    expect(
      parseLoginLaunchContext({ platform: 'win32', argv: ['BotArk.exe', HIDDEN_LAUNCH_ARG] })
    ).toEqual({ launchedAtLogin: true, hiddenSignal: true })
    expect(
      parseLoginLaunchContext({ platform: 'win32', argv: ['BotArk.exe'] })
    ).toEqual({ launchedAtLogin: false, hiddenSignal: false })
    expect(
      parseLoginLaunchContext({
        platform: 'darwin',
        argv: ['BotArk'],
        loginItemSettings: { wasOpenedAtLogin: true }
      })
    ).toEqual({ launchedAtLogin: true, hiddenSignal: true })
    expect(
      parseLoginLaunchContext({
        platform: 'darwin',
        argv: ['BotArk'],
        loginItemSettings: { wasOpenedAtLogin: false }
      })
    ).toEqual({ launchedAtLogin: false, hiddenSignal: false })
  })

  it('starts hidden only when enabled, tray is alive, and launched at login', () => {
    const loginArgv = ['BotArk.exe', HIDDEN_LAUNCH_ARG]
    expect(
      shouldStartHidden({ startMinimizedToTray: true, trayAlive: true, platform: 'win32', argv: loginArgv })
    ).toBe(true)
    expect(
      shouldStartHidden({
        startMinimizedToTray: true,
        trayAlive: true,
        platform: 'darwin',
        argv: ['BotArk'],
        loginItemSettings: { wasOpenedAtLogin: true }
      })
    ).toBe(true)
    // Manual launch with the sub-option on still shows the window.
    expect(
      shouldStartHidden({
        startMinimizedToTray: true,
        trayAlive: true,
        platform: 'darwin',
        argv: ['BotArk'],
        loginItemSettings: { wasOpenedAtLogin: false }
      })
    ).toBe(false)
    expect(
      shouldStartHidden({ startMinimizedToTray: false, trayAlive: true, platform: 'win32', argv: loginArgv })
    ).toBe(false)
    expect(
      shouldStartHidden({ startMinimizedToTray: true, trayAlive: false, platform: 'win32', argv: loginArgv })
    ).toBe(false)
  })
})

describe('reconcileLaunchAtLogin', () => {
  it('reflects OS state on first read, honors stored choice afterwards, and stays false when unsupported', () => {
    expect(reconcileLaunchAtLogin({ stored: undefined, supported: true, osOpenAtLogin: true })).toBe(true)
    expect(reconcileLaunchAtLogin({ stored: undefined, supported: true, osOpenAtLogin: false })).toBe(false)
    expect(reconcileLaunchAtLogin({ stored: undefined, supported: true, osOpenAtLogin: undefined })).toBe(false)
    expect(reconcileLaunchAtLogin({ stored: false, supported: true, osOpenAtLogin: true })).toBe(false)
    expect(reconcileLaunchAtLogin({ stored: true, supported: true, osOpenAtLogin: false })).toBe(true)
    expect(reconcileLaunchAtLogin({ stored: true, supported: false, osOpenAtLogin: true })).toBe(false)
  })

  it('prefers Windows executableWillLaunchAtLogin so a --hidden registration still reads as enabled', () => {
    expect(readOsOpenAtLogin({ executableWillLaunchAtLogin: true }, 'win32')).toBe(true)
    // openAtLogin is false when queried with mismatched args; executableWillLaunchAtLogin ignores args.
    expect(readOsOpenAtLogin({ openAtLogin: false, executableWillLaunchAtLogin: true }, 'win32')).toBe(true)
    expect(readOsOpenAtLogin({ openAtLogin: true, executableWillLaunchAtLogin: false }, 'win32')).toBe(false)
    expect(readOsOpenAtLogin({ openAtLogin: true }, 'win32')).toBe(true)
    expect(readOsOpenAtLogin({ openAtLogin: true, executableWillLaunchAtLogin: false }, 'darwin')).toBe(true)
    expect(readOsOpenAtLogin(null, 'darwin')).toBeUndefined()
  })
})
