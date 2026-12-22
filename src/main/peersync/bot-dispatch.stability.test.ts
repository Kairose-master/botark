import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

function open(completeIsolated: (accountId: string, prompt: string, signal: AbortSignal) => Promise<string>, timeoutMs = 40): PeerSyncService {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-dispatch-stab-'))
  dirs.push(dir)
  const service = new PeerSyncService({
    directory: dir,
    identity: PeerSyncIdentity.open(dir, memoryBox()),
    completeIsolated,
    isolatedDispatchTimeoutMs: timeoutMs
  })
  running.push(service)
  return service
}

describe('isolated dispatch stability', () => {
  it('clears a hung dispatch so the owner can retry and sees a timeout', async () => {
    let hang = true
    const service = open(async () => {
      if (hang) return new Promise(() => undefined)
      return 'recovered'
    })
    const roomId = service.createRoom('Solo').roomId
    const { certId } = service.attachBot(roomId, 'Helper', 'gemini-a', 'gemini')
    await expect(service.dispatchBot(roomId, certId)).rejects.toThrow(/timed out/)
    expect(service.getState().botApprovals).toEqual([])
    hang = false
    await expect(service.dispatchBot(roomId, certId)).resolves.toEqual({ approvalId: expect.any(String) })
    expect(service.getState().botApprovals).toHaveLength(1)
  })

  it('ends the provider call on timeout before the bot can run again', async () => {
    const signals: AbortSignal[] = []
    const service = open((_accountId, _prompt, signal) => {
      signals.push(signal)
      return new Promise(() => undefined)
    })
    const roomId = service.createRoom('Solo').roomId
    const { certId } = service.attachBot(roomId, 'Helper', 'gemini-a')
    await expect(service.dispatchBot(roomId, certId)).rejects.toThrow(/timed out/)
    expect(signals[0]?.aborted).toBe(true)
    const retry = service.dispatchBot(roomId, certId)
    expect(signals[1]?.aborted).toBe(false)
    await expect(retry).rejects.toThrow(/timed out/)
  })

  it('surfaces a provider failure and does not leave an approval behind', async () => {
    const service = open(async () => {
      throw new Error('provider down')
    }, 1_000)
    const roomId = service.createRoom('Solo').roomId
    const { certId } = service.attachBot(roomId, 'Helper', 'gemini-a')
    await expect(service.dispatchBot(roomId, certId)).rejects.toThrow(/provider down/)
    expect(service.getState().botApprovals).toEqual([])
    await expect(service.dispatchBot(roomId, certId)).rejects.toThrow(/provider down/)
  })

  it('rejects an unsupported adapter at attach and never stores a Gemini fallback', () => {
    const service = open(async () => 'nope', 1_000)
    const roomId = service.createRoom('Solo').roomId
    expect(() => service.attachBot(roomId, 'Helper', 'hermes-a', 'hermes')).toThrow(/Hermes/)
    expect(() => service.attachBot(roomId, 'Helper', 'web-a', 'gemini-web')).toThrow(/Gemini Web/)
    expect(service.getState().localBots).toEqual([])
    expect(service.attachBot(roomId, 'Qwen helper', 'qwen-a', 'qwen').certId).toEqual(expect.any(String))
  })

  it('cancels an in-flight dispatch on stop and leaves no approval', async () => {
    const service = open(() => new Promise(() => undefined), 5_000)
    const roomId = service.createRoom('Solo').roomId
    const { certId } = service.attachBot(roomId, 'Helper', 'gemini-a')
    const pending = service.dispatchBot(roomId, certId)
    await service.stop()
    await expect(pending).rejects.toThrow(/cancelled|timed out|not running|dispatch/i)
    expect(service.getState().botApprovals).toEqual([])
  })

  it('keeps platform and account ids off the wire after a Gemini attach', () => {
    const service = open(async () => 'ok', 1_000)
    const roomId = service.createRoom('Solo').roomId
    service.attachBot(roomId, 'Helper', 'gemini-a', 'gemini')
    const dir = dirs[dirs.length - 1]!
    const stored = readFileSync(join(dir, 'bot-certs.json'), 'utf8')
    expect(stored).toContain('"accountId"')
    expect(stored).toContain('"platformId"')
    const state = JSON.stringify(service.getState())
    expect(state).not.toContain('gemini-a')
    expect(state).not.toContain('"platformId"')
  })
})
