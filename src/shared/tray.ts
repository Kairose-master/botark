export const TRAY_CHANNEL = 'botark:tray'
export const TRAY_STATE_CHANGED_CHANNEL = 'botark:tray:state-changed'
export const TRAY_STATUS_CHANNEL = 'botark:tray:status'
export const TRAY_OPEN_DECISION_INBOX_CHANNEL = 'botark:tray:open-decision-inbox'
export const TRAY_DECISION_INBOX_READY_CHANNEL = 'botark:tray:decision-inbox-ready'

export const TRAY_PREFS_VERSION = 1 as const
export const TRAY_DECISION_BADGE_MAX = 999

export type LaunchAtLoginUnsupportedReason = 'linux' | 'unsupported-platform' | 'unpackaged' | 'portable'

/**
 * Persisted background-residence preferences (`tray.json`, mode `0600`).
 *
 * `launchAtLogin` stays omitted until the user changes it in BotArk so the
 * first read can reflect the current OS login-item state instead of forcing
 * `false` on users who already enabled it elsewhere.
 */
export interface StoredTrayPreferences {
  version: typeof TRAY_PREFS_VERSION
  minimizeToTrayOnClose: boolean
  launchAtLogin?: boolean
  startMinimizedToTray: boolean
  hideDockIconInTray: boolean
}

export interface TrayPreferences {
  version: typeof TRAY_PREFS_VERSION
  minimizeToTrayOnClose: boolean
  launchAtLogin: boolean | undefined
  startMinimizedToTray: boolean
  hideDockIconInTray: boolean
}

export interface TrayStateView {
  /** True when a Tray instance is alive and close-to-tray can safely hide the window. */
  trayAvailable: boolean
  minimizeToTrayOnClose: boolean
  launchAtLogin: boolean
  launchAtLoginSupported: boolean
  launchAtLoginUnsupportedReason?: LaunchAtLoginUnsupportedReason
  /** macOS 13+ registered the login item but the user still must approve it in System Settings. */
  launchAtLoginRequiresApproval?: boolean
  startMinimizedToTray: boolean
  hideDockIconInTray: boolean
  windowHiddenToTray: boolean
  platform: string
}

export interface TrayServiceStates {
  dispatchMcp: boolean
  scheduler: boolean
  mobileSync: boolean
  peerSync: boolean
}

export interface TrayStatusReport {
  services?: Partial<TrayServiceStates>
  pendingDecisionCount?: number
}

export interface TrayView {
  state: TrayStateView
  error?: string
}

export type TrayRequest =
  | { op: 'getState' }
  | { op: 'setMinimizeToTrayOnClose'; enabled: boolean }
  | { op: 'setLaunchAtLogin'; enabled: boolean }
  | { op: 'setStartMinimizedToTray'; enabled: boolean }
  | { op: 'setHideDockIconInTray'; enabled: boolean }

export interface TrayBridge {
  request(request: TrayRequest): Promise<TrayView>
  reportStatus(status: TrayStatusReport): void
  onStateChanged?(listener: (state: TrayStateView) => void): () => void
  onOpenDecisionInbox?(listener: () => void): () => void
}

export function defaultTrayPreferences(): TrayPreferences {
  return {
    version: TRAY_PREFS_VERSION,
    minimizeToTrayOnClose: false,
    launchAtLogin: undefined,
    startMinimizedToTray: false,
    hideDockIconInTray: false
  }
}

/** Unknown keys, wrong types, arrays, and nulls all fall back to safe defaults. */
export function normalizeTrayPreferences(raw: unknown): TrayPreferences {
  const base = defaultTrayPreferences()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const record = raw as Record<string, unknown>
  return {
    version: TRAY_PREFS_VERSION,
    minimizeToTrayOnClose:
      typeof record['minimizeToTrayOnClose'] === 'boolean'
        ? record['minimizeToTrayOnClose']
        : base.minimizeToTrayOnClose,
    launchAtLogin: typeof record['launchAtLogin'] === 'boolean' ? record['launchAtLogin'] : undefined,
    startMinimizedToTray:
      typeof record['startMinimizedToTray'] === 'boolean'
        ? record['startMinimizedToTray']
        : base.startMinimizedToTray,
    hideDockIconInTray:
      typeof record['hideDockIconInTray'] === 'boolean'
        ? record['hideDockIconInTray']
        : base.hideDockIconInTray
  }
}

export function toStoredTrayPreferences(prefs: TrayPreferences): StoredTrayPreferences {
  return {
    version: TRAY_PREFS_VERSION,
    minimizeToTrayOnClose: prefs.minimizeToTrayOnClose === true,
    ...(typeof prefs.launchAtLogin === 'boolean' ? { launchAtLogin: prefs.launchAtLogin } : {}),
    startMinimizedToTray: prefs.startMinimizedToTray === true,
    hideDockIconInTray: prefs.hideDockIconInTray === true
  }
}

export function clampTrayDecisionCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.max(0, Math.min(TRAY_DECISION_BADGE_MAX, Math.trunc(raw)))
}

export function parseTrayRequest(raw: unknown): TrayRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { op: 'getState' }
  const record = raw as Record<string, unknown>
  switch (record['op']) {
    case 'setMinimizeToTrayOnClose':
      return { op: 'setMinimizeToTrayOnClose', enabled: record['enabled'] === true }
    case 'setLaunchAtLogin':
      return { op: 'setLaunchAtLogin', enabled: record['enabled'] === true }
    case 'setStartMinimizedToTray':
      return { op: 'setStartMinimizedToTray', enabled: record['enabled'] === true }
    case 'setHideDockIconInTray':
      return { op: 'setHideDockIconInTray', enabled: record['enabled'] === true }
    default:
      return { op: 'getState' }
  }
}

export function sanitizeTrayStatusReport(raw: unknown): TrayStatusReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const record = raw as Record<string, unknown>
  const out: TrayStatusReport = {}
  const rawServices = record['services']
  if (rawServices && typeof rawServices === 'object' && !Array.isArray(rawServices)) {
    const svc = rawServices as Record<string, unknown>
    const services: Partial<TrayServiceStates> = {}
    if (typeof svc['dispatchMcp'] === 'boolean') services.dispatchMcp = svc['dispatchMcp']
    if (typeof svc['scheduler'] === 'boolean') services.scheduler = svc['scheduler']
    if (typeof svc['mobileSync'] === 'boolean') services.mobileSync = svc['mobileSync']
    if (typeof svc['peerSync'] === 'boolean') services.peerSync = svc['peerSync']
    if (Object.keys(services).length > 0) out.services = services
  }
  if (typeof record['pendingDecisionCount'] === 'number' && Number.isFinite(record['pendingDecisionCount'])) {
    out.pendingDecisionCount = clampTrayDecisionCount(record['pendingDecisionCount'])
  }
  return out
}
