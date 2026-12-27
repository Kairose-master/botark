/**
 * Persisted Mobile Sync preferences (`mobile-sync-enabled.json`, mode `0600`).
 *
 * - Fresh install (no file): `bindMode` defaults to `'tailscale-localhost'`
 *   when a Tailscale interface is present, otherwise `'all'` so plain-LAN
 *   pairing works out of the box.
 * - Upgrade (file from an older build with no `bindMode` key): preserves
 *   `'all'` so already-paired LAN devices keep working, and sets
 *   `recommendTailscaleBind` so Settings shows a one-time switch hint. Start /
 *   Stop keep `bindMode` omitted in that state so the hint survives restarts
 *   until the user explicitly picks a mode via `setBindMode`.
 * - Corrupt JSON or an unknown `bindMode` value: falls back to the safe
 *   host-detected default (`'tailscale-localhost'` when Tailscale exists,
 *   otherwise `'all'`).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMobileSyncBindMode, type MobileSyncBindMode } from '@shared/mobileSync'
import { writeJsonAtomic } from '../jsonFile'
import { defaultBindModeForHost } from './mobileSyncBindPolicy'

export const MOBILE_SYNC_ENABLED_FILE = 'mobile-sync-enabled.json'

export interface MobileSyncPrefs {
  enabled: boolean
  bindMode: MobileSyncBindMode
  recommendTailscaleBind: boolean
}

export function defaultMobileSyncEnabledPath(userDataDir: string): string {
  return join(userDataDir, MOBILE_SYNC_ENABLED_FILE)
}

export function readMobileSyncPrefs(
  filePath: string,
  detectDefaultMode: () => MobileSyncBindMode = defaultBindModeForHost
): MobileSyncPrefs {
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return { enabled: false, bindMode: detectDefaultMode(), recommendTailscaleBind: false }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { enabled: false, bindMode: detectDefaultMode(), recommendTailscaleBind: false }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false, bindMode: detectDefaultMode(), recommendTailscaleBind: false }
  }
  const record = raw as { enabled?: unknown; bindMode?: unknown }
  const enabled = record.enabled === true
  if (!Object.hasOwn(record, 'bindMode')) {
    return { enabled, bindMode: 'all', recommendTailscaleBind: true }
  }
  if (isMobileSyncBindMode(record.bindMode)) {
    return { enabled, bindMode: record.bindMode, recommendTailscaleBind: false }
  }
  return { enabled, bindMode: detectDefaultMode(), recommendTailscaleBind: false }
}

/** Atomic temp-file + rename write with mode `0600`. Omits `bindMode` when undefined. */
export function writeMobileSyncPrefs(
  filePath: string,
  prefs: { enabled: boolean; bindMode?: MobileSyncBindMode }
): void {
  writeJsonAtomic(
    filePath,
    prefs.bindMode === undefined
      ? { enabled: Boolean(prefs.enabled) }
      : { enabled: Boolean(prefs.enabled), bindMode: prefs.bindMode },
    0o600
  )
}

/**
 * Persist the auto-start `enabled` flag. While an upgraded legacy file is still
 * awaiting the user's one-time bind-mode choice (`recommendTailscaleBind`), keep
 * `bindMode` omitted so Start/Stop never silently dismisses the recommendation.
 * Every other state (fresh install, explicit choice, recovered corrupt file)
 * records `currentBindMode` so the next launch does not mistake it for an upgrade.
 */
export function rememberMobileSyncEnabled(
  filePath: string,
  enabled: boolean,
  currentBindMode: MobileSyncBindMode
): void {
  const existing = readMobileSyncPrefs(filePath, () => currentBindMode)
  writeMobileSyncPrefs(filePath, {
    enabled,
    bindMode: existing.recommendTailscaleBind ? undefined : currentBindMode
  })
}
