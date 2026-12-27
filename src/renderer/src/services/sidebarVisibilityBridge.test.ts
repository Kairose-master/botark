import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SidebarVisibilityPreferences, SidebarVisibilityRequest } from '@shared/sidebarVisibility'
import { defaultSidebarVisibility } from '@shared/sidebarVisibility'
import {
  SIDEBAR_VISIBILITY_WEB_STORAGE_KEY,
  resetSidebarVisibilityStoreForTests,
  useSidebarVisibilityStore
} from '@/store/sidebarVisibilityStore'
import { startSidebarVisibilityBridge } from './sidebarVisibilityBridge'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('startSidebarVisibilityBridge', () => {
  let stop: (() => void) | undefined
  let storage: Map<string, string>

  beforeEach(() => {
    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    resetSidebarVisibilityStoreForTests()
    useSidebarVisibilityStore.setState({ hydrated: false })
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    vi.unstubAllGlobals()
    resetSidebarVisibilityStoreForTests()
  })

  it('loads preferences from main and applies later broadcasts until stopped', async () => {
    const remote: SidebarVisibilityPreferences = {
      ...defaultSidebarVisibility(),
      entries: { ...defaultSidebarVisibility().entries, connectors: true },
      hintDismissed: true
    }
    let listener: ((prefs: SidebarVisibilityPreferences) => void) | undefined
    const request = vi.fn(async (req: SidebarVisibilityRequest) => {
      expect(req).toEqual({ op: 'get' })
      return remote
    })
    const unsubscribe = vi.fn()
    vi.stubGlobal('window', {
      electron: {
        sidebarVisibility: {
          request,
          onChanged: (fn: (prefs: SidebarVisibilityPreferences) => void) => {
            listener = fn
            return unsubscribe
          }
        }
      }
    })

    stop = startSidebarVisibilityBridge()
    await flush()
    expect(useSidebarVisibilityStore.getState().prefs.entries.connectors).toBe(true)
    expect(useSidebarVisibilityStore.getState().hydrated).toBe(true)

    listener?.({ ...defaultSidebarVisibility(), showAllAdvanced: true })
    expect(useSidebarVisibilityStore.getState().prefs.showAllAdvanced).toBe(true)

    stop()
    stop = undefined
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    listener?.(defaultSidebarVisibility())
    expect(useSidebarVisibilityStore.getState().prefs.showAllAdvanced).toBe(true)
  })

  it('keeps safe defaults and marks hydrated when the initial load fails', async () => {
    vi.stubGlobal('window', {
      electron: {
        sidebarVisibility: {
          request: vi.fn(async () => {
            throw new Error('ipc down')
          }),
          onChanged: () => () => {}
        }
      }
    })
    stop = startSidebarVisibilityBridge()
    await flush()
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
    expect(useSidebarVisibilityStore.getState().hydrated).toBe(true)
  })

  it('hydrates from browser storage when no desktop bridge is present', () => {
    storage.set(
      SIDEBAR_VISIBILITY_WEB_STORAGE_KEY,
      JSON.stringify({ version: 1, showAllAdvanced: false, entries: { suggestions: true }, hintDismissed: true })
    )
    vi.stubGlobal('window', {})
    stop = startSidebarVisibilityBridge()
    expect(useSidebarVisibilityStore.getState().prefs.entries.suggestions).toBe(true)
    expect(useSidebarVisibilityStore.getState().hydrated).toBe(true)
  })
})
