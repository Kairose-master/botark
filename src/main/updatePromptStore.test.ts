import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UpdatePromptStore } from './updatePromptStore'

describe('UpdatePromptStore', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-update-prefs-'))
    filePath = join(dir, 'update-preferences.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns empty preferences when no file exists', () => {
    expect(new UpdatePromptStore(filePath).load()).toEqual({})
  })

  it('persists atomically with mode 0600 and leaves no temp files behind', () => {
    const store = new UpdatePromptStore(filePath)
    store.save({ skippedVersion: 'v1.4.0' })

    // Windows honors only the read-only bit of `mode` (see jsonFile.ts).
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(dir)).toEqual(['update-preferences.json'])
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ skippedVersion: '1.4.0' })
    expect(new UpdatePromptStore(filePath).load()).toEqual({ skippedVersion: '1.4.0' })
  })

  it('recovers from a corrupt JSON file by moving it aside and falling back to defaults', () => {
    writeFileSync(filePath, '{not valid json', 'utf8')
    expect(new UpdatePromptStore(filePath).load()).toEqual({})
    const files = readdirSync(dir)
    expect(files.some((name) => name.startsWith('update-preferences.json.corrupt-'))).toBe(true)
    expect(files).not.toContain('update-preferences.json')
  })

  it('recovers from valid JSON with unknown or wrongly typed values', () => {
    writeFileSync(filePath, JSON.stringify({ skippedVersion: 'banana', snoozedUntil: 'later' }), 'utf8')
    const store = new UpdatePromptStore(filePath)
    expect(store.load()).toEqual({})
    // A subsequent save writes a clean, valid file.
    store.save({ snoozedVersion: '2.0.0', snoozedUntil: 42 })
    expect(new UpdatePromptStore(filePath).load()).toEqual({ snoozedVersion: '2.0.0', snoozedUntil: 42 })
  })

  it('drops invalid fields on save instead of writing them to disk', () => {
    const store = new UpdatePromptStore(filePath)
    store.save({ skippedVersion: 'not-a-version', snoozedUntil: 5 } as never)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({})
  })
})
