import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { RELAY_CONFIG_FILE_NAME } from './relay-config'
import { PeerSyncService } from './service'

const dirs: string[] = []
const running: PeerSyncService[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function memoryBox(): IdentitySecretBox {
  return {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
}

describe('corrupt relay config', () => {
  it('does not disable PeerSync when relay.json is corrupt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-corrupt-'))
    dirs.push(dir)
    writeFileSync(join(dir, RELAY_CONFIG_FILE_NAME), '{broken', 'utf8')
    const identity = PeerSyncIdentity.open(dir, memoryBox())
    const service = new PeerSyncService({
      directory: dir,
      identity,
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['a.local'],
      port: 0,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1']
    })
    running.push(service)
    const state = await service.start()
    expect(state.running).toBe(true)
    expect(state.relay.enabled).toBe(false)
    expect(state.inviteToken).toBeNull()
    expect(service.rotateInvite().inviteToken).toMatch(/^botark:\/\/peer-invite/)
  })
})
