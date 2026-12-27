import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import type { NetworkInterfaceInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetworkInterfaceMap } from '../mobileSync/mobileSyncBindPolicy'

const mocks = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US' }
}))

import {
  buildTailscaleServeMcpUrl,
  detectTailscaleStatus,
  discoverTailscaleIpv4,
  findServeProxyForPort,
  hasExtraServeHandlersOnPort,
  isDispatchTailscaleRemoteAllowed,
  isFunnelEnabledForPort,
  isTailscaleIpv4,
  normalizeTailscaleDnsName,
  parseTailscaleServeStatusJson,
  parseTailscaleStatusJson,
  readTailscaleServeMarker,
  runTailscaleCli,
  setupTailscaleServe,
  tailscaleServeMarkerPath,
  teardownTailscaleServe,
  validateTailscaleArgv,
  writeTailscaleServeMarker,
  type TailscaleCliRunResult,
  type TailscaleCliRunner
} from './tailscaleTunnel'

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  }
}

function v6(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/64`,
    scopeid: 0
  }
}

const TS_IFACES: NetworkInterfaceMap = {
  lo0: [v4('127.0.0.1', true), v6('::1', true)],
  en0: [v4('192.168.1.24'), v6('fe80::1%en0')],
  utun3: [v4('100.101.102.103'), v6('fd7a:115c:a1e0::ab12%utun3')]
}

const NO_TS_IFACES: NetworkInterfaceMap = {
  lo0: [v4('127.0.0.1', true)],
  en0: [v4('192.168.1.24'), v4('100.63.255.255'), v4('100.128.0.0')]
}

function cliOk(stdout: string): TailscaleCliRunResult {
  return { ok: true, stdout, stderr: '' }
}

describe('parseTailscaleStatusJson', () => {
  it('parses a Running status with DNSName (stripping trailing dot) and filters Tailscale IPs', () => {
    const parsed = parseTailscaleStatusJson(
      JSON.stringify({
        BackendState: 'Running',
        TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::ab12', '192.168.1.5'],
        Self: {
          HostName: 'my-mac',
          DNSName: 'My-Mac.tail1234.ts.net.',
          TailscaleIPs: ['100.101.102.103', '100.63.0.1', '100.128.0.1']
        },
        CurrentTailnet: { MagicDNSSuffix: 'tail1234.ts.net', MagicDNSEnabled: true }
      })
    )
    expect(parsed).toEqual({
      ok: true,
      backendState: 'running',
      rawBackendState: 'Running',
      dnsName: 'my-mac.tail1234.ts.net',
      tailscaleIps: ['100.101.102.103']
    })
  })

  it('derives MagicDNS name from Self.HostName + MagicDNSSuffix when DNSName is absent', () => {
    const parsed = parseTailscaleStatusJson(
      JSON.stringify({
        BackendState: 'Running',
        Self: { HostName: 'workstation' },
        CurrentTailnet: { MagicDNSSuffix: 'tail9.ts.net.' }
      })
    )
    expect(parsed.ok).toBe(true)
    expect(parsed.backendState).toBe('running')
    expect(parsed.dnsName).toBe('workstation.tail9.ts.net')
  })

  it.each([
    ['NeedsLogin', undefined, 'needs_login'],
    [undefined, 'https://login.tailscale.com/a/123', 'needs_login'],
    ['Stopped', undefined, 'stopped'],
    ['NoState', undefined, 'stopped'],
    ['Starting', undefined, 'stopped'],
    ['NeedsMachineAuth', undefined, 'stopped'],
    ['FutureUnknownState', undefined, 'stopped']
  ])('maps BackendState=%s AuthURL=%s to %s', (backendState, authUrl, expected) => {
    const parsed = parseTailscaleStatusJson(
      JSON.stringify({
        ...(backendState ? { BackendState: backendState } : {}),
        ...(authUrl ? { AuthURL: authUrl } : {})
      })
    )
    expect(parsed.ok).toBe(true)
    expect(parsed.backendState).toBe(expected)
  })

  it.each(['{not-json', '[]', '"hello"', '42', 'null', ''])('rejects malformed JSON shape %j', (raw) => {
    const parsed = parseTailscaleStatusJson(raw)
    expect(parsed.ok).toBe(false)
    expect(parsed.reason).toBe('malformed')
    expect(parsed.backendState).toBe('unavailable')
  })

  it('rejects unsafe or malformed MagicDNS hostnames', () => {
    expect(normalizeTailscaleDnsName('my-mac.tail1234.ts.net.')).toBe('my-mac.tail1234.ts.net')
    expect(normalizeTailscaleDnsName('-bad.ts.net')).toBeUndefined()
    expect(normalizeTailscaleDnsName('bad;rm -rf.ts.net')).toBeUndefined()
    expect(normalizeTailscaleDnsName('user@host.ts.net')).toBeUndefined()
    expect(normalizeTailscaleDnsName('host/path.ts.net')).toBeUndefined()
    expect(normalizeTailscaleDnsName('localhost')).toBeUndefined()
  })
})

describe('discoverTailscaleIpv4 & isTailscaleIpv4', () => {
  it('discovers 100.64.0.0/10 IPv4 and rejects 100.63.x / 100.128.x / LAN / IPv6-only', () => {
    expect(discoverTailscaleIpv4(TS_IFACES)).toBe('100.101.102.103')
    expect(discoverTailscaleIpv4(NO_TS_IFACES)).toBeUndefined()
    expect(discoverTailscaleIpv4({ utun3: [v6('fd7a:115c:a1e0::1')] })).toBeUndefined()
    expect(discoverTailscaleIpv4({ utun3: [v4('100.64.0.0')] })).toBe('100.64.0.0')
    expect(discoverTailscaleIpv4({ utun3: [v4('100.127.255.254')] })).toBe('100.127.255.254')

    expect(isTailscaleIpv4('100.64.0.1')).toBe(true)
    expect(isTailscaleIpv4('100.127.255.255')).toBe(true)
    expect(isTailscaleIpv4('100.63.255.255')).toBe(false)
    expect(isTailscaleIpv4('100.128.0.0')).toBe(false)
    expect(isTailscaleIpv4('100.64.0.1%utun3')).toBe(false)
    expect(isTailscaleIpv4('100.64.0.1%en0')).toBe(false)
    expect(isTailscaleIpv4('[fd7a:115c:a1e0::1]')).toBe(false)
    expect(isTailscaleIpv4('fd7a:115c:a1e0::1')).toBe(false)
    expect(isTailscaleIpv4('192.168.1.5')).toBe(false)
    expect(isTailscaleIpv4('127.0.0.1')).toBe(false)
  })

  it('gates remote addresses strictly to loopback and Tailscale ranges', () => {
    expect(isDispatchTailscaleRemoteAllowed('127.0.0.1')).toBe(true)
    expect(isDispatchTailscaleRemoteAllowed('::1')).toBe(true)
    expect(isDispatchTailscaleRemoteAllowed('::ffff:127.0.0.1')).toBe(true)
    expect(isDispatchTailscaleRemoteAllowed('100.64.0.5')).toBe(true)
    expect(isDispatchTailscaleRemoteAllowed('::ffff:100.127.255.255')).toBe(true)
    expect(isDispatchTailscaleRemoteAllowed('100.63.255.255')).toBe(false)
    expect(isDispatchTailscaleRemoteAllowed('100.128.0.0')).toBe(false)
    expect(isDispatchTailscaleRemoteAllowed('192.168.1.5')).toBe(false)
    expect(isDispatchTailscaleRemoteAllowed('8.8.8.8')).toBe(false)
    expect(isDispatchTailscaleRemoteAllowed(undefined)).toBe(false)
  })
})

describe('detectTailscaleStatus', () => {
  it('reports not_installed when CLI and interface are both absent', async () => {
    const status = await detectTailscaleStatus({ ifaces: NO_TS_IFACES, binary: null })
    expect(status).toEqual({
      cliInstalled: false,
      backendState: 'not_installed',
      canBind: false,
      serveAvailable: false
    })
  })

  it('allows direct bind without CLI when a 100.64.0.0/10 interface is present (serve unavailable)', async () => {
    const status = await detectTailscaleStatus({ ifaces: TS_IFACES, binary: null })
    expect(status).toEqual({
      cliInstalled: false,
      backendState: 'running',
      tailscaleIpv4: '100.101.102.103',
      canBind: true,
      serveAvailable: false
    })
  })

  it('reports connected with serveAvailable when CLI is Running and interface + MagicDNS exist', async () => {
    const runCli = vi.fn<TailscaleCliRunner>(async () =>
      cliOk(
        JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'my-mac.tail1234.ts.net.' },
          TailscaleIPs: ['100.101.102.103']
        })
      )
    )
    const status = await detectTailscaleStatus({ ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli })
    expect(runCli).toHaveBeenCalledWith('/usr/bin/tailscale', ['status', '--json'], expect.any(Object))
    expect(status).toEqual({
      cliInstalled: true,
      backendState: 'running',
      rawBackendState: 'Running',
      tailscaleIpv4: '100.101.102.103',
      dnsName: 'my-mac.tail1234.ts.net',
      canBind: true,
      serveAvailable: true
    })
  })

  it('fails closed when CLI reports Running with IPs but no local 100.64.0.0/10 interface exists', async () => {
    const runCli = vi.fn<TailscaleCliRunner>(async () =>
      cliOk(
        JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'my-mac.tail1234.ts.net.' },
          TailscaleIPs: ['100.101.102.103']
        })
      )
    )
    const status = await detectTailscaleStatus({ ifaces: NO_TS_IFACES, binary: '/usr/bin/tailscale', runCli })
    expect(status.canBind).toBe(false)
    expect(status.serveAvailable).toBe(false)
    expect(status.tailscaleIpv4).toBeUndefined()
  })

  it.each([
    ['logged out', cliOk(JSON.stringify({ BackendState: 'NeedsLogin' })), 'needs_login'],
    ['stopped', cliOk(JSON.stringify({ BackendState: 'Stopped' })), 'stopped'],
    ['malformed JSON', cliOk('{broken'), 'unavailable'],
    ['timeout', { ok: false, stdout: '', stderr: '', code: 'timeout' as const }, 'unavailable'],
    ['daemon error', { ok: false, stdout: '', stderr: 'daemon down', code: 'exit_nonzero' as const }, 'unavailable']
  ])('fails closed on CLI %s', async (_label, result, expectedState) => {
    const runCli = vi.fn<TailscaleCliRunner>(async () => result)
    const status = await detectTailscaleStatus({ ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli })
    expect(status.backendState).toBe(expectedState)
    expect(status.canBind).toBe(false)
    expect(status.serveAvailable).toBe(false)
  })

  it('treats ENOENT from execFile as CLI missing', async () => {
    const res = await runTailscaleCli('/nonexistent/tailscale-binary-for-test', ['status', '--json'], {
      timeoutMs: 2_000
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('not_installed')
  })
})

describe('validateTailscaleArgv & URL builder', () => {
  it('rejects empty, oversized, or control-character arguments', () => {
    expect(validateTailscaleArgv(['serve', '--bg', '--https=443', 'http://127.0.0.1:8787'])).toBe(true)
    expect(validateTailscaleArgv([])).toBe(false)
    expect(validateTailscaleArgv(['serve', ''])).toBe(false)
    expect(validateTailscaleArgv(['serve', 'bad\0arg'])).toBe(false)
    expect(validateTailscaleArgv(['serve', 'bad\narg'])).toBe(false)
    expect(validateTailscaleArgv(['serve', 'x'.repeat(600)])).toBe(false)
  })

  it('builds canonical HTTPS tailnet MCP URLs', () => {
    expect(buildTailscaleServeMcpUrl('my-mac.tail1234.ts.net.', 443)).toBe('https://my-mac.tail1234.ts.net/mcp')
    expect(buildTailscaleServeMcpUrl('my-mac.tail1234.ts.net', 8443)).toBe('https://my-mac.tail1234.ts.net:8443/mcp')
    expect(() => buildTailscaleServeMcpUrl('bad host', 443)).toThrow()
    expect(() => buildTailscaleServeMcpUrl('my-mac.tail1234.ts.net', 0)).toThrow()
  })
})

describe('parseTailscaleServeStatusJson', () => {
  it('parses empty, null, and populated serve status payloads', () => {
    expect(parseTailscaleServeStatusJson('')?.configuredPorts.size).toBe(0)
    expect(parseTailscaleServeStatusJson('null')?.configuredPorts.size).toBe(0)
    expect(parseTailscaleServeStatusJson('{}')?.configuredPorts.size).toBe(0)
    expect(parseTailscaleServeStatusJson('{bad')).toBeNull()

    const status = parseTailscaleServeStatusJson(
      JSON.stringify({
        TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true } },
        AllowFunnel: { 'My-Mac.tail1234.ts.net:8443': true, 'my-mac.tail1234.ts.net:9000': false },
        Web: {
          'my-mac.tail1234.ts.net:443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:54321' }, '/grafana': { Proxy: 'http://127.0.0.1:3001' } }
          },
          'my-mac.tail1234.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } }
        }
      })
    )!
    expect(status.configuredPorts.has(443)).toBe(true)
    expect(status.configuredPorts.has(8443)).toBe(true)
    expect(status.configuredPorts.has(9000)).toBe(false)
    expect(findServeProxyForPort(status, 443, 'my-mac.tail1234.ts.net')).toBe('http://127.0.0.1:54321')
    expect(findServeProxyForPort(status, 8443)).toBe('http://127.0.0.1:3000')
    expect(isFunnelEnabledForPort(status, 443, 'my-mac.tail1234.ts.net')).toBe(false)
    expect(isFunnelEnabledForPort(status, 8443, 'my-mac.tail1234.ts.net')).toBe(true)
    expect(isFunnelEnabledForPort(status, 9000, 'my-mac.tail1234.ts.net')).toBe(false)
    expect(hasExtraServeHandlersOnPort(status, 443)).toBe(true)
    expect(hasExtraServeHandlersOnPort(status, 8443)).toBe(false)
  })
})

describe('tailscale serve setup & teardown safety', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'botark-ts-serve-'))
    mocks.userDataDir = dir
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('creates serve rule with argv array, writes 0600 marker, and removes ONLY its exact rule on teardown', async () => {
    let activeProxy: string | undefined
    const calls: string[][] = []
    const runCli = vi.fn<TailscaleCliRunner>(async (_binary, args) => {
      calls.push([...args])
      if (args[0] === 'serve' && args[1] === 'status') {
        return cliOk(
          activeProxy
            ? JSON.stringify({
                TCP: { '443': { HTTPS: true } },
                Web: { 'my-mac.tail1234.ts.net:443': { Handlers: { '/': { Proxy: activeProxy } } } }
              })
            : '{}'
        )
      }
      if (args[0] === 'serve' && args[1] === '--bg') {
        activeProxy = args[3]
        return cliOk('Available within your tailnet')
      }
      if (args[0] === 'serve' && args[2] === 'off') {
        activeProxy = undefined
        return cliOk('')
      }
      return { ok: false, stdout: '', stderr: 'unexpected command', code: 'exit_nonzero' }
    })

    const handle = await setupTailscaleServe(
      { localPort: 54321, httpsPort: 443, dnsName: 'my-mac.tail1234.ts.net' },
      { binary: '/usr/bin/tailscale', runCli }
    )
    expect(handle.mcpUrl).toBe('https://my-mac.tail1234.ts.net/mcp')
    expect(calls).toEqual([
      ['serve', 'status', '--json'],
      ['serve', '--bg', '--https=443', 'http://127.0.0.1:54321']
    ])

    const markerPath = tailscaleServeMarkerPath()
    if (process.platform !== 'win32') expect((await stat(markerPath)).mode & 0o777).toBe(0o600)
    const marker = readTailscaleServeMarker(markerPath)
    expect(marker).toMatchObject({
      httpsPort: 443,
      target: 'http://127.0.0.1:54321',
      host: 'my-mac.tail1234.ts.net'
    })

    const torn = await teardownTailscaleServe({ binary: '/usr/bin/tailscale', runCli })
    expect(torn).toEqual({ removed: true, reason: 'removed' })
    expect(calls[calls.length - 1]).toEqual(['serve', '--https=443', 'off'])
    expect(calls.some((c) => c.includes('reset'))).toBe(false)
    expect(readTailscaleServeMarker(markerPath)).toBeUndefined()
    expect(await readFile(markerPath, 'utf8').catch(() => null)).toBeNull()
  })

  it('refuses to overwrite an existing user serve rule on the same HTTPS port', async () => {
    const calls: string[][] = []
    const runCli = vi.fn<TailscaleCliRunner>(async (_binary, args) => {
      calls.push([...args])
      return cliOk(
        JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          Web: { 'my-mac.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } }
        })
      )
    })

    await expect(
      setupTailscaleServe(
        { localPort: 54321, httpsPort: 443, dnsName: 'my-mac.tail1234.ts.net' },
        { binary: '/usr/bin/tailscale', runCli }
      )
    ).rejects.toThrow(/already used by another tailscale serve rule/)
    expect(calls).toEqual([['serve', 'status', '--json']])
    expect(readTailscaleServeMarker()).toBeUndefined()
  })

  it('never removes a user-owned serve rule that replaced BotArk target on the same port', async () => {
    writeTailscaleServeMarker({
      httpsPort: 443,
      target: 'http://127.0.0.1:54321',
      host: 'my-mac.tail1234.ts.net',
      createdAtMs: 1000
    })
    const calls: string[][] = []
    const runCli = vi.fn<TailscaleCliRunner>(async (_binary, args) => {
      calls.push([...args])
      return cliOk(
        JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          Web: { 'my-mac.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } }
        })
      )
    })

    const res = await teardownTailscaleServe({ binary: '/usr/bin/tailscale', runCli })
    expect(res).toEqual({ removed: false, reason: 'not_ours' })
    expect(calls).toEqual([['serve', 'status', '--json']])
    expect(readTailscaleServeMarker()).toBeUndefined()
  })

  it('skips running off when the recorded rule is already absent or no marker exists', async () => {
    const runCli = vi.fn<TailscaleCliRunner>(async () => cliOk('{}'))
    expect(await teardownTailscaleServe({ binary: '/usr/bin/tailscale', runCli })).toEqual({
      removed: false,
      reason: 'no_marker'
    })
    expect(runCli).not.toHaveBeenCalled()

    writeTailscaleServeMarker({
      httpsPort: 8443,
      target: 'http://127.0.0.1:54321',
      host: 'my-mac.tail1234.ts.net',
      createdAtMs: 1000
    })
    const res = await teardownTailscaleServe({ binary: '/usr/bin/tailscale', runCli })
    expect(res).toEqual({ removed: false, reason: 'already_absent' })
    expect(runCli).toHaveBeenCalledTimes(1)
    expect(readTailscaleServeMarker()).toBeUndefined()
  })

  it('rejects invalid ports or hostnames before invoking the CLI', async () => {
    const runCli = vi.fn<TailscaleCliRunner>()
    await expect(
      setupTailscaleServe(
        { localPort: 54321, httpsPort: 70_000, dnsName: 'my-mac.tail1234.ts.net' },
        { binary: '/usr/bin/tailscale', runCli }
      )
    ).rejects.toThrow()
    await expect(
      setupTailscaleServe(
        { localPort: 54321, httpsPort: 443, dnsName: 'evil;host' },
        { binary: '/usr/bin/tailscale', runCli }
      )
    ).rejects.toThrow()
    expect(runCli).not.toHaveBeenCalled()
  })

  it('G1: refuses setupTailscaleServe when AllowFunnel is true on host:httpsPort (never exposes to public internet)', async () => {
    const calls: string[][] = []
    const runCli = vi.fn<TailscaleCliRunner>(async (_binary, args) => {
      calls.push([...args])
      return cliOk(
        JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          AllowFunnel: { 'My-Mac.tail1234.ts.net:443': true },
          Web: { 'my-mac.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:54321' } } } }
        })
      )
    })

    await expect(
      setupTailscaleServe(
        { localPort: 54321, httpsPort: 443, dnsName: 'my-mac.tail1234.ts.net' },
        { binary: '/usr/bin/tailscale', runCli }
      )
    ).rejects.toThrow(/Tailscale Funnel \(public internet exposure\) is enabled on HTTPS port 443/)
    expect(calls).toEqual([['serve', 'status', '--json']])
    expect(readTailscaleServeMarker()).toBeUndefined()
  })

  it('G2: skips port-wide teardown when another handler path shares the HTTPS port, then cleans up once exclusive', async () => {
    writeTailscaleServeMarker({
      httpsPort: 443,
      target: 'http://127.0.0.1:54321',
      host: 'my-mac.tail1234.ts.net',
      createdAtMs: 1000
    })
    let hasGrafana = true
    const calls: string[][] = []
    const runCli = vi.fn<TailscaleCliRunner>(async (_binary, args) => {
      calls.push([...args])
      if (args[0] === 'serve' && args[1] === 'status') {
        const handlers: Record<string, { Proxy: string }> = { '/': { Proxy: 'http://127.0.0.1:54321' } }
        if (hasGrafana) handlers['/grafana'] = { Proxy: 'http://127.0.0.1:3001' }
        return cliOk(
          JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: { 'my-mac.tail1234.ts.net:443': { Handlers: handlers } }
          })
        )
      }
      return cliOk('')
    })

    const skipped = await teardownTailscaleServe({ binary: '/usr/bin/tailscale', runCli })
    expect(skipped).toEqual({ removed: false, reason: 'shared_port' })
    expect(calls).toEqual([['serve', 'status', '--json']])
    expect(readTailscaleServeMarker()).toBeDefined()

    hasGrafana = false
    const removed = await teardownTailscaleServe({ binary: '/usr/bin/tailscale', runCli })
    expect(removed).toEqual({ removed: true, reason: 'removed' })
    expect(calls[calls.length - 1]).toEqual(['serve', '--https=443', 'off'])
    expect(readTailscaleServeMarker()).toBeUndefined()
  })
})
