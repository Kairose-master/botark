/**
 * Optional self-hosted relay settings. Disabled by default.
 * Written with `writeJsonAtomic` at mode 0600 under the PeerSync directory.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { normalizeRelayUrl } from './relay/url'

export const RELAY_CONFIG_FILE_NAME = 'relay.json'

export type RelayStatus = 'off' | 'connecting' | 'registered' | 'error'

export interface RelayConfig {
  enabled: boolean
  url: string | null
}

export interface RelayStateView {
  enabled: boolean
  url: string | null
  status: RelayStatus
  error: string | null
}

const FILE_VERSION = 1

export class RelayConfigStore {
  private readonly path: string
  private config: RelayConfig = { enabled: false, url: null }

  constructor(directory: string) {
    this.path = join(directory, RELAY_CONFIG_FILE_NAME)
    this.load()
  }

  get(): RelayConfig {
    return { enabled: this.config.enabled, url: this.config.url }
  }

  save(enabled: boolean, url: string | null): RelayConfig {
    if (typeof enabled !== 'boolean') throw new PeerSyncError('dial', 'Relay enabled flag must be a boolean')
    let normalized: string | null = null
    if (url !== null && url !== '') {
      if (typeof url !== 'string') throw new PeerSyncError('dial', 'Relay URL must be a string')
      normalized = normalizeRelayUrl(url).href
    }
    if (enabled && !normalized) throw new PeerSyncError('dial', 'Relay URL is required when the relay is enabled')
    this.config = { enabled, url: normalized }
    writeJsonAtomic(this.path, { version: FILE_VERSION, enabled, url: normalized }, 0o600)
    return this.get()
  }

  clear(): RelayConfig {
    this.config = { enabled: false, url: null }
    writeJsonAtomic(this.path, { version: FILE_VERSION, enabled: false, url: null }, 0o600)
    return this.get()
  }

  private load(): void {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new PeerSyncError('store-unreadable', 'Relay config is unreadable', { cause: error })
    }
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      throw new PeerSyncError('store-corrupt', 'Relay config is not valid JSON')
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PeerSyncError('store-corrupt', 'Relay config is invalid')
    }
    const record = raw as Record<string, unknown>
    if (record.version !== FILE_VERSION || typeof record.enabled !== 'boolean') {
      throw new PeerSyncError('store-corrupt', 'Relay config is invalid')
    }
    if (record.url !== null && typeof record.url !== 'string') {
      throw new PeerSyncError('store-corrupt', 'Relay config is invalid')
    }
    const url = typeof record.url === 'string' && record.url !== '' ? normalizeRelayUrl(record.url).href : null
    this.config = { enabled: record.enabled === true && url !== null, url }
  }
}
