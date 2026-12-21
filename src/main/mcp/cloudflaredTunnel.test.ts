import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  spawn: vi.fn(),
  existsSync: vi.fn(() => true)
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: state.spawn
}))
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: state.existsSync
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/botark-cloudflared-test' }
}))

const {
  normalizeCloudflaredTunnelToken,
  normalizeNamedTunnelPublicUrl,
  startCloudflaredNamedTunnel,
  startCloudflaredQuickTunnel,
  stopCloudflaredTunnel
} = await import('./cloudflaredTunnel')

function fakeProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn(function (this: { killed: boolean }, _sig?: string) {
      this.killed = true
      return true
    })
  })
  state.spawn.mockReturnValue(proc)
  return proc
}

beforeEach(() => {
  state.spawn.mockReset()
  state.existsSync.mockReset()
  state.existsSync.mockReturnValue(true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('startCloudflaredQuickTunnel', () => {
  it('detects a quick-tunnel URL split across multiple stderr chunks', async () => {
    const proc = fakeProcess()
    const pending = startCloudflaredQuickTunnel('http://127.0.0.1:8797')

    proc.stderr.write('2026-12-19T00:00:00Z INF |  Your quick Tunnel has been created! Visit it at:\n')
    proc.stderr.write('2026-12-19T00:00:00Z INF |  https://split-chunk-')
    await new Promise((resolve) => setTimeout(resolve, 5))
    proc.stderr.write('host.trycloud')
    await new Promise((resolve) => setTimeout(resolve, 5))
    proc.stderr.write('flare.com  |\n')

    await expect(pending).resolves.toMatchObject({
      publicUrl: 'https://split-chunk-host.trycloudflare.com',
      proc
    })
    expect(proc.kill).not.toHaveBeenCalled()
  })

  it('bounds buffered tunnel output while still matching a URL emitted after verbose logs', async () => {
    const proc = fakeProcess()
    const pending = startCloudflaredQuickTunnel('http://127.0.0.1:8797')

    for (let i = 0; i < 300; i++) {
      proc.stdout.write(`2026-12-19T00:00:00Z INF verbose diagnostic line ${i} ${'x'.repeat(512)}\n`)
    }
    proc.stdout.write('prefix https://after-verbose-logs.try')
    proc.stdout.write('cloudflare.com suffix')

    await expect(pending).resolves.toMatchObject({
      publicUrl: 'https://after-verbose-logs.trycloudflare.com'
    })
  })
})

function makeTunnelToken(): string {
  return Buffer.from(
    JSON.stringify({
      a: '0123456789abcdef0123456789abcdef',
      t: '11111111-2222-4333-8444-555555555555',
      s: Buffer.alloc(32, 7).toString('base64')
    }),
    'utf8'
  ).toString('base64')
}

describe('named Cloudflare Tunnel validation & lifecycle (#245)', () => {
  it('validates HTTPS public origins strictly without paths, credentials, or queries', () => {
    expect(normalizeNamedTunnelPublicUrl('mcp.example.com')).toBe('https://mcp.example.com')
    expect(normalizeNamedTunnelPublicUrl('https://mcp.example.com/')).toBe('https://mcp.example.com')
    expect(normalizeNamedTunnelPublicUrl('https://mcp.example.com/mcp')).toBe('https://mcp.example.com')
    for (const bad of [
      '',
      'http://mcp.example.com',
      'https://user:pass@mcp.example.com',
      'https://mcp.example.com/other/path',
      'https://mcp.example.com/?token=secret',
      'https://mcp.example.com/#frag'
    ]) {
      expect(() => normalizeNamedTunnelPublicUrl(bad)).toThrow()
    }
  })

  it('validates tunnel tokens and never echoes invalid secret material in errors', () => {
    const raw = makeTunnelToken()
    expect(normalizeCloudflaredTunnelToken(raw)).toBe(raw)
    expect(normalizeCloudflaredTunnelToken(`cloudflared tunnel run --token ${raw}`)).toBe(raw)
    for (const bad of ['', 'not-a-token-secret-value-1234567890', Buffer.from('{"a":"x"}').toString('base64')]) {
      expect(() => normalizeCloudflaredTunnelToken(bad)).toThrow()
      try {
        normalizeCloudflaredTunnelToken(bad)
      } catch (err) {
        expect(String(err)).not.toContain(bad || '___')
      }
    }
  })

  it('passes the tunnel token via sanitized env (never argv) and resolves once connected', async () => {
    const proc = fakeProcess()
    const token = makeTunnelToken()
    const prevSecret = process.env['BOTARK_DISPATCH_TOKEN']
    process.env['BOTARK_DISPATCH_TOKEN'] = 'must-not-leak-into-cloudflared-env'
    try {
      const pending = startCloudflaredNamedTunnel({
        localUrl: 'http://127.0.0.1:8797',
        publicUrl: 'https://mcp.example.com',
        tunnelToken: token
      })
      const [binary, args, options] = state.spawn.mock.calls[0]!
      expect(binary).toMatch(/cloudflared/)
      expect(args).toEqual(['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8797', 'run'])
      expect(JSON.stringify(args)).not.toContain(token)
      expect(options.env['TUNNEL_TOKEN']).toBe(token)
      expect(options.env['BOTARK_DISPATCH_TOKEN']).toBeUndefined()

      proc.stderr.write('2026-12-21T00:00:00Z INF Starting tunnel tunnelID=11111111-2222-4333-8444-555555555555\n')
      proc.stderr.write('2026-12-21T00:00:01Z INF Registered tunnel connection connIndex=0\n')

      await expect(pending).resolves.toEqual({ publicUrl: 'https://mcp.example.com', proc })
      expect(proc.kill).not.toHaveBeenCalled()

      stopCloudflaredTunnel(proc as never)
      expect(proc.kill).toHaveBeenCalledTimes(1)
    } finally {
      if (prevSecret === undefined) delete process.env['BOTARK_DISPATCH_TOKEN']
      else process.env['BOTARK_DISPATCH_TOKEN'] = prevSecret
    }
  })

  it('kills cloudflared and redacts the token from errors when startup fails or times out', async () => {
    const proc = fakeProcess()
    const token = makeTunnelToken()
    const pending = startCloudflaredNamedTunnel({
      localUrl: 'http://127.0.0.1:8797',
      publicUrl: 'https://mcp.example.com',
      tunnelToken: token
    })
    proc.stderr.write(`ERR failed to parse token ${token}\n`)
    proc.emit('exit', 1, null)
    await expect(pending).rejects.toThrow()
    await pending.catch((err: unknown) => {
      expect(String(err)).not.toContain(token)
    })
    expect(proc.kill).toHaveBeenCalled()
  })
})

describe('cloudflared startup cancellation & SIGKILL escalation (#247 review)', () => {
  it('aborts an in-flight quick tunnel immediately, kills the child, and escalates to SIGKILL if it ignores SIGTERM', async () => {
    vi.useFakeTimers()
    try {
      const proc = fakeProcess()
      proc.kill.mockImplementation((sig?: string) => {
        proc.killed = true
        if (sig === 'SIGKILL') proc.exitCode = 137
        return true
      })
      const controller = new AbortController()
      const pending = startCloudflaredQuickTunnel('http://127.0.0.1:8797', { signal: controller.signal })
      proc.stderr.write('2026-12-21T00:00:00Z INF Starting quick tunnel\n')
      controller.abort()
      await expect(pending).rejects.toThrow()
      expect(proc.kill).toHaveBeenCalledWith()
      vi.advanceTimersByTime(2_100)
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL')
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts an in-flight named tunnel immediately without waiting for the 30s startup timeout', async () => {
    const proc = fakeProcess()
    const controller = new AbortController()
    const pending = startCloudflaredNamedTunnel(
      {
        localUrl: 'http://127.0.0.1:8797',
        publicUrl: 'https://mcp.example.com',
        tunnelToken: makeTunnelToken()
      },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(proc.kill).toHaveBeenCalledTimes(1)
  })

  it('escalates quick-tunnel startup failure cleanup via stopCloudflaredTunnel', async () => {
    vi.useFakeTimers()
    try {
      const proc = fakeProcess()
      proc.kill.mockImplementation((sig?: string) => {
        proc.killed = true
        if (sig === 'SIGKILL') proc.exitCode = 137
        return true
      })
      const pending = startCloudflaredQuickTunnel('http://127.0.0.1:8797')
      const assertion = expect(pending).rejects.toThrow()
      proc.emit('exit', 1, null)
      await assertion
      expect(proc.kill).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(2_100)
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL')
    } finally {
      vi.useRealTimers()
    }
  })
})
