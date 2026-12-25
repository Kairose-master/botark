import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PeerSyncError } from './errors'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { decodeInvite } from './invite'
import { PeerSyncService } from './service'

class FakeHttpServer extends EventEmitter {
  listening = false
  closed = false
  boundHost: string | null = null
  boundPort: number | null = null
  readonly listenCalls: Array<{ port: number; host: string }> = []

  listen(port: number, host: string): this {
    this.listenCalls.push({ port, host })
    setImmediate(() => {
      const error = httpState.bindError(host, port)
      if (error) {
        this.emit('error', error)
        return
      }
      this.listening = true
      this.boundHost = host
      this.boundPort = port === 0 ? httpState.nextPort++ : port
      this.emit('listening')
    })
    return this
  }

  address(): { address: string; family: string; port: number } | null {
    if (!this.listening || this.boundHost === null || this.boundPort === null) return null
    return { address: this.boundHost, family: this.boundHost.includes(':') ? 'IPv6' : 'IPv4', port: this.boundPort }
  }

  close(callback?: (error?: Error) => void): this {
    this.listening = false
    this.closed = true
    if (callback) setImmediate(() => callback())
    return this
  }
}

const httpState = vi.hoisted(() => ({
  servers: [] as FakeHttpServer[],
  nextPort: 45000,
  bindError: (_host: string, _port: number): NodeJS.ErrnoException | null => null
}))

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    createServer: () => {
      const server = new FakeHttpServer()
      httpState.servers.push(server)
      return server as unknown as HttpServer
    }
  }
})

const dirs: string[] = []
const running: PeerSyncService[] = []
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  httpState.servers = []
  httpState.nextPort = 45000
  httpState.bindError = () => null
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  warnSpy.mockRestore()
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

