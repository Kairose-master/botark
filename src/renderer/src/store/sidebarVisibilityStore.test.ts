import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applySidebarVisibilityRequest,
  defaultSidebarVisibility,
  type SidebarVisibilityPreferences,
  type SidebarVisibilityRequest
} from '@shared/sidebarVisibility'
import {
  SIDEBAR_VISIBILITY_WEB_STORAGE_KEY,
  hydrateSidebarVisibilityFromWebStorage,
  resetSidebarVisibilityStoreForTests,
  useSidebarVisibilityStore
} from './sidebarVisibilityStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useSidebarVisibilityStore', () => {
  let storage: Map<string, string>

  beforeEach(() => {
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('window', {})
    resetSidebarVisibilityStoreForTests()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetSidebarVisibilityStoreForTests()
  })

  it('starts from decluttered defaults', () => {
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()
  })

  it('persists toggles through the desktop bridge and applies the validated reply', async () => {
    let remote = defaultSidebarVisibility()
    const request = vi.fn(async (req: SidebarVisibilityRequest) => {
      remote = applySidebarVisibilityRequest(remote, req)
      return remote
    })
    vi.stubGlobal('window', { electron: { sidebarVisibility: { request, onChanged: () => () => {} } } })

    await useSidebarVisibilityStore.getState().setEntryVisible('connectors', true)
    expect(request).toHaveBeenCalledWith({ op: 'setEntry', entry: 'connectors', visible: true })
    expect(useSidebarVisibilityStore.getState().prefs.entries.connectors).toBe(true)
    expect(useSidebarVisibilityStore.getState().prefs.hintDismissed).toBe(true)
    // Desktop persistence never falls back to localStorage.
    expect(storage.has(SIDEBAR_VISIBILITY_WEB_STORAGE_KEY)).toBe(false)
  })

  it('rolls back optimistic state when the desktop bridge rejects', async () => {
    const request = vi.fn(async () => {
      throw new Error('Desktop window required')
    })
    vi.stubGlobal('window', { electron: { sidebarVisibility: { request, onChanged: () => () => {} } } })

    await expect(useSidebarVisibilityStore.getState().setEntryVisible('goals', true)).rejects.toThrow(
      'Desktop window required'
    )
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
  })

  it('ignores a stale reply that resolves after a newer request', async () => {
    const first = deferred<SidebarVisibilityPreferences>()
    const second = deferred<SidebarVisibilityPreferences>()
    const request = vi
      .fn<(req: SidebarVisibilityRequest) => Promise<SidebarVisibilityPreferences>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    vi.stubGlobal('window', { electron: { sidebarVisibility: { request, onChanged: () => () => {} } } })

    const p1 = useSidebarVisibilityStore.getState().setShowAllAdvanced(true)
    const p2 = useSidebarVisibilityStore.getState().setShowAllAdvanced(false)
    second.resolve({ ...defaultSidebarVisibility(), hintDismissed: true })
    await p2
    first.resolve({ ...defaultSidebarVisibility(), showAllAdvanced: true, hintDismissed: true })
    await p1
    expect(useSidebarVisibilityStore.getState().prefs.showAllAdvanced).toBe(false)
  })

  it('supports master switch, single-entry override, hint dismissal, and reset', async () => {
    const store = useSidebarVisibilityStore.getState()
    await store.setShowAllAdvanced(true)
    expect(useSidebarVisibilityStore.getState().prefs.showAllAdvanced).toBe(true)

    await store.setEntryVisible('museSkills', false)
    expect(useSidebarVisibilityStore.getState().prefs).toEqual({
      showAllAdvanced: false,
      entries: { connectors: true, goals: true, suggestions: true, museMemory: true, museSkills: false },
      hintDismissed: true
    })

    await store.resetToDefaults()
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())

    await store.dismissHint()
    expect(useSidebarVisibilityStore.getState().prefs.hintDismissed).toBe(true)
  })

  it('falls back to validated localStorage in browser builds and recovers from corrupt data', async () => {
    await useSidebarVisibilityStore.getState().setEntryVisible('museMemory', true)
    const raw = storage.get(SIDEBAR_VISIBILITY_WEB_STORAGE_KEY)
    expect(raw).toBeTruthy()

    resetSidebarVisibilityStoreForTests()
    hydrateSidebarVisibilityFromWebStorage()
    expect(useSidebarVisibilityStore.getState().prefs.entries.museMemory).toBe(true)
    expect(useSidebarVisibilityStore.getState().hydrated).toBe(true)

    storage.set(SIDEBAR_VISIBILITY_WEB_STORAGE_KEY, '{"entries":{"museMemory":"yes"}}')
    hydrateSidebarVisibilityFromWebStorage()
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())

    storage.set(SIDEBAR_VISIBILITY_WEB_STORAGE_KEY, 'not json')
    hydrateSidebarVisibilityFromWebStorage()
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
  })

  it('hydrate() normalizes corrupt or partial payloads to safe values', () => {
    useSidebarVisibilityStore.getState().hydrate({ entries: { goals: true, bogus: 'x' }, showAllAdvanced: false })
    expect(useSidebarVisibilityStore.getState().prefs.entries.goals).toBe(true)
    expect(useSidebarVisibilityStore.getState().prefs.entries.connectors).toBe(false)

    useSidebarVisibilityStore.getState().hydrate('garbage')
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
  })

  it('tracks the currently open advanced entry', () => {
    useSidebarVisibilityStore.getState().openEntry('museMemory')
    expect(useSidebarVisibilityStore.getState().activeEntry).toBe('museMemory')
    useSidebarVisibilityStore.getState().closeEntry()
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()
  })
})
