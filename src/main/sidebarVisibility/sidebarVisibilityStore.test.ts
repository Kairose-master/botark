import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SIDEBAR_VISIBILITY_FILE, defaultSidebarVisibility } from '@shared/sidebarVisibility'
import { SidebarVisibilityStore } from './sidebarVisibilityStore'

describe('SidebarVisibilityStore', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-sidebar-visibility-'))
    filePath = join(dir, SIDEBAR_VISIBILITY_FILE)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns decluttered defaults when no file exists without creating one', () => {
    expect(new SidebarVisibilityStore(filePath).get()).toEqual(defaultSidebarVisibility())
    expect(existsSync(filePath)).toBe(false)
  })

  it('persists atomically with mode 0600, leaves no temp files, and reloads in a fresh instance', () => {
    const store = new SidebarVisibilityStore(filePath)
    store.apply({ op: 'setEntry', entry: 'connectors', visible: true })
    store.apply({ op: 'setEntry', entry: 'museMemory', visible: true })

    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(dir)).toEqual([SIDEBAR_VISIBILITY_FILE])
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({
      version: 1,
      showAllAdvanced: false,
      entries: { connectors: true, goals: false, suggestions: false, museMemory: true, museSkills: false },
      hintDismissed: true
    })
    expect(new SidebarVisibilityStore(filePath).get()).toEqual({
      showAllAdvanced: false,
      entries: { connectors: true, goals: false, suggestions: false, museMemory: true, museSkills: false },
      hintDismissed: true
    })
  })

  it('tightens permissions on an existing loose file when loading', () => {
    if (process.platform === 'win32') return
    writeFileSync(filePath, JSON.stringify({ entries: { goals: true } }), { encoding: 'utf8', mode: 0o644 })
    chmodSync(filePath, 0o644)
    const store = new SidebarVisibilityStore(filePath)
    expect(store.get().entries.goals).toBe(true)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
  })

  it('moves aside invalid JSON and falls back to defaults', () => {
    writeFileSync(filePath, '{ broken', 'utf8')
    expect(new SidebarVisibilityStore(filePath).get()).toEqual(defaultSidebarVisibility())
    const files = readdirSync(dir)
    expect(files.some((name) => name.startsWith(`${SIDEBAR_VISIBILITY_FILE}.corrupt-`))).toBe(true)
    expect(files).not.toContain(SIDEBAR_VISIBILITY_FILE)
  })

  it('moves aside valid JSON with wrongly typed known fields and recovers on the next write', () => {
    writeFileSync(filePath, JSON.stringify({ showAllAdvanced: 'yes', entries: { goals: 1 } }), 'utf8')
    const store = new SidebarVisibilityStore(filePath)
    expect(store.get()).toEqual(defaultSidebarVisibility())
    store.apply({ op: 'setEntry', entry: 'suggestions', visible: true })
    expect(new SidebarVisibilityStore(filePath).get().entries.suggestions).toBe(true)
  })

  it('ignores unknown fields and fills missing ones with defaults', () => {
    writeFileSync(
      filePath,
      JSON.stringify({ entries: { goals: true, unknownFuture: true }, extra: { nested: true } }),
      'utf8'
    )
    expect(new SidebarVisibilityStore(filePath).get()).toEqual({
      showAllAdvanced: false,
      entries: { connectors: false, goals: true, suggestions: false, museMemory: false, museSkills: false },
      hintDismissed: false
    })
  })

  it('supports the master switch, single-toggle override, hint dismissal, and reset to defaults', () => {
    const store = new SidebarVisibilityStore(filePath)
    const all = store.apply({ op: 'setShowAll', showAll: true })
    expect(all.showAllAdvanced).toBe(true)
    expect(all.hintDismissed).toBe(true)

    const oneOff = store.apply({ op: 'setEntry', entry: 'museSkills', visible: false })
    expect(oneOff.showAllAdvanced).toBe(false)
    expect(oneOff.entries).toEqual({
      connectors: true,
      goals: true,
      suggestions: true,
      museMemory: true,
      museSkills: false
    })

    const reset = store.apply({ op: 'reset' })
    expect(reset).toEqual(defaultSidebarVisibility())
    expect(new SidebarVisibilityStore(filePath).get()).toEqual(defaultSidebarVisibility())
  })

  it('returns defensive copies so callers cannot mutate cached state', () => {
    const store = new SidebarVisibilityStore(filePath)
    const snapshot = store.get()
    snapshot.entries.connectors = true
    snapshot.showAllAdvanced = true
    expect(store.get()).toEqual(defaultSidebarVisibility())
  })

  it('does not overwrite an unreadable existing file on read', () => {
    if (process.platform === 'win32') return
    // A directory at the file path triggers EISDIR (a non-ENOENT read error).
    mkdirSync(filePath)
    const store = new SidebarVisibilityStore(filePath)
    expect(store.get()).toEqual(defaultSidebarVisibility())
    expect(statSync(filePath).isDirectory()).toBe(true)
  })
})
