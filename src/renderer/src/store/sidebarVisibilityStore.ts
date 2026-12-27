import { create } from 'zustand'
import {
  applySidebarVisibilityRequest,
  cloneSidebarVisibility,
  defaultSidebarVisibility,
  normalizeSidebarVisibilityPreferences,
  toSidebarVisibilityDocument,
  type SidebarEntryId,
  type SidebarVisibilityPreferences,
  type SidebarVisibilityRequest
} from '@shared/sidebarVisibility'
import { getBridge } from '@/lib/bridge'

/** Browser-only (`npm run dev:web`) fallback key; the desktop app persists in the main process at `0600`. */
export const SIDEBAR_VISIBILITY_WEB_STORAGE_KEY = 'bothub-sidebar-visibility-v1'

function readWebPrefs(): SidebarVisibilityPreferences {
  try {
    const text = globalThis.localStorage?.getItem(SIDEBAR_VISIBILITY_WEB_STORAGE_KEY)
    if (!text) return defaultSidebarVisibility()
    return normalizeSidebarVisibilityPreferences(JSON.parse(text))
  } catch {
    return defaultSidebarVisibility()
  }
}

function writeWebPrefs(prefs: SidebarVisibilityPreferences): void {
  try {
    globalThis.localStorage?.setItem(
      SIDEBAR_VISIBILITY_WEB_STORAGE_KEY,
      JSON.stringify(toSidebarVisibilityDocument(prefs))
    )
  } catch {
    /* storage unavailable: keep in-memory state */
  }
}

export interface SidebarVisibilityState {
  prefs: SidebarVisibilityPreferences
  /** True once preferences have been loaded from the main process (or browser storage). */
  hydrated: boolean
  /** Advanced panel currently open in the details inspector (`null` = regular overview). */
  activeEntry: SidebarEntryId | null
  /** Replace preferences with a validated snapshot (from IPC load or broadcast). */
  hydrate: (raw: unknown) => void
  /** Apply a request optimistically, then persist via IPC (or browser storage). Rolls back on IPC failure. */
  update: (request: SidebarVisibilityRequest) => Promise<void>
  setEntryVisible: (entry: SidebarEntryId, visible: boolean) => Promise<void>
  setShowAllAdvanced: (showAll: boolean) => Promise<void>
  dismissHint: () => Promise<void>
  resetToDefaults: () => Promise<void>
  openEntry: (entry: SidebarEntryId) => void
  closeEntry: () => void
}

let requestSeq = 0

export const useSidebarVisibilityStore = create<SidebarVisibilityState>()((set, get) => ({
  prefs: defaultSidebarVisibility(),
  hydrated: false,
  activeEntry: null,

  hydrate: (raw) => {
    set({ prefs: normalizeSidebarVisibilityPreferences(raw), hydrated: true })
  },

  update: async (request) => {
    const previous = get().prefs
    const optimistic = applySidebarVisibilityRequest(previous, request)
    set({ prefs: optimistic })
    if (request.op === 'get') return

    const bridge = getBridge()?.sidebarVisibility
    if (!bridge) {
      writeWebPrefs(optimistic)
      return
    }
    const seq = ++requestSeq
    try {
      const saved = await bridge.request(request)
      // Ignore stale replies when a newer request is already in flight; the
      // `onChanged` broadcast delivers the authoritative final state.
      if (seq === requestSeq) set({ prefs: normalizeSidebarVisibilityPreferences(saved) })
    } catch (error) {
      if (seq === requestSeq) set({ prefs: previous })
      throw error
    }
  },

  setEntryVisible: (entry, visible) => get().update({ op: 'setEntry', entry, visible }),
  setShowAllAdvanced: (showAll) => get().update({ op: 'setShowAll', showAll }),
  dismissHint: () => get().update({ op: 'dismissHint' }),
  resetToDefaults: () => get().update({ op: 'reset' }),
  openEntry: (entry) => set({ activeEntry: entry }),
  closeEntry: () => set((state) => (state.activeEntry === null ? state : { activeEntry: null }))
}))

/** Initial state for browser builds; the desktop bridge replaces it once `get` resolves. */
export function hydrateSidebarVisibilityFromWebStorage(): void {
  if (getBridge()?.sidebarVisibility) return
  useSidebarVisibilityStore.getState().hydrate(readWebPrefs())
}

export function resetSidebarVisibilityStoreForTests(prefs: SidebarVisibilityPreferences = defaultSidebarVisibility()): void {
  requestSeq = 0
  useSidebarVisibilityStore.setState({
    prefs: cloneSidebarVisibility(prefs),
    hydrated: true,
    activeEntry: null
  })
}
