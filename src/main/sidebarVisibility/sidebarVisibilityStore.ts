import { chmodSync } from 'node:fs'
import {
  applySidebarVisibilityRequest,
  cloneSidebarVisibility,
  defaultSidebarVisibility,
  parseSidebarVisibilityPreferences,
  toSidebarVisibilityDocument,
  type SidebarVisibilityPreferences,
  type SidebarVisibilityRequest
} from '@shared/sidebarVisibility'
import { JsonStoreReadError, readJsonFile, writeJsonAtomic } from '../jsonFile'

/**
 * Main-process owner of sidebar entry visibility preferences.
 *
 * Persists atomically with mode `0600`. A corrupt or wrongly typed file is
 * moved aside by `readJsonFile` and the store falls back to safe defaults; a
 * transient read error (`JsonStoreReadError`) yields defaults without caching
 * or overwriting the existing file until a write actually happens.
 */
export class SidebarVisibilityStore {
  private cache: SidebarVisibilityPreferences | undefined

  constructor(readonly filePath: string) {}

  get(): SidebarVisibilityPreferences {
    if (this.cache) return cloneSidebarVisibility(this.cache)
    let raw: unknown
    try {
      raw = readJsonFile<unknown>(this.filePath, undefined, (value) => parseSidebarVisibilityPreferences(value) !== null)
    } catch (error) {
      if (!(error instanceof JsonStoreReadError)) throw error
      return defaultSidebarVisibility()
    }
    if (raw !== undefined && process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    this.cache = parseSidebarVisibilityPreferences(raw) ?? defaultSidebarVisibility()
    return cloneSidebarVisibility(this.cache)
  }

  apply(request: SidebarVisibilityRequest): SidebarVisibilityPreferences {
    const current = this.get()
    if (request.op === 'get') return current
    const next = applySidebarVisibilityRequest(current, request)
    writeJsonAtomic(this.filePath, toSidebarVisibilityDocument(next), 0o600)
    this.cache = next
    return cloneSidebarVisibility(next)
  }
}
