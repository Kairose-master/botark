import type { LaunchAtLoginUnsupportedReason } from '@shared/tray'

export const HIDDEN_LAUNCH_ARG = '--hidden'

export type CloseAction = 'allow-close' | 'hide-to-dock' | 'hide-to-tray'

export interface CloseDecisionInput {
  platform: NodeJS.Platform | string
  isQuitting: boolean
  minimizeToTrayOnClose: boolean
  trayAlive: boolean
}

/**
 * Decide what closing the main window should do:
 * - Explicit quit (`isQuitting`) always closes so `Cmd+Q` / tray Quit / OS shutdown never get trapped.
 * - With minimize-to-tray enabled and a live tray, hide to the tray on every platform.
 * - Otherwise keep the existing macOS hide-to-Dock behavior, and let Windows/Linux close (and quit).
 *   A failed tray creation therefore degrades safely instead of stranding the window.
 */
export function decideCloseAction(input: CloseDecisionInput): CloseAction {
  if (input.isQuitting) return 'allow-close'
  if (input.minimizeToTrayOnClose && input.trayAlive) return 'hide-to-tray'
  if (input.platform === 'darwin') return 'hide-to-dock'
  return 'allow-close'
}

export type LoginEnv = Readonly<Record<string, string | undefined>>

export interface LaunchAtLoginSupport {
  supported: boolean
  reason?: LaunchAtLoginUnsupportedReason
}

function isWindowsPortableWithoutFile(env: LoginEnv | undefined): boolean {
  if (!env) return false
  const dir = env['PORTABLE_EXECUTABLE_DIR']?.trim()
  const file = env['PORTABLE_EXECUTABLE_FILE']?.trim()
  return Boolean(dir) && !file
}

/**
 * Login items are supported on packaged macOS and Windows builds only.
 * Windows Portable builds unpack into an ephemeral `%TEMP%` directory, so they
 * are only supported when `PORTABLE_EXECUTABLE_FILE` points at the real `.exe`.
 */
export function getLaunchAtLoginSupport(input: {
  platform: NodeJS.Platform | string
  isPackaged: boolean
  env?: LoginEnv
}): LaunchAtLoginSupport {
  if (input.platform === 'linux') return { supported: false, reason: 'linux' }
  if (input.platform !== 'darwin' && input.platform !== 'win32') {
    return { supported: false, reason: 'unsupported-platform' }
  }
  if (!input.isPackaged) return { supported: false, reason: 'unpackaged' }
  if (input.platform === 'win32' && isWindowsPortableWithoutFile(input.env)) {
    return { supported: false, reason: 'portable' }
  }
  return { supported: true }
}

/**
 * Resolve the stable executable path to register in the Windows Run key.
 * Prefers electron-builder's `PORTABLE_EXECUTABLE_FILE` over the ephemeral `%TEMP%` `process.execPath`.
 */
export function resolveLoginItemExecPath(input: {
  platform: NodeJS.Platform | string
  execPath?: string
  env?: LoginEnv
}): string | undefined {
  if (input.platform === 'win32') {
    const portableFile = input.env?.['PORTABLE_EXECUTABLE_FILE']?.trim()
    if (portableFile) return portableFile
    if (isWindowsPortableWithoutFile(input.env)) return undefined
  }
  return input.execPath
}

export interface LoginItemWriteSettings {
  openAtLogin: boolean
  path?: string
  args?: string[]
}

export interface LoginItemQueryOptions {
  path?: string
  args?: string[]
}

export type MacLoginItemStatus = 'not-registered' | 'enabled' | 'requires-approval' | 'not-found'

export interface LoginItemReadSettings {
  openAtLogin?: boolean
  wasOpenedAtLogin?: boolean
  executableWillLaunchAtLogin?: boolean
  status?: MacLoginItemStatus
}

export function buildLoginItemSettings(input: {
  platform: NodeJS.Platform | string
  isPackaged: boolean
  enabled: boolean
  startMinimizedToTray: boolean
  execPath?: string
  env?: LoginEnv
}): LoginItemWriteSettings | null {
  if (!getLaunchAtLoginSupport(input).supported) return null
  const hidden = input.enabled && input.startMinimizedToTray
  if (input.platform === 'darwin') {
    return { openAtLogin: input.enabled }
  }
  const path = resolveLoginItemExecPath(input)
  if (!path) return null
  return {
    openAtLogin: input.enabled,
    path,
    args: hidden ? [HIDDEN_LAUNCH_ARG] : []
  }
}

export interface LoginLaunchContext {
  launchedAtLogin: boolean
  hiddenSignal: boolean
}

/** Detect a login-item launch from macOS `wasOpenedAtLogin` or the Windows `--hidden` argument. */
export function parseLoginLaunchContext(input: {
  platform: NodeJS.Platform | string
  argv: readonly string[] | undefined
  loginItemSettings?: LoginItemReadSettings | null
}): LoginLaunchContext {
  const argv = Array.isArray(input.argv) ? input.argv : []
  const hasHiddenArg = argv.some((arg) => arg === HIDDEN_LAUNCH_ARG)
  const macLoginLaunch = input.platform === 'darwin' && input.loginItemSettings?.wasOpenedAtLogin === true
  return {
    launchedAtLogin: macLoginLaunch || hasHiddenArg,
    hiddenSignal: hasHiddenArg || macLoginLaunch
  }
}

/** Start hidden only when the sub-option is on, the tray is alive, and this process was launched at login. */
export function shouldStartHidden(input: {
  startMinimizedToTray: boolean
  trayAlive: boolean
  platform: NodeJS.Platform | string
  argv: readonly string[] | undefined
  loginItemSettings?: LoginItemReadSettings | null
}): boolean {
  if (!input.startMinimizedToTray || !input.trayAlive) return false
  return parseLoginLaunchContext(input).launchedAtLogin
}

/**
 * First read (no stored preference) reflects the OS login-item state; once the
 * user has chosen a value in BotArk, that stored choice wins. Unsupported
 * platforms always report `false`.
 */
export function reconcileLaunchAtLogin(input: {
  stored: boolean | undefined
  supported: boolean
  osOpenAtLogin: boolean | undefined
}): boolean {
  if (!input.supported) return false
  if (typeof input.stored === 'boolean') return input.stored
  return input.osOpenAtLogin === true
}

/**
 * On Windows, `openAtLogin` compares against the queried `args`, so a login item
 * registered with `--hidden` can read back `false`; `executableWillLaunchAtLogin`
 * ignores `args` and reflects whether the executable is registered at all.
 */
export function readOsOpenAtLogin(
  settings: LoginItemReadSettings | null | undefined,
  platform: NodeJS.Platform | string
): boolean | undefined {
  if (!settings) return undefined
  if (platform === 'win32' && typeof settings.executableWillLaunchAtLogin === 'boolean') {
    return settings.executableWillLaunchAtLogin
  }
  if (typeof settings.openAtLogin === 'boolean') return settings.openAtLogin
  return undefined
}
