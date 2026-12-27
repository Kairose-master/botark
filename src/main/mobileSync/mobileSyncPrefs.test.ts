import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  defaultMobileSyncEnabledPath,
  readMobileSyncPrefs,
  rememberMobileSyncEnabled,
  writeMobileSyncPrefs
} from './mobileSyncPrefs'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botark-mobile-prefs-'))
  file = defaultMobileSyncEnabledPath(dir)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const withTailscale = () => 'tailscale-localhost' as const
const withoutTailscale = () => 'all' as const

describe('readMobileSyncPrefs', () => {
  it("defaults a fresh install to 'tailscale-localhost' when Tailscale is present, else 'all'", () => {
    expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
      enabled: false,
      bindMode: 'tailscale-localhost',
      recommendTailscaleBind: false
    })
    expect(readMobileSyncPrefs(file, withoutTailscale)).toEqual({
      enabled: false,
      bindMode: 'all',
      recommendTailscaleBind: false
    })
  })

  it("preserves 'all' on upgrade from a pre-bindMode file and sets the one-time recommendation", () => {
    writeFileSync(file, `${JSON.stringify({ enabled: true })}\n`, { mode: 0o600 })
    expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
      enabled: true,
      bindMode: 'all',
      recommendTailscaleBind: true
    })

    writeFileSync(file, `${JSON.stringify({ enabled: false })}\n`, { mode: 0o600 })
    expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
      enabled: false,
      bindMode: 'all',
      recommendTailscaleBind: true
    })
  })

  it('round-trips a persisted bindMode without the upgrade hint', () => {
    writeMobileSyncPrefs(file, { enabled: true, bindMode: 'tailscale-localhost' })
    expect(readMobileSyncPrefs(file, withoutTailscale)).toEqual({
      enabled: true,
      bindMode: 'tailscale-localhost',
      recommendTailscaleBind: false
    })

    writeMobileSyncPrefs(file, { enabled: false, bindMode: 'all' })
    expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
      enabled: false,
      bindMode: 'all',
      recommendTailscaleBind: false
    })
  })

  it.each(['"lan-everywhere"', '42', 'null', '{}', '["all"]', '""'])(
    'falls back to the safe host-detected default for unknown bindMode %s',
    (rawMode) => {
      writeFileSync(file, `{"enabled":true,"bindMode":${rawMode}}\n`, { mode: 0o600 })
      expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
        enabled: true,
        bindMode: 'tailscale-localhost',
        recommendTailscaleBind: false
      })
      expect(readMobileSyncPrefs(file, withoutTailscale)).toEqual({
        enabled: true,
        bindMode: 'all',
        recommendTailscaleBind: false
      })
    }
  )

  it.each(['{not json', '[]', '"all"', 'null', ''])(
    'falls back safely for corrupt prefs file %j',
    (raw) => {
      writeFileSync(file, raw, { mode: 0o600 })
      expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
        enabled: false,
        bindMode: 'tailscale-localhost',
        recommendTailscaleBind: false
      })
      expect(readMobileSyncPrefs(file, withoutTailscale)).toEqual({
        enabled: false,
        bindMode: 'all',
        recommendTailscaleBind: false
      })
    }
  )
})

describe('writeMobileSyncPrefs', () => {
  it.skipIf(process.platform === 'win32')('writes atomically with mode 0600 and leaves no temp files', () => {
    // Pre-create a world-readable file to confirm the atomic replace tightens permissions.
    writeFileSync(file, '{"enabled":true}\n', { mode: 0o644 })
    chmodSync(file, 0o644)
    writeMobileSyncPrefs(file, { enabled: true, bindMode: 'tailscale-localhost' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['mobile-sync-enabled.json'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      enabled: true,
      bindMode: 'tailscale-localhost'
    })
  })
})

describe('rememberMobileSyncEnabled', () => {
  it('keeps bindMode omitted on Start/Stop while a legacy upgrade recommendation is pending', () => {
    writeFileSync(file, `${JSON.stringify({ enabled: true })}\n`, { mode: 0o600 })
    rememberMobileSyncEnabled(file, false, 'all')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabled: false })
    expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
      enabled: false,
      bindMode: 'all',
      recommendTailscaleBind: true
    })

    rememberMobileSyncEnabled(file, true, 'all')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabled: true })
    expect(readMobileSyncPrefs(file, withTailscale).recommendTailscaleBind).toBe(true)

    // Explicit choice clears the hint and is then preserved by later Start/Stop writes.
    writeMobileSyncPrefs(file, { enabled: true, bindMode: 'all' })
    rememberMobileSyncEnabled(file, false, 'all')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabled: false, bindMode: 'all' })
    expect(readMobileSyncPrefs(file, withTailscale).recommendTailscaleBind).toBe(false)
  })

  it('records bindMode on a fresh install or recovered corrupt file so it is not mistaken for an upgrade', () => {
    rememberMobileSyncEnabled(file, true, 'tailscale-localhost')
    expect(readMobileSyncPrefs(file, withoutTailscale)).toEqual({
      enabled: true,
      bindMode: 'tailscale-localhost',
      recommendTailscaleBind: false
    })

    writeFileSync(file, '{corrupt', { mode: 0o600 })
    rememberMobileSyncEnabled(file, true, 'all')
    expect(readMobileSyncPrefs(file, withTailscale)).toEqual({
      enabled: true,
      bindMode: 'all',
      recommendTailscaleBind: false
    })
  })
})
