/**
 * Shared contract for advanced sidebar / details-panel entry visibility.
 *
 * Covers the five Muse inspector entries reported as noisy and often broken in
 * issue #328: Connectors, Long-term goals, Smart advice, Muse memory, and Muse
 * skills. Preferences are UI-only (hiding an entry never deletes goals,
 * memories, skills, or connector configs). The main process owns persistence
 * (`botark-sidebar-visibility.json`, atomic mode `0600`) and validates every
 * payload that crosses IPC.
 */

export const SIDEBAR_VISIBILITY_CHANNEL = 'botark:sidebar-visibility'
export const SIDEBAR_VISIBILITY_CHANGED_CHANNEL = 'botark:sidebar-visibility:changed'
export const SIDEBAR_VISIBILITY_FILE = 'botark-sidebar-visibility.json'

export const SIDEBAR_ENTRY_IDS = ['connectors', 'goals', 'suggestions', 'museMemory', 'museSkills'] as const
export type SidebarEntryId = (typeof SIDEBAR_ENTRY_IDS)[number]

/** Entries that only ever render for Muse accounts backed by a live Muse RPC bridge. */
export const MUSE_ONLY_SIDEBAR_ENTRIES: readonly SidebarEntryId[] = ['museMemory', 'museSkills']

/** English i18n source keys for each entry's title (already present in every locale dictionary). */
export const SIDEBAR_ENTRY_LABEL_KEYS: Record<SidebarEntryId, string> = {
  connectors: 'Connectors',
  goals: 'Goals',
  suggestions: 'Smart advice',
  museMemory: 'Muse memory',
  museSkills: 'Muse skills'
}

export interface SidebarVisibilityPreferences {
  /** Master switch: when true, every supported advanced entry is shown regardless of `entries`. */
  showAllAdvanced: boolean
  /** Individual toggles applied when `showAllAdvanced` is false. */
  entries: Record<SidebarEntryId, boolean>
  /** True once the user has dismissed or acted on the first-run "entries are hidden" hint. */
  hintDismissed: boolean
}

export interface SidebarVisibilityDocument extends SidebarVisibilityPreferences {
  version: 1
}

/**
 * Decluttered defaults: all five advanced entries start hidden; Muse memory and
 * Muse skills stay additionally gated to Muse accounts that support them.
 */
export const DEFAULT_SIDEBAR_VISIBILITY: Readonly<SidebarVisibilityPreferences> = {
  showAllAdvanced: false,
  entries: {
    connectors: false,
    goals: false,
    suggestions: false,
    museMemory: false,
    museSkills: false
  },
  hintDismissed: false
}

export type SidebarVisibilityRequest =
  | { op: 'get' }
  | { op: 'setEntry'; entry: SidebarEntryId; visible: boolean }
  | { op: 'setShowAll'; showAll: boolean }
  | { op: 'dismissHint' }
  | { op: 'reset' }

export interface SidebarVisibilityBridge {
  request(request: SidebarVisibilityRequest): Promise<SidebarVisibilityPreferences>
  onChanged(listener: (prefs: SidebarVisibilityPreferences) => void): () => void
}

/** Account/platform facts used to decide whether an entry can render at all. */
export interface SidebarEntryContext {
  /** Platform of the bot whose details panel is open. */
  botPlatformId: string | undefined
  /** Platform of that bot's active account (`undefined` when signed out or missing). */
  accountPlatformId: string | undefined
  /** Whether the preload bridge exposes `muse.rpc` (false in plain-browser builds). */
  museRpcAvailable: boolean
}

export function cloneSidebarVisibility(prefs: SidebarVisibilityPreferences): SidebarVisibilityPreferences {
  return {
    showAllAdvanced: prefs.showAllAdvanced,
    entries: { ...prefs.entries },
    hintDismissed: prefs.hintDismissed
  }
}

export function defaultSidebarVisibility(): SidebarVisibilityPreferences {
  return cloneSidebarVisibility(DEFAULT_SIDEBAR_VISIBILITY)
}

