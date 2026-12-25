/**
 * Preferred PeerSync listen port, plus a bounded fallback when that port is taken.
 *
 * The last successful port is stored per profile so two desktops on one machine
 * keep the ports they paired with, including after a restart in the other order.
 * Port 19472 stays reserved for mobile sync, and the fallback window skips the
 * default self-hosted relay port.
 */
import { join } from 'node:path'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { MOBILE_SYNC_PORT } from './endpoints'
import { PEER_SYNC_PORT } from './limits'
import { RELAY_DEFAULT_PORT } from './relay/limits'

export const LISTEN_PORT_FILE_NAME = 'listen.json'
/** Preferred port plus the next free ports tried after EADDRINUSE. */
export const PEER_SYNC_PORT_ATTEMPTS = 32
/** Lower ports need elevated privileges, so a saved one would fail every start with EACCES. */
const MIN_LISTEN_PORT = 1024
const FILE_VERSION = 1

export function isPeerSyncListenPort(port: number): boolean {
  return Number.isSafeInteger(port) && port >= MIN_LISTEN_PORT && port <= 65535 && port !== MOBILE_SYNC_PORT
}

/**
 * Ports to try, in order. Port 0 stays a single OS-assigned bind.
 * A saved port is tried first so a profile keeps the endpoint peers already stored.
 */
export function peerSyncListenPorts(requested: number, persisted: number | null): number[] {
  if (requested === 0) return [0]
  const ports: number[] = []
  const add = (port: number) => {
    if (!isPeerSyncListenPort(port) || ports.includes(port)) return
    ports.push(port)
  }
  if (persisted !== null) add(persisted)
  add(requested)
  for (let port = requested + 1; ports.length < PEER_SYNC_PORT_ATTEMPTS && port <= 65535; port += 1) {
    if (port !== RELAY_DEFAULT_PORT) add(port)
  }
  return ports
}

/** Same host, preferred port and the fallback window, for a peer whose saved port refused the dial. */
export function peerSyncRecoveryPorts(): number[] {
  return peerSyncListenPorts(PEER_SYNC_PORT, null)
}

export function formatPeerEndpoint(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

export class ListenPortStore {
  private readonly path: string

  constructor(directory: string) {
    this.path = join(directory, LISTEN_PORT_FILE_NAME)
  }

  /** The file is only a hint, so an unreadable one never blocks the start. */
  load(): number | null {
    let raw: unknown
    try {
      raw = readJsonFile<unknown>(this.path, null, isListenDocument)
    } catch (error) {
      console.warn('[peersync] could not read the saved listen port', error instanceof Error ? error.message : error)
      return null
    }
    if (raw === null) return null
    const port = (raw as { port: number }).port
    return isPeerSyncListenPort(port) ? port : null
  }

  save(port: number): void {
    if (!isPeerSyncListenPort(port)) return
    try {
      writeJsonAtomic(this.path, { version: FILE_VERSION, port }, 0o600)
    } catch (error) {
      console.warn('[peersync] could not persist listen port', error instanceof Error ? error.message : error)
    }
  }
}

function isListenDocument(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  return record.version === FILE_VERSION && typeof record.port === 'number'
}
