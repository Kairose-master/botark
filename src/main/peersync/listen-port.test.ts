import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MOBILE_SYNC_PORT } from './endpoints'
import { ListenPortStore, peerSyncListenPorts, peerSyncRecoveryPorts } from './listen-port'
import { PEER_SYNC_PORT } from './limits'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerSync listen ports', () => {
  it('prefers a saved port, then the requested port, and never offers 19472 or port 0 fallbacks', () => {
    expect(peerSyncListenPorts(0, 38472)).toEqual([0])
    expect(peerSyncListenPorts(PEER_SYNC_PORT, null)[0]).toBe(PEER_SYNC_PORT)
    expect(peerSyncListenPorts(PEER_SYNC_PORT, 38472).slice(0, 3)).toEqual([38472, PEER_SYNC_PORT, 38473])
    expect(peerSyncListenPorts(PEER_SYNC_PORT, null)).not.toContain(MOBILE_SYNC_PORT)
    expect(peerSyncRecoveryPorts()[0]).toBe(PEER_SYNC_PORT)
    expect(peerSyncRecoveryPorts()).not.toContain(MOBILE_SYNC_PORT)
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