export function isSidebarEntryId(value: unknown): value is SidebarEntryId {
  return typeof value === 'string' && (SIDEBAR_ENTRY_IDS as readonly string[]).includes(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Strict validator for the on-disk document (and anything crossing a trust boundary).
 * Missing fields fall back to defaults and unknown keys are ignored; a wrong type
 * for any known field rejects the whole document so the caller can move it aside.
 */
export function parseSidebarVisibilityPreferences(raw: unknown): SidebarVisibilityPreferences | null {
  if (!isPlainObject(raw)) return null
  if (raw['version'] !== undefined && raw['version'] !== 1) return null
  if (raw['showAllAdvanced'] !== undefined && typeof raw['showAllAdvanced'] !== 'boolean') return null
  if (raw['hintDismissed'] !== undefined && typeof raw['hintDismissed'] !== 'boolean') return null

  const entries: Record<SidebarEntryId, boolean> = { ...DEFAULT_SIDEBAR_VISIBILITY.entries }
  const rawEntries = raw['entries']
  if (rawEntries !== undefined) {
    if (!isPlainObject(rawEntries)) return null
    for (const id of SIDEBAR_ENTRY_IDS) {
      const value = rawEntries[id]
      if (value === undefined) continue
      if (typeof value !== 'boolean') return null
      entries[id] = value
    }
  }

  return {
    showAllAdvanced: typeof raw['showAllAdvanced'] === 'boolean' ? raw['showAllAdvanced'] : DEFAULT_SIDEBAR_VISIBILITY.showAllAdvanced,
    entries,
    hintDismissed: typeof raw['hintDismissed'] === 'boolean' ? raw['hintDismissed'] : DEFAULT_SIDEBAR_VISIBILITY.hintDismissed
  }
}

/** Always returns a complete, safe preference object; corrupt input yields defaults. */
export function normalizeSidebarVisibilityPreferences(raw: unknown): SidebarVisibilityPreferences {
  return parseSidebarVisibilityPreferences(raw) ?? defaultSidebarVisibility()
}

export function toSidebarVisibilityDocument(prefs: SidebarVisibilityPreferences): SidebarVisibilityDocument {
  return { version: 1, ...cloneSidebarVisibility(prefs) }
}

/** Strict IPC request parser; throws `TypeError` on malformed or unknown requests. */
export function parseSidebarVisibilityRequest(raw: unknown): SidebarVisibilityRequest {
  if (!isPlainObject(raw) || typeof raw['op'] !== 'string') {
    throw new TypeError('Invalid sidebar visibility request')
  }
  switch (raw['op']) {
    case 'get':
    case 'dismissHint':
    case 'reset':
      return { op: raw['op'] }
    case 'setEntry':
      if (!isSidebarEntryId(raw['entry']) || typeof raw['visible'] !== 'boolean') {
        throw new TypeError('Invalid sidebar visibility entry update')
      }
      return { op: 'setEntry', entry: raw['entry'], visible: raw['visible'] }
    case 'setShowAll':
      if (typeof raw['showAll'] !== 'boolean') {
        throw new TypeError('Invalid sidebar visibility master switch update')
      }
      return { op: 'setShowAll', showAll: raw['showAll'] }
    default:
      throw new TypeError('Unknown sidebar visibility operation')
  }
}

/**
 * Pure state transition shared by the main-process store and the renderer's
 * optimistic / browser-fallback updates so both always agree.
 */
export function applySidebarVisibilityRequest(
  current: SidebarVisibilityPreferences,
  request: SidebarVisibilityRequest
): SidebarVisibilityPreferences {
  switch (request.op) {
    case 'get':
      return cloneSidebarVisibility(current)
    case 'reset':
      return defaultSidebarVisibility()
    case 'dismissHint':
      return current.hintDismissed ? cloneSidebarVisibility(current) : { ...cloneSidebarVisibility(current), hintDismissed: true }
    case 'setShowAll':
      // Keep individual toggles intact so turning the master switch back off restores them.
      return { ...cloneSidebarVisibility(current), showAllAdvanced: request.showAll, hintDismissed: true }
    case 'setEntry': {
      // Touching one toggle while the master switch is on turns the master switch
      // off and keeps the other entries shown.
      const entries: Record<SidebarEntryId, boolean> = current.showAllAdvanced
        ? { connectors: true, goals: true, suggestions: true, museMemory: true, museSkills: true }
        : { ...current.entries }
      entries[request.entry] = request.visible
      return { showAllAdvanced: false, entries, hintDismissed: true }
    }
  }
}

/** True when the user's preference (or the master switch) enables this entry. */
export function isSidebarEntryEnabled(prefs: SidebarVisibilityPreferences, entry: SidebarEntryId): boolean {
  return prefs.showAllAdvanced || prefs.entries[entry] === true
}

/**
 * Whether the current bot/account can actually back this entry.
 * Every advanced entry is a Muse inspector panel, so a non-Muse bot or an active
 * account belonging to another platform never qualifies. Muse memory and Muse
 * skills additionally require a live Muse RPC bridge.
 */
export function isSidebarEntrySupported(entry: SidebarEntryId, context: SidebarEntryContext): boolean {
  if (context.botPlatformId !== 'meta-muse' || context.accountPlatformId !== 'meta-muse') return false
  if ((MUSE_ONLY_SIDEBAR_ENTRIES as readonly string[]).includes(entry) && !context.museRpcAvailable) return false
  return true
}

export function isSidebarEntryVisible(
  prefs: SidebarVisibilityPreferences,
  entry: SidebarEntryId,
  context: SidebarEntryContext
): boolean {
  return isSidebarEntryEnabled(prefs, entry) && isSidebarEntrySupported(entry, context)
}

export function visibleSidebarEntries(
  prefs: SidebarVisibilityPreferences,
  context: SidebarEntryContext
): SidebarEntryId[] {
  return SIDEBAR_ENTRY_IDS.filter((entry) => isSidebarEntryVisible(prefs, entry, context))
}

/** True when at least one entry this account supports is currently hidden by preference. */
export function hasHiddenSupportedEntries(
  prefs: SidebarVisibilityPreferences,
  context: SidebarEntryContext
): boolean {
  return SIDEBAR_ENTRY_IDS.some(
    (entry) => isSidebarEntrySupported(entry, context) && !isSidebarEntryEnabled(prefs, entry)
  )
}

/** First-run discovery hint: shown until dismissed and only while something supported is hidden. */
export function shouldShowSidebarHint(
  prefs: SidebarVisibilityPreferences,
  context: SidebarEntryContext
): boolean {
  return !prefs.hintDismissed && hasHiddenSupportedEntries(prefs, context)
}
