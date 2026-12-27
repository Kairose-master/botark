import { describe, expect, it } from 'vitest'
import {
  clampTrayDecisionCount,
  defaultTrayPreferences,
  normalizeTrayPreferences,
  parseTrayRequest,
  sanitizeTrayStatusReport,
  toStoredTrayPreferences,
  TRAY_DECISION_BADGE_MAX
} from './tray'

describe('tray shared contract', () => {
  it('defaults minimize-to-tray off and leaves launchAtLogin unset for OS reconciliation', () => {
    expect(defaultTrayPreferences()).toEqual({
      version: 1,
      minimizeToTrayOnClose: false,
      launchAtLogin: undefined,
      startMinimizedToTray: false,
      hideDockIconInTray: false
    })
  })

  it('normalizes corrupt, unknown, and wrong-typed preference payloads safely', () => {
    for (const raw of [null, undefined, 42, 'yes', [], [true], () => true]) {
      expect(normalizeTrayPreferences(raw)).toEqual(defaultTrayPreferences())
    }
    expect(
      normalizeTrayPreferences({
        version: 99,
        minimizeToTrayOnClose: 'true',
        launchAtLogin: 1,
        startMinimizedToTray: null,
        hideDockIconInTray: {},
        unknownKey: 'ignored'
      })
    ).toEqual(defaultTrayPreferences())

    expect(
      normalizeTrayPreferences({
        minimizeToTrayOnClose: true,
        launchAtLogin: false,
        startMinimizedToTray: true,
        hideDockIconInTray: true
      })
    ).toEqual({
      version: 1,
      minimizeToTrayOnClose: true,
      launchAtLogin: false,
      startMinimizedToTray: true,
      hideDockIconInTray: true
    })
  })

  it('omits launchAtLogin from stored JSON until the user chooses a value', () => {
    expect(toStoredTrayPreferences(defaultTrayPreferences())).toEqual({
      version: 1,
      minimizeToTrayOnClose: false,
      startMinimizedToTray: false,
      hideDockIconInTray: false
    })
    expect(
      toStoredTrayPreferences({ ...defaultTrayPreferences(), launchAtLogin: true, minimizeToTrayOnClose: true })
    ).toEqual({
      version: 1,
      minimizeToTrayOnClose: true,
      launchAtLogin: true,
      startMinimizedToTray: false,
      hideDockIconInTray: false
    })
  })

  it('clamps decision badge counts and rejects non-finite values', () => {
    expect(clampTrayDecisionCount(-5)).toBe(0)
    expect(clampTrayDecisionCount(Number.NaN)).toBe(0)
    expect(clampTrayDecisionCount(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampTrayDecisionCount('7')).toBe(0)
    expect(clampTrayDecisionCount(3.9)).toBe(3)
    expect(clampTrayDecisionCount(50_000)).toBe(TRAY_DECISION_BADGE_MAX)
  })

  it('parses tray requests strictly and falls back to getState', () => {
    expect(parseTrayRequest(null)).toEqual({ op: 'getState' })
    expect(parseTrayRequest([])).toEqual({ op: 'getState' })
    expect(parseTrayRequest({ op: 'unknown' })).toEqual({ op: 'getState' })
    expect(parseTrayRequest({ op: 'setMinimizeToTrayOnClose', enabled: 'true' })).toEqual({
      op: 'setMinimizeToTrayOnClose',
      enabled: false
    })
    expect(parseTrayRequest({ op: 'setMinimizeToTrayOnClose', enabled: true })).toEqual({
      op: 'setMinimizeToTrayOnClose',
      enabled: true
    })
    expect(parseTrayRequest({ op: 'setLaunchAtLogin', enabled: true })).toEqual({
      op: 'setLaunchAtLogin',
      enabled: true
    })
    expect(parseTrayRequest({ op: 'setStartMinimizedToTray', enabled: true })).toEqual({
      op: 'setStartMinimizedToTray',
      enabled: true
    })
    expect(parseTrayRequest({ op: 'setHideDockIconInTray', enabled: true })).toEqual({
      op: 'setHideDockIconInTray',
      enabled: true
    })
  })

  it('sanitizes renderer status reports and drops non-boolean service flags', () => {
    expect(sanitizeTrayStatusReport(null)).toEqual({})
    expect(sanitizeTrayStatusReport({ services: 'nope', pendingDecisionCount: 'x' })).toEqual({})
    expect(
      sanitizeTrayStatusReport({
        services: { dispatchMcp: true, scheduler: 'yes', mobileSync: false, peerSync: 1, extra: true },
        pendingDecisionCount: 12.7
      })
    ).toEqual({
      services: { dispatchMcp: true, mobileSync: false },
      pendingDecisionCount: 12
    })
  })
})
