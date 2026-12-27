import { parseUpdatePromptPreferences, type UpdatePromptPreferences } from '@shared/updatePrompt'
import { JsonStoreReadError, readJsonFile, writeJsonAtomic } from './jsonFile'

/**
 * Persists update-prompt preferences (`skippedVersion`, snooze) as an atomic 0600 JSON file.
 * Corrupt or wrongly-typed files are moved aside by `readJsonFile` and fall back to defaults;
 * a transient read error yields defaults without overwriting the existing file until a write occurs.
 */
export class UpdatePromptStore {
  private cache: UpdatePromptPreferences | undefined

  constructor(readonly filePath: string) {}

  load(): UpdatePromptPreferences {
    if (this.cache) return { ...this.cache }
    try {
      this.cache = readJsonFile<UpdatePromptPreferences>(
        this.filePath,
        {},
        (raw) => parseUpdatePromptPreferences(raw) !== null
      )
    } catch (error) {
      if (!(error instanceof JsonStoreReadError)) throw error
      return {}
    }
    return { ...this.cache }
  }

  save(prefs: UpdatePromptPreferences): void {
    const validated = parseUpdatePromptPreferences(prefs) ?? {}
    writeJsonAtomic(this.filePath, validated, 0o600)
    this.cache = validated
  }
}
