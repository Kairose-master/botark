import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MOBILE_SYNC_PORT } from './endpoints'
import { ListenPortStore, LISTEN_PORT_FILE_NAME, peerSyncListenPorts, peerSyncRecoveryPorts } from './listen-port'
import { PEER_SYNC_PORT } from './limits'
import { RELAY_DEFAULT_PORT } from './relay/limits'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerSync listen ports', () => {
  it('prefers a saved port, then the requested port, and never offers 19472 or port 0 fallbacks', () => {
    expect(peerSyncListenPorts(0, 38472)).toEqual([0])
    expect(peerSyncListenPorts(PEER_SYNC_PORT, null)[0]).toBe(PEER_SYNC_PORT)
    expect(peerSyncListenPorts(PEER_SYNC_PORT, 38480).slice(0, 3)).toEqual([38480, PEER_SYNC_PORT, 38473])
    expect(peerSyncListenPorts(PEER_SYNC_PORT, null)).not.toContain(MOBILE_SYNC_PORT)
    expect(peerSyncRecoveryPorts()[0]).toBe(PEER_SYNC_PORT)
    expect(peerSyncRecoveryPorts()).not.toContain(MOBILE_SYNC_PORT)
  })

  it('keeps the default relay port out of the fallback and recovery windows', () => {
    expect(peerSyncListenPorts(PEER_SYNC_PORT, null)).not.toContain(RELAY_DEFAULT_PORT)
    expect(peerSyncRecoveryPorts()).not.toContain(RELAY_DEFAULT_PORT)
    expect(peerSyncRecoveryPorts()).toHaveLength(32)
  })

  it('ignores a saved privileged port', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-listen-'))
    dirs.push(dir)
    for (const port of [1, 443, 1023]) {
      writeFileSync(join(dir, LISTEN_PORT_FILE_NAME), JSON.stringify({ version: 1, port }))
      expect(new ListenPortStore(dir).load()).toBeNull()
    }
    expect(peerSyncListenPorts(PEER_SYNC_PORT, 443)[0]).toBe(PEER_SYNC_PORT)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('treats an unreadable file as no saved port', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-listen-'))
    dirs.push(dir)
    const store = new ListenPortStore(dir)
    store.save(38480)
    chmodSync(join(dir, LISTEN_PORT_FILE_NAME), 0o000)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.load()).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  it('remembers the bound port for that profile directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-listen-'))
    dirs.push(dir)
    const store = new ListenPortStore(dir)
    expect(store.load()).toBeNull()
    store.save(38472)
    expect(new ListenPortStore(dir).load()).toBe(38472)
    store.save(MOBILE_SYNC_PORT)
    expect(new ListenPortStore(dir).load()).toBe(38472)
  })
})