function boot(bindHosts: readonly string[], port = 38471): PeerSyncService {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-listener-'))
  dirs.push(dir)
  const box: IdentitySecretBox = {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([1]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
  const identity = PeerSyncIdentity.open(dir, box)
  const service = new PeerSyncService({ directory: dir, identity, bindHosts, port })
  running.push(service)
  return service
}

function internals(service: PeerSyncService): {
  http: HttpServer[]
  wss: unknown
  timers: Set<unknown>
} {
  return service as unknown as {
    http: HttpServer[]
    wss: unknown
    timers: Set<unknown>
  }
}

describe('PeerSync listener bind fault tolerance (#282)', () => {
  it('starts and advertises only healthy hosts when another bind fails with EADDRNOTAVAIL', async () => {
    httpState.bindError = (host) => host === '100.89.42.7'
      ? errno('EADDRNOTAVAIL', 'listen EADDRNOTAVAIL: address not available 100.89.42.7:38471')
      : null
    const service = boot(['192.168.1.23', '100.89.42.7'])
    const state = await service.start()
    expect(state.running).toBe(true)
    expect(state.hosts).toEqual(['192.168.1.23'])
    expect(state.port).toBe(38471)
    expect(httpState.servers).toHaveLength(2)
    const [healthy, failed] = httpState.servers
    expect(healthy!.listening).toBe(true)
    expect(healthy!.closed).toBe(false)
    expect(failed!.closed).toBe(true)
    expect(failed!.listenerCount('upgrade')).toBe(0)
    expect(failed!.listenerCount('error')).toBe(0)
    expect(failed!.listenerCount('listening')).toBe(0)
    expect(warnSpy).toHaveBeenCalledTimes(1)

    const invite = decodeInvite(service.rotateInvite().inviteToken!)
    expect(invite.endpoints).toEqual(['192.168.1.23:38471'])

    await service.stop()
    expect(healthy!.closed).toBe(true)
    expect(internals(service).http).toEqual([])
    expect(internals(service).wss).toBeNull()
    expect(service.getState().running).toBe(false)
  })

  it('keeps the first bound port when the first host fails and a later host binds port 0', async () => {
    httpState.bindError = (host) => host === '192.168.1.23'
      ? errno('EADDRNOTAVAIL', 'listen EADDRNOTAVAIL: address not available 192.168.1.23')
      : null
    const service = boot(['192.168.1.23', '100.89.42.7'], 0)
    const state = await service.start()
    expect(state.running).toBe(true)
    expect(state.hosts).toEqual(['100.89.42.7'])
    expect(state.port).toBe(45000)
    expect(httpState.servers[1]!.listenCalls).toEqual([{ port: 0, host: '100.89.42.7' }])
  })

  it('rethrows the first bind error and closes all listeners when every bind fails', async () => {
    httpState.bindError = (host) => host === '192.168.1.23'
      ? errno('EADDRNOTAVAIL', 'listen EADDRNOTAVAIL: address not available 192.168.1.23:38471')
      : errno('EADDRINUSE', 'listen EADDRINUSE: address already in use 100.89.42.7:38471')
    const service = boot(['192.168.1.23', '100.89.42.7'])
    await expect(service.start()).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' })
    expect(httpState.servers).toHaveLength(2)
    for (const server of httpState.servers) {
      expect(server.closed).toBe(true)
      expect(server.listening).toBe(false)
      expect(server.eventNames()).toEqual([])
    }
    expect(internals(service).http).toEqual([])
    expect(internals(service).wss).toBeNull()
    expect(internals(service).timers.size).toBe(0)
    expect(service.getState()).toMatchObject({ running: false, port: null, hosts: [] })

    httpState.bindError = () => null
    const recovered = await service.start()
    expect(recovered.running).toBe(true)
    expect(recovered.hosts).toEqual(['192.168.1.23', '100.89.42.7'])
  })

  it('falls back to the next free port only when every bind fails with EADDRINUSE', async () => {
    httpState.bindError = (_host, port) => port === 38471
      ? errno('EADDRINUSE', 'listen EADDRINUSE: address already in use 192.168.1.23:38471')
      : null
    const service = boot(['192.168.1.23'])
    const state = await service.start()
    expect(state.running).toBe(true)
    // 38472 is the default self-hosted relay port, so the fallback window skips it.
    expect(state.port).toBe(38473)
    expect(state.hosts).toEqual(['192.168.1.23'])
    const invite = decodeInvite(service.rotateInvite().inviteToken!)
    expect(invite.endpoints).toEqual(['192.168.1.23:38473'])
    expect(httpState.servers[0]!.closed).toBe(true)
    expect(httpState.servers[1]!.listening).toBe(true)
  })

  it('does not fall back when a bind fails with an error other than EADDRINUSE', async () => {
    httpState.bindError = () => errno('EACCES', 'listen EACCES: permission denied 192.168.1.23:38471')
    const service = boot(['192.168.1.23'])
    await expect(service.start()).rejects.toMatchObject({ code: 'EACCES' })
    expect(httpState.servers).toHaveLength(1)
    expect(httpState.servers[0]!.closed).toBe(true)
    expect(service.getState()).toMatchObject({ running: false, port: null, hosts: [] })
  })

  it('throws cleanly when no candidate hosts can be bound', async () => {
    const service = boot([])
    await expect(service.start()).rejects.toThrow(PeerSyncError)
    expect(internals(service).http).toEqual([])
    expect(internals(service).wss).toBeNull()
    expect(service.getState()).toMatchObject({ running: false, port: null, hosts: [] })
  })

  it('rejects non-dialable bind hosts before opening any server', async () => {
    const service = boot(['0.0.0.0'])
    await expect(service.start()).rejects.toThrow(PeerSyncError)
    expect(httpState.servers).toHaveLength(0)
  })

  it('exposes this desktop\'s stable peerId across invite rotation and stop', async () => {
    const service = boot(['192.168.1.23'])
    const ownPeerId = service.getState().peerId
    expect(ownPeerId).toMatch(/^[A-Za-z0-9_-]{43}$/)
    await service.start()
    const first = service.rotateInvite()
    const rotated = service.rotateInvite()
    expect(first.inviteToken).not.toBe(rotated.inviteToken)
    expect(decodeInvite(first.inviteToken!).peerId).toBe(ownPeerId)
    expect(decodeInvite(rotated.inviteToken!).peerId).toBe(ownPeerId)
    expect(rotated.peerId).toBe(ownPeerId)
    await service.stop()
    expect(service.getState().peerId).toBe(ownPeerId)
  })
})
