import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SIDEBAR_VISIBILITY,
  SIDEBAR_ENTRY_IDS,
  applySidebarVisibilityRequest,
  defaultSidebarVisibility,
  hasHiddenSupportedEntries,
  isSidebarEntryEnabled,
  isSidebarEntrySupported,
  isSidebarEntryVisible,
  normalizeSidebarVisibilityPreferences,
  parseSidebarVisibilityPreferences,
  parseSidebarVisibilityRequest,
  shouldShowSidebarHint,
  toSidebarVisibilityDocument,
  visibleSidebarEntries,
  type SidebarEntryContext
} from './sidebarVisibility'

const MUSE_CTX: SidebarEntryContext = {
  botPlatformId: 'meta-muse',
  accountPlatformId: 'meta-muse',
  museRpcAvailable: true
}

describe('sidebar visibility defaults', () => {
  it('hides all five advanced entries by default with the master switch off and hint pending', () => {
    const prefs = defaultSidebarVisibility()
    expect(prefs.showAllAdvanced).toBe(false)
    expect(prefs.hintDismissed).toBe(false)
    for (const id of SIDEBAR_ENTRY_IDS) {
      expect(prefs.entries[id]).toBe(false)
      expect(isSidebarEntryEnabled(prefs, id)).toBe(false)
      expect(isSidebarEntryVisible(prefs, id, MUSE_CTX)).toBe(false)
    }
    expect(visibleSidebarEntries(prefs, MUSE_CTX)).toEqual([])
  })

  it('returns fresh copies so callers cannot mutate the shared default', () => {
    const a = defaultSidebarVisibility()
    a.entries.connectors = true
    a.showAllAdvanced = true
    expect(DEFAULT_SIDEBAR_VISIBILITY.entries.connectors).toBe(false)
    expect(defaultSidebarVisibility().entries.connectors).toBe(false)
    expect(defaultSidebarVisibility().showAllAdvanced).toBe(false)
  })
})

describe('parseSidebarVisibilityPreferences', () => {
  it('round-trips a full document and fills defaults for partial documents', () => {
    const full = toSidebarVisibilityDocument({
      showAllAdvanced: false,
      entries: { connectors: true, goals: false, suggestions: true, museMemory: true, museSkills: false },
      hintDismissed: true
    })
    expect(parseSidebarVisibilityPreferences(full)).toEqual({
      showAllAdvanced: false,
      entries: { connectors: true, goals: false, suggestions: true, museMemory: true, museSkills: false },
      hintDismissed: true
    })
    expect(parseSidebarVisibilityPreferences({})).toEqual(defaultSidebarVisibility())
    expect(parseSidebarVisibilityPreferences({ entries: { goals: true } })).toEqual({
      ...defaultSidebarVisibility(),
      entries: { ...defaultSidebarVisibility().entries, goals: true }
    })
  })

  it('ignores unknown top-level and entry keys', () => {
    expect(
      parseSidebarVisibilityPreferences({
        showAllAdvanced: true,
        futureFlag: 'ignored',
        entries: { connectors: true, futureEntry: 'nope' }
      })
    ).toEqual({
      showAllAdvanced: true,
      entries: { ...defaultSidebarVisibility().entries, connectors: true },
      hintDismissed: false
    })
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'connectors'],
    ['number', 1],
    ['wrong version', { version: 2 }],
    ['non-boolean showAllAdvanced', { showAllAdvanced: 'yes' }],
    ['non-boolean hintDismissed', { hintDismissed: 1 }],
    ['non-object entries', { entries: ['connectors'] }],
    ['null entries', { entries: null }],
    ['non-boolean known entry', { entries: { museMemory: 'true' } }],
    ['numeric known entry', { entries: { connectors: 0 } }]
  ])('rejects corrupt input (%s)', (_label, raw) => {
    expect(parseSidebarVisibilityPreferences(raw)).toBeNull()
    expect(normalizeSidebarVisibilityPreferences(raw)).toEqual(defaultSidebarVisibility())
  })
})

describe('parseSidebarVisibilityRequest', () => {
  it('accepts every valid operation', () => {
    expect(parseSidebarVisibilityRequest({ op: 'get' })).toEqual({ op: 'get' })
    expect(parseSidebarVisibilityRequest({ op: 'dismissHint' })).toEqual({ op: 'dismissHint' })
    expect(parseSidebarVisibilityRequest({ op: 'reset' })).toEqual({ op: 'reset' })
    expect(parseSidebarVisibilityRequest({ op: 'setEntry', entry: 'museSkills', visible: true })).toEqual({
      op: 'setEntry',
      entry: 'museSkills',
      visible: true
    })
    expect(parseSidebarVisibilityRequest({ op: 'setShowAll', showAll: true })).toEqual({
      op: 'setShowAll',
      showAll: true
    })
  })

  it.each([
    null,
    [],
    {},
    { op: 42 },
    { op: 'deleteEverything' },
    { op: 'setEntry', entry: 'unknown', visible: true },
    { op: 'setEntry', entry: '__proto__', visible: true },
    { op: 'setEntry', entry: 'goals', visible: 'true' },
    { op: 'setEntry', entry: 'goals' },
    { op: 'setShowAll', showAll: 1 }
  ])('throws TypeError for malformed request %j', (raw) => {
    expect(() => parseSidebarVisibilityRequest(raw)).toThrow(TypeError)
  })
})

