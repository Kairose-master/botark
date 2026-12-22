import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BotGuardrails } from './bot-guardrails'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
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

function open(dir: string): PeerSyncService {
  const service = new PeerSyncService({
    directory: dir,
    identity: PeerSyncIdentity.open(dir, memoryBox()),
    bindHosts: ['127.0.0.1'],
    advertiseHosts: ['a.local'],
    port: 0,
    allowLoopback: true,
    completeIsolated: async () => 'ok',
    resolveHost: async () => ['127.0.0.1']
  })
  running.push(service)
  return service
}

describe('corrupt PeerSync stores', () => {
  it('quarantines a truncated outbox and still starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-outbox-corrupt-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'outbox.json'), '{broken', 'utf8')
    const service = open(dir)
    const state = await service.start()
    expect(state.running).toBe(true)
    expect(readdirSync(dir).some((name) => name.startsWith('outbox.json.corrupt-'))).toBe(true)
    expect(service.rotateInvite().inviteToken).toMatch(/^botark:\/\/peer-invite/)
  })

  it('quarantines one corrupt room file and keeps the healthy room', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-room-corrupt-'))
    dirs.push(dir)
    const first = open(dir)
    await first.start()
    const healthy = first.createRoom('Healthy').roomId
    const doomed = first.createRoom('Doomed').roomId
    await first.stop()
    running.splice(running.indexOf(first), 1)
    mkdirSync(join(dir, 'rooms'), { recursive: true })
    writeFileSync(join(dir, 'rooms', `${doomed}.json`), '{truncated', 'utf8')
    const second = open(dir)
    await second.start()
    const rooms = second.getState().rooms.map((room) => room.roomId)
    expect(rooms).toContain(healthy)
    expect(rooms).not.toContain(doomed)
    expect(readdirSync(join(dir, 'rooms')).some((name) => name.startsWith(`${doomed}.json.corrupt-`))).toBe(true)
    expect(second.sendRoom(healthy, 'still here').id).toEqual(expect.any(String))
  })

  it('blocks bot replies for one window after the guardrail file is corrupt, across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-guard-corrupt-'))
    dirs.push(dir)
    let now = 1_800_000_000_000
    const options = { flushDelayMs: 0, now: () => now }
    const spent = new BotGuardrails(dir, options)
    for (let index = 0; index < 10; index += 1) spent.commit('room-0001', 'cert-0001', 1)
    expect(() => spent.assert('room-0001', 'cert-0001', 1, 1)).toThrow(/rate/)
    writeFileSync(join(dir, 'bot-guardrails.json'), '{broken', 'utf8')
    expect(() => new BotGuardrails(dir, options).assert('room-0001', 'cert-0001', 1, 1)).toThrow(/damaged/)
    expect(readdirSync(dir).some((name) => name.startsWith('bot-guardrails.json.corrupt-'))).toBe(true)
    now += 59 * 60_000
    const reopened = new BotGuardrails(dir, options)
    expect(() => reopened.assert('room-0001', 'cert-0001', 1, 1)).toThrow(/damaged/)
    now += 2 * 60_000
    expect(() => reopened.assert('room-0001', 'cert-0001', 1, 1)).not.toThrow()
  })

  it('leaves a file it cannot read in place instead of starting empty', () => {
    for (const name of ['outbox.json', 'bot-guardrails.json', 'bot-certs.json']) {
      const dir = mkdtempSync(join(tmpdir(), 'peersync-unreadable-'))
      dirs.push(dir)
      // Reading a directory fails with a file-system error, like a lock or a permission problem.
      mkdirSync(join(dir, name))
      expect(() => open(dir), name).toThrow(expect.objectContaining({ code: 'store-corrupt' }))
      expect(existsSync(join(dir, name)), name).toBe(true)
      expect(readdirSync(dir).some((entry) => entry.includes('.corrupt-')), name).toBe(false)
    }
  })
})
