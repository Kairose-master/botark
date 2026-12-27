import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import QRCode from 'qrcode'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  MOBILE_SYNC_CLOSE_BIND_MODE_CHANGED,
  parsePairingUri,
  type MobileSyncBindMode
} from '@shared/mobileSync'
import type { NetworkInterfaceMap } from './mobileSyncBindPolicy'
import { isLoopbackOrTailscaleAddress } from './mobileSyncBindPolicy'
import { MobileSyncServer } from './mobileSyncServer'

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: `${address}/24` }
}

function v6(address: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal, cidr: `${address}/64`, scopeid: 0 }
}

const MIXED_IFACES: NetworkInterfaceMap = {
  lo0: [v4('127.0.0.1', true)],
  en0: [v4('192.168.1.24'), v6('fe80::1%en0')],
  utun3: [v4('100.101.102.103'), v6('fd7a:115c:a1e0::ab12%utun3')]
}

const LAN_ONLY_IFACES: NetworkInterfaceMap = {
  lo0: [v4('127.0.0.1', true)],
  en0: [v4('192.168.1.24')]
}

/** A real non-loopback, non-Tailscale local IPv4 on this host, if any, for end-to-end LAN-peer tests. */
function findLocalLanIpv4(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue
      if (isLoopbackOrTailscaleAddress(entry.address)) continue
      return entry.address
    }
  }
  return null
}

interface HttpResult {
  status: number
  json: Record<string, unknown>
}

function httpCall(options: {
  host: string
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: unknown
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = httpRequest(
      {
        host: options.host,
        port: options.port,
        method: options.method,
        path: options.path,
        agent: false,
        headers: {
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
          ...options.headers
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> = {}
          try {
            json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
          } catch {
            json = { raw: text }
          }
          resolve({ status: res.statusCode ?? 0, json })
        })
      }
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function openWs(host: string, port: number, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:${port}/api/mobile/v1/ws?token=${encodeURIComponent(token)}`)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function expectWsRejected(host: string, port: number, token: string, headers?: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:${port}/api/mobile/v1/ws?token=${encodeURIComponent(token)}`, { headers })
    ws.once('open', () => {
      ws.terminate()
      reject(new Error('WebSocket upgrade unexpectedly succeeded'))
    })
    ws.once('error', (error) => resolve(error.message))
  })
}

const servers: MobileSyncServer[] = []

function makeServer(bindMode: MobileSyncBindMode, extra: Partial<ConstructorParameters<typeof MobileSyncServer>[0]> = {}) {
  const server = new MobileSyncServer({
    defaultPort: 0,
    bindMode,
    getNetworkInterfaces: () => MIXED_IFACES,
    listPromptTemplates: () => [],
    onStopLiveRun: async () => ({ ok: true, stopped: true }),
    onExportTranscript: async ({ format }) => ({
      ok: true,
      format,
      filename: `chat.${format}`,
      mimeType: format === 'md' ? 'text/markdown' : 'application/json',
      content: '# hi',
      truncated: false
    }),
    ...extra
  })
  servers.push(server)
  return server
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (servers.length > 0) {
    await servers.pop()!.stop().catch(() => undefined)
  }
})

async function pairDevice(port: number, pairUri: string, host = '127.0.0.1'): Promise<{ deviceId: string; deviceToken: string }> {
  const token = parsePairingUri(pairUri)!.token
  const res = await httpCall({
    host,
    port,
    method: 'POST',
    path: '/api/mobile/v1/pair',
    body: { pairToken: token, deviceName: 'Test Phone', deviceModel: 'iPhone' }
  })
  expect(res.status).toBe(200)
  return { deviceId: String(res.json['deviceId']), deviceToken: String(res.json['deviceToken']) }
}