describe('applySidebarVisibilityRequest', () => {
  it('toggles a single entry and marks the discovery hint as handled', () => {
    const next = applySidebarVisibilityRequest(defaultSidebarVisibility(), {
      op: 'setEntry',
      entry: 'connectors',
      visible: true
    })
    expect(next.entries.connectors).toBe(true)
    expect(next.entries.goals).toBe(false)
    expect(next.showAllAdvanced).toBe(false)
    expect(next.hintDismissed).toBe(true)
  })

  it('master switch shows everything without overwriting individual choices', () => {
    const custom = applySidebarVisibilityRequest(defaultSidebarVisibility(), {
      op: 'setEntry',
      entry: 'goals',
      visible: true
    })
    const all = applySidebarVisibilityRequest(custom, { op: 'setShowAll', showAll: true })
    expect(all.showAllAdvanced).toBe(true)
    expect(all.hintDismissed).toBe(true)
    for (const id of SIDEBAR_ENTRY_IDS) {
      expect(isSidebarEntryEnabled(all, id)).toBe(true)
    }
    const backOff = applySidebarVisibilityRequest(all, { op: 'setShowAll', showAll: false })
    expect(backOff.entries).toEqual(custom.entries)
    expect(isSidebarEntryEnabled(backOff, 'goals')).toBe(true)
    expect(isSidebarEntryEnabled(backOff, 'connectors')).toBe(false)
  })

  it('toggling one entry off while the master switch is on keeps the other four on', () => {
    const all = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setShowAll', showAll: true })
    const next = applySidebarVisibilityRequest(all, { op: 'setEntry', entry: 'museMemory', visible: false })
    expect(next.showAllAdvanced).toBe(false)
    expect(next.entries).toEqual({
      connectors: true,
      goals: true,
      suggestions: true,
      museMemory: false,
      museSkills: true
    })
  })

  it('dismissHint is idempotent and reset restores every default including the hint', () => {
    const dismissed = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'dismissHint' })
    expect(dismissed.hintDismissed).toBe(true)
    expect(applySidebarVisibilityRequest(dismissed, { op: 'dismissHint' })).toEqual(dismissed)

    const customized = applySidebarVisibilityRequest(dismissed, { op: 'setShowAll', showAll: true })
    expect(applySidebarVisibilityRequest(customized, { op: 'reset' })).toEqual(defaultSidebarVisibility())
  })
})

describe('platform and account gating', () => {
  const allOn = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setShowAll', showAll: true })

  it('shows enabled entries for a Muse bot backed by a Muse account', () => {
    expect(visibleSidebarEntries(allOn, MUSE_CTX)).toEqual([...SIDEBAR_ENTRY_IDS])
  })

  it('hides Muse memory and Muse skills for non-Muse bots even when enabled', () => {
    for (const botPlatformId of ['grok', 'hark', 'dot', 'cue', 'today', 'hermes', undefined]) {
      const ctx: SidebarEntryContext = { botPlatformId, accountPlatformId: 'meta-muse', museRpcAvailable: true }
      expect(isSidebarEntrySupported('museMemory', ctx)).toBe(false)
      expect(isSidebarEntrySupported('museSkills', ctx)).toBe(false)
      expect(visibleSidebarEntries(allOn, ctx)).toEqual([])
    }
  })

  it('hides Muse entries when a Muse bot points at a non-Muse or missing active account', () => {
    const mismatched: SidebarEntryContext = {
      botPlatformId: 'meta-muse',
      accountPlatformId: 'grok',
      museRpcAvailable: true
    }
    const missing: SidebarEntryContext = {
      botPlatformId: 'meta-muse',
      accountPlatformId: undefined,
      museRpcAvailable: true
    }
    expect(visibleSidebarEntries(allOn, mismatched)).toEqual([])
    expect(visibleSidebarEntries(allOn, missing)).toEqual([])
  })

  it('hides Muse memory and Muse skills without a Muse RPC bridge, even under the master switch', () => {
    const noBridge: SidebarEntryContext = { ...MUSE_CTX, museRpcAvailable: false }
    expect(isSidebarEntryVisible(allOn, 'museMemory', noBridge)).toBe(false)
    expect(isSidebarEntryVisible(allOn, 'museSkills', noBridge)).toBe(false)
    expect(visibleSidebarEntries(allOn, noBridge)).toEqual(['connectors', 'goals', 'suggestions'])
  })

  it('drives the first-run hint only while a supported entry is hidden and not yet dismissed', () => {
    const defaults = defaultSidebarVisibility()
    expect(hasHiddenSupportedEntries(defaults, MUSE_CTX)).toBe(true)
    expect(shouldShowSidebarHint(defaults, MUSE_CTX)).toBe(true)
    expect(shouldShowSidebarHint(defaults, { ...MUSE_CTX, botPlatformId: 'grok' })).toBe(false)
    expect(shouldShowSidebarHint(allOn, MUSE_CTX)).toBe(false)
    expect(shouldShowSidebarHint(applySidebarVisibilityRequest(defaults, { op: 'dismissHint' }), MUSE_CTX)).toBe(false)
  })
})
