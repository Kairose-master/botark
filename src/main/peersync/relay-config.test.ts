import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RELAY_CONFIG_FILE_NAME, RelayConfigStore } from './relay-config'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('relay config persistence', () => {
  it('defaults off and writes mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    const store = new RelayConfigStore(dir)
    expect(store.get()).toEqual({ enabled: false, url: null })
    store.save(true, 'ws://127.0.0.1:38472/peer-sync-relay/v1')
    const path = join(dir, RELAY_CONFIG_FILE_NAME)
    expect(JSON.parse(readFileSync(path, 'utf8')).enabled).toBe(true)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(() => store.save(true, 'ws://8.8.8.8:38472/peer-sync-relay/v1')).toThrow(/ws:/i)
    store.clear()
    expect(store.get().enabled).toBe(false)
  })

  it('quarantines a corrupt relay.json and falls back to relay-off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    writeFileSync(join(dir, RELAY_CONFIG_FILE_NAME), '{not json', 'utf8')
    const store = new RelayConfigStore(dir)
    expect(store.get()).toEqual({ enabled: false, url: null })
    expect(readdirSync(dir).some((name) => name.startsWith('relay.json.corrupt-'))).toBe(true)
  })
})