describe('MobileSyncServer bind mode: advertised hosts & pairing token', () => {
  it("advertises only Tailscale hosts in the pairing URI in 'tailscale-localhost' mode", async () => {
    const server = makeServer('tailscale-localhost')
    const state = await server.start()
    expect(state.bindMode).toBe('tailscale-localhost')
    expect(state.tailscaleDetected).toBe(true)
    expect(state.hosts).toEqual(['100.101.102.103', '[fd7a:115c:a1e0::ab12]'])
    const parsed = parsePairingUri(state.pairUri!)!
    expect(parsed.hosts).toEqual(['100.101.102.103', '[fd7a:115c:a1e0::ab12]'])
    expect(parsed.hosts).not.toContain('192.168.1.24')
  })

  it("advertises LAN + Tailscale in 'all' mode", async () => {
    const server = makeServer('all')
    const state = await server.start()
    expect(state.hosts).toEqual(['192.168.1.24', '100.101.102.103'])
    expect(parsePairingUri(state.pairUri!)!.hosts).toEqual(['192.168.1.24', '100.101.102.103'])
  })

  it("advertises loopback (never LAN) and flags no Tailscale when Tailscale is down in 'tailscale-localhost' mode", async () => {
    const server = makeServer('tailscale-localhost', { getNetworkInterfaces: () => LAN_ONLY_IFACES })
    const state = await server.start()
    expect(state.tailscaleDetected).toBe(false)
    expect(state.hosts).toEqual(['127.0.0.1'])
    expect(parsePairingUri(state.pairUri!)!.hosts).toEqual(['127.0.0.1'])
  })

  it('issues a 32-byte (256-bit) single-use pairToken that stays within QR capacity and expires after PAIR_TTL_MS', async () => {
    const server = makeServer('tailscale-localhost')
    const state = await server.start()
    const parsed = parsePairingUri(state.pairUri!)!
    expect(Buffer.from(parsed.token, 'base64url').byteLength).toBe(32)
    expect(parsed.token).toMatch(/^[A-Za-z0-9_-]{43,44}$/)
    expect(Buffer.from(parsed.key, 'base64url').byteLength).toBe(32)
    // Renderable QR even with several hosts and the longer token.
    const dataUrl = await QRCode.toDataURL(state.pairUri!, { errorCorrectionLevel: 'M' })
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(state.pairExpiresAtMs! - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000)

    // Single-use: first pair succeeds, replay of the same token is rejected.
    const first = await httpCall({
      host: '127.0.0.1',
      port: state.port!,
      method: 'POST',
      path: '/api/mobile/v1/pair',
      body: { pairToken: parsed.token }
    })
    expect(first.status).toBe(200)
    const replay = await httpCall({
      host: '127.0.0.1',
      port: state.port!,
      method: 'POST',
      path: '/api/mobile/v1/pair',
      body: { pairToken: parsed.token }
    })
    expect(replay.status).toBe(401)

    // Expiry: jump the clock past the 10-minute TTL without wall-clock sleeps.
    const rotated = parsePairingUri(server.getState().pairUri!)!
    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 10 * 60 * 1000 + 1)
    const expired = await httpCall({
      host: '127.0.0.1',
      port: state.port!,
      method: 'POST',
      path: '/api/mobile/v1/pair',
      body: { pairToken: rotated.token }
    })
    nowSpy.mockRestore()
    expect(expired.status).toBe(401)
  })
})

describe("MobileSyncServer bind mode: HTTP + WS enforcement in 'tailscale-localhost' mode", () => {
  const endpointChecks = (token: string) => [
    { method: 'GET', path: '/api/mobile/v1/ping', headers: {} },
    { method: 'GET', path: '/api/mobile/v1/snapshot', headers: { Authorization: `Bearer ${token}` } },
    { method: 'GET', path: '/api/mobile/v1/prompt-templates', headers: { Authorization: `Bearer ${token}` } },
    { method: 'GET', path: '/api/mobile/v1/bots/bot_1/export?format=md', headers: { Authorization: `Bearer ${token}` } },
    { method: 'POST', path: '/api/mobile/v1/live-runs/run_1/stop', headers: { Authorization: `Bearer ${token}` }, body: {} },
    {
      method: 'POST',
      path: '/api/mobile/v1/decisions/dec_1/decide',
      headers: { Authorization: `Bearer ${token}` },
      body: { optionId: 'allow_once' }
    }
  ] as const

  it('accepts loopback peers across ping, pair, snapshot, export, live-runs, prompt-templates, and WS', async () => {
    const server = makeServer('tailscale-localhost')
    const state = await server.start()
    const port = state.port!

    const ping = await httpCall({ host: '127.0.0.1', port, method: 'GET', path: '/api/mobile/v1/ping' })
    expect(ping.status).toBe(200)
    const { deviceToken } = await pairDevice(port, state.pairUri!)

    const statuses: Record<string, number> = {}
    for (const check of endpointChecks(deviceToken)) {
      const res = await httpCall({ host: '127.0.0.1', port, ...check })
      statuses[`${check.method} ${check.path}`] = res.status
    }
    expect(statuses['GET /api/mobile/v1/ping']).toBe(200)
    expect(statuses['GET /api/mobile/v1/snapshot']).toBe(200)
    expect(statuses['GET /api/mobile/v1/prompt-templates']).toBe(200)
    expect(statuses['GET /api/mobile/v1/bots/bot_1/export?format=md']).toBe(200)
    expect(statuses['POST /api/mobile/v1/live-runs/run_1/stop']).toBe(200)
    // Reaches decision validation (400) rather than the bind-mode gate (403).
    expect(statuses['POST /api/mobile/v1/decisions/dec_1/decide']).toBe(400)

    const ws = await openWs('127.0.0.1', port, deviceToken)
    ws.terminate()

    // The dual-stack listener also accepts IPv6 loopback (::1) when the host has it.
    const hasIpv6Loopback = Object.values(networkInterfaces()).some((entries) =>
      (entries ?? []).some((entry) => entry.internal && entry.family === 'IPv6' && entry.address === '::1')
    )
    if (hasIpv6Loopback) {
      const v6Ping = await httpCall({ host: '::1', port, method: 'GET', path: '/api/mobile/v1/ping' })
      expect(v6Ping.status).toBe(200)
      const v6Ws = await openWs('[::1]', port, deviceToken)
      v6Ws.terminate()
    }
  })

  const lanIp = findLocalLanIpv4()

  it.skipIf(!lanIp)(
    'rejects a LAN peer with 403 on every HTTP endpoint and destroys WS upgrades, ignoring X-Forwarded-For',
    async () => {
      const server = makeServer('tailscale-localhost')
      const state = await server.start()
      const port = state.port!
      const pairToken = parsePairingUri(state.pairUri!)!.token
      const { deviceToken } = await pairDevice(port, state.pairUri!)
      const spoof = { 'X-Forwarded-For': '100.64.0.5', 'X-Real-IP': '127.0.0.1' }

      // Pairing from LAN with a valid token is still refused before any token check.
      const pairAttempt = await httpCall({
        host: lanIp!,
        port,
        method: 'POST',
        path: '/api/mobile/v1/pair',
        headers: spoof,
        body: { pairToken: pairToken }
      })
      expect(pairAttempt.status).toBe(403)
      expect(pairAttempt.json['code']).toBe('bind_mode_restricted')

      for (const check of endpointChecks(deviceToken)) {
        const res = await httpCall({
          host: lanIp!,
          port,
          ...check,
          headers: { ...check.headers, ...spoof }
        })
        expect(res.status, `${check.method} ${check.path}`).toBe(403)
      }

      const wsError = await expectWsRejected(lanIp!, port, deviceToken, spoof)
      expect(wsError).toContain('403')

      // Loopback still works after all rejections (listener healthy, token not consumed by LAN pair attempt).
      const loopbackPing = await httpCall({ host: '127.0.0.1', port, method: 'GET', path: '/api/mobile/v1/ping' })
      expect(loopbackPing.status).toBe(200)
    }
  )
})

