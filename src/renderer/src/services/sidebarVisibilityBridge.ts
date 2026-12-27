import { getBridge } from '@/lib/bridge'
import { hydrateSidebarVisibilityFromWebStorage, useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'

/**
 * Connect renderer sidebar-visibility preferences to the main-process `0600`
 * store. In browser builds (no preload bridge) fall back to localStorage.
 */
export function startSidebarVisibilityBridge(): () => void {
  const bridge = getBridge()?.sidebarVisibility
  if (!bridge) {
    hydrateSidebarVisibilityFromWebStorage()
    return () => {}
  }
  let active = true
  const unsubscribe = bridge.onChanged?.((prefs) => {
    if (active) useSidebarVisibilityStore.getState().hydrate(prefs)
  })
  void bridge
    .request({ op: 'get' })
    .then((prefs) => {
      if (active) useSidebarVisibilityStore.getState().hydrate(prefs)
    })
    .catch(() => {
      // Keep safe defaults; the next successful mutation or broadcast hydrates.
      if (active) useSidebarVisibilityStore.setState({ hydrated: true })
    })
  return () => {
    active = false
    unsubscribe?.()
  }
}