describe('MobileSyncServer bind mode: runtime switching', () => {
  const lanIp = findLocalLanIpv4()

  it('switches modes in place on port 19472 without leaking listeners, drops disallowed sockets with 4003, and clears the upgrade hint', async () => {
    const server = makeServer('all', { defaultPort: 19472, recommendTailscaleBind: true })
    const started = await server.start()
    expect(started.bindMode).toBe('all')
    expect(started.recommendTailscaleBind).toBe(true)
    const port = started.port!
    const { deviceToken } = await pairDevice(port, started.pairUri!)

    const loopbackWs = await openWs('127.0.0.1', port, deviceToken)
    const lanWs = lanIp ? await openWs(lanIp, port, deviceToken) : null
    if (lanIp) {
      const beforeSwitch = await httpCall({ host: lanIp, port, method: 'GET', path: '/api/mobile/v1/ping' })
      expect(beforeSwitch.status).toBe(200)
    }

    const lanClosed = lanWs ? once(lanWs, 'close') : null
    const restricted = server.setBindMode('tailscale-localhost')
    expect(restricted.bindMode).toBe('tailscale-localhost')
    expect(restricted.recommendTailscaleBind).toBe(false)
    expect(restricted.running).toBe(true)
    expect(restricted.port).toBe(port)
    expect(restricted.hosts).toEqual(['100.101.102.103', '[fd7a:115c:a1e0::ab12]'])

    if (lanClosed) {
      const [code] = (await lanClosed) as [number, Buffer]
      expect(code).toBe(MOBILE_SYNC_CLOSE_BIND_MODE_CHANGED)
      const lanPing = await httpCall({ host: lanIp!, port, method: 'GET', path: '/api/mobile/v1/ping' })
      expect(lanPing.status).toBe(403)
    }

    // Loopback socket survived the switch and loopback HTTP still answers on the same port.
    expect(loopbackWs.readyState).toBe(WebSocket.OPEN)
    const loopbackPing = await httpCall({ host: '127.0.0.1', port, method: 'GET', path: '/api/mobile/v1/ping' })
    expect(loopbackPing.status).toBe(200)

    // Switching back restores LAN access on the exact same port.
    const reopened = server.setBindMode('all')
    expect(reopened.port).toBe(port)
    expect(reopened.hosts).toEqual(['192.168.1.24', '100.101.102.103'])
    if (lanIp) {
      const afterSwitch = await httpCall({ host: lanIp, port, method: 'GET', path: '/api/mobile/v1/ping' })
      expect(afterSwitch.status).toBe(200)
    }
    loopbackWs.terminate()
  })

  it('rejects invalid bind modes', () => {
    const server = makeServer('all')
    expect(() => server.setBindMode('lan' as MobileSyncBindMode)).toThrow(TypeError)
    expect(server.getBindMode()).toBe('all')
  })
})
