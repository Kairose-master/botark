import { mkdtemp, rm } from 'node:fs/promises'
import type { NetworkInterfaceInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'
import type { NetworkInterfaceMap } from '../mobileSync/mobileSyncBindPolicy'
import type { TailscaleCliRunResult, TailscaleCliRunner } from './tailscaleTunnel'

const SIMULATED_TS_IP = '100.101.102.103'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: '',
  runGrokRpc: vi.fn(),
  startQuick: vi.fn(),
  startNamed: vi.fn(),
  stopTunnel: vi.fn(),
  servers: [] as Array<{ closed: boolean; listening: boolean }>,
  simulatedPrimaryPorts: new Set<number>(),
  nextRemoteAddress: undefined as string | undefined
}))

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const srv = actual.createServer(...args)
      const tracker = { closed: false, listening: false }
      mocks.servers.push(tracker)
      srv.on('listening', () => {
        tracker.listening = true
      })
      srv.on('close', () => {
        tracker.closed = true
        tracker.listening = false
      })
      srv.prependListener('connection', (socket) => {
        if (mocks.nextRemoteAddress !== undefined) {
          Object.defineProperty(socket, 'remoteAddress', {
            value: mocks.nextRemoteAddress,
            configurable: true
          })
        }
      })
      const origListen = srv.listen.bind(srv) as (...a: unknown[]) => typeof srv
      const origAddress = srv.address.bind(srv)
      let simulated = false
      ;(srv as unknown as { listen: (...a: unknown[]) => typeof srv }).listen = (...listenArgs: unknown[]) => {
        const port = listenArgs[0]
        const host = listenArgs[1]
        if (host === SIMULATED_TS_IP) {
          simulated = true
          srv.once('listening', () => {
            const addr = origAddress()
            if (addr && typeof addr !== 'string') mocks.simulatedPrimaryPorts.add(addr.port)
          })
          return origListen(port, '127.0.0.1', listenArgs[2])
        }
        if (host === '127.0.0.1' && typeof port === 'number' && mocks.simulatedPrimaryPorts.has(port)) {
          return origListen(0, '127.0.0.1', listenArgs[2])
        }
        return origListen(...listenArgs)
      }
      ;(srv as unknown as { address: () => ReturnType<typeof srv.address> }).address = () => {
        const addr = origAddress()
        if (addr && typeof addr !== 'string' && simulated) return { ...addr, address: SIMULATED_TS_IP }
        return addr
      }
      return srv
    }
  }
})

vi.mock('./cloudflaredTunnel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cloudflaredTunnel')>()),
  startCloudflaredQuickTunnel: mocks.startQuick,
  startCloudflaredNamedTunnel: mocks.startNamed,
  stopCloudflaredTunnel: mocks.stopTunnel
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.confirm },
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US', isReady: () => false, isPackaged: false },
  session: { fromPartition: () => ({ setProxy: vi.fn(async () => undefined) }) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf8').slice(4), shouldReEncrypt: false })
  }
}))

vi.mock('../webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:bothub-account-${id}`
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import { generateDispatchToken, hashDispatchToken, isDispatchRemoteAddressAllowed, startDispatchMcpServer } from './dispatchServer'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTailscaleDepsForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from './dispatchIpc'
import { readTailscaleServeMarker, tailscaleServeMarkerPath, writeTailscaleServeMarker } from './tailscaleTunnel'

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: `${address}/24` }
}

const TS_IFACES: NetworkInterfaceMap = {
  lo0: [v4('127.0.0.1', true)],
  en0: [v4('192.168.1.24')],
  utun3: [v4(SIMULATED_TS_IP)]
}

const LAN_ONLY_IFACES: NetworkInterfaceMap = {
  lo0: [v4('127.0.0.1', true)],
  en0: [v4('192.168.1.24')]
}

const sender = { mainFrame: {} }
const win = { webContents: sender, isDestroyed: () => false }
let registeredHandler: ((event: unknown, request: DispatchMcpRequest) => Promise<unknown>) | undefined

function ipc(
  request: DispatchMcpRequest,
  eventOverride?: { sender: unknown; senderFrame: unknown }
): Promise<DispatchMcpStateView> {
  registeredHandler ??= mocks.handle.mock.calls.find((call) => call[0] === DISPATCH_MCP_CHANNEL)?.[1]
  if (!registeredHandler) throw new Error('IPC handler not registered')
  return registeredHandler(eventOverride ?? { sender, senderFrame: sender.mainFrame }, request) as Promise<DispatchMcpStateView>
}

function activeListenerCount(): number {
  return mocks.servers.filter((s) => s.listening).length
}

function makeFakeTailscaleCli(opts: { backendState?: string; dnsName?: string; initialUserRules?: Record<string, string> } = {}) {
  const backendState = opts.backendState ?? 'Running'
  const dnsName = opts.dnsName ?? 'my-mac.tail1234.ts.net'
  const proxies = new Map<string, string>(Object.entries(opts.initialUserRules ?? {}))
  const calls: string[][] = []
  const runCli: TailscaleCliRunner = async (_binary, args) => {
    calls.push([...args])
    if (args[0] === 'status') {
      const res: TailscaleCliRunResult = {
        ok: true,
        stdout: JSON.stringify({
          BackendState: backendState,
          Self: { DNSName: `${dnsName}.` },
          TailscaleIPs: [SIMULATED_TS_IP]
        }),
        stderr: ''
      }
      return res
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      const tcp: Record<string, { HTTPS: boolean }> = {}
      const web: Record<string, { Handlers: Record<string, { Proxy: string }> }> = {}
      for (const [port, proxy] of proxies) {
        tcp[port] = { HTTPS: true }
        web[`${dnsName}:${port}`] = { Handlers: { '/': { Proxy: proxy } } }
      }
      return { ok: true, stdout: JSON.stringify({ TCP: tcp, Web: web }), stderr: '' }
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      const port = args[2]!.replace(/^--https=/, '')
      proxies.set(port, args[3]!)
      return { ok: true, stdout: '', stderr: '' }
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      const port = args[1]!.replace(/^--https=/, '')
      proxies.delete(port)
      return { ok: true, stdout: '', stderr: '' }
    }
    return { ok: false, stdout: '', stderr: `unexpected args: ${args.join(' ')}`, code: 'exit_nonzero' }
  }
  return { runCli, calls, proxies }
}

describe('dispatchServer Tailscale remote-address gate & bind validation', () => {
  afterEach(() => {
    mocks.nextRemoteAddress = undefined
    mocks.servers.length = 0
    mocks.simulatedPrimaryPorts.clear()
  })

  it.each([
    '127.0.0.1',
    '127.0.0.2',
    '::1',
    '::ffff:127.0.0.1',
    '100.64.0.0',
    '100.64.0.5',
    '100.100.50.25',
    '100.127.255.255',
    '::ffff:100.64.0.5',
    '::ffff:100.127.255.255',
    'fd7a:115c:a1e0::1'
  ])('allows peer %s in tailscale policy', (addr) => {
    expect(isDispatchRemoteAddressAllowed(addr, 'tailscale')).toBe(true)
  })

  it.each([
    '100.63.255.255',
    '100.128.0.0',
    '::ffff:100.63.255.255',
    '::ffff:100.128.0.0',
    '192.168.1.5',
    '10.0.0.5',
    '172.16.0.5',
    '8.8.8.8',
    '::ffff:192.168.1.5',
    'fe80::1',
    '0.0.0.0',
    '::',
    '100.64.0.256',
    '0100.64.0.1',
    'not-an-ip',
    '',
    undefined,
    null
  ])('rejects peer %j in tailscale policy', (addr) => {
    expect(isDispatchRemoteAddressAllowed(addr, 'tailscale')).toBe(false)
  })

  it.each(['0.0.0.0', '::', '192.168.1.5', '10.0.0.5', '127.0.0.1', '100.63.0.1', '100.128.0.1'])(
    'refuses to bind %s when remoteAddressPolicy is tailscale',
    async (host) => {
      await expect(
        startDispatchMcpServer({
          getTokenHash: () => hashDispatchToken(generateDispatchToken()),
          listAgents: async () => [],
          runTask: async () => 'ok',
          host,
          remoteAddressPolicy: 'tailscale'
        })
      ).rejects.toThrow(/100\.64\.0\.0\/10/)
    }
  )

  it('enforces the remote-address gate over live HTTP and ignores X-Forwarded-For spoofing', async () => {
    const token = generateDispatchToken()
    const server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      listAgents: async () => [],
      runTask: async () => 'ok',
      host: SIMULATED_TS_IP,
      remoteAddressPolicy: 'tailscale',
      alsoListenLoopback: true
    })
    try {
      expect(server.tailscaleMcpUrl).toBe(`http://${SIMULATED_TS_IP}:${server.port}/mcp`)
      expect(server.localUrl).toBe(`http://127.0.0.1:${server.port}`)

      for (const allowedPeer of ['127.0.0.1', '::ffff:127.0.0.1', '100.64.0.5', '::ffff:100.64.0.5']) {
        mocks.nextRemoteAddress = allowedPeer
        const health = await fetch(server.healthUrl, { headers: { Connection: 'close' } })
        expect(health.status).toBe(200)
        const res = await fetch(server.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Connection: 'close',
            // Client-supplied X-Forwarded-For must never influence the peer gate.
            'X-Forwarded-For': '8.8.8.8'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
        })
        expect(res.status).toBe(200)
      }

      for (const blockedPeer of ['192.168.1.50', '10.0.0.5', '8.8.8.8', '100.63.255.255', '100.128.0.0', 'not-an-ip']) {
        mocks.nextRemoteAddress = blockedPeer
        const health = await fetch(server.healthUrl, { headers: { Connection: 'close' } })
        expect(health.status).toBe(403)
        const spoofed = await fetch(server.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Connection: 'close',
            'X-Forwarded-For': '100.64.0.5'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
        })
        expect(spoofed.status).toBe(403)
      }
    } finally {
      mocks.nextRemoteAddress = undefined
      await server.close()
    }
    expect(activeListenerCount()).toBe(0)
  })
})

describe('Dispatch MCP Tailscale IPC & lifecycle (#325)', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-dispatch-ts-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue({ response: 1 })
    mocks.startQuick.mockReset()
    mocks.startNamed.mockReset()
    mocks.stopTunnel.mockReset()
    mocks.servers.length = 0
    mocks.simulatedPrimaryPorts.clear()
    mocks.nextRemoteAddress = undefined
    mocks.runGrokRpc.mockReset()
    mocks.runGrokRpc.mockImplementation(async (req: { op: string; method?: string; text?: string }) => {
      if (req.op === 'listAgents') {
        return { ok: true, data: { agents: [{ agentId: 'agent-1', name: 'Research Bot', description: 'Finds sources' }] } }
      }
      if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_ts' } }
      if (req.op === 'sendUserMessage') return { ok: true }
      if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: `done:${req.text ?? ''}` }] } }
      return { ok: true, data: {} }
    })
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)
    setDispatchApprovalTimeoutMs(60_000)
    const fakeCli = makeFakeTailscaleCli()
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli: fakeCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: fakeCli.runCli }
    })
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    await rm(tempDir, { recursive: true, force: true })
  })

  it('rejects Tailscale IPC ops from non-main frames or foreign senders', async () => {
    for (const req of [
      { op: 'refreshTailscaleStatus' } as const,
      { op: 'setTailscaleConfig', serveHttps: true, httpsPort: 8443 } as const,
      { op: 'setTunnelMode', mode: 'tailscale' } as const
    ]) {
      await expect(ipc(req, { sender: {}, senderFrame: sender.mainFrame })).rejects.toThrow('Desktop window required')
      await expect(ipc(req, { sender, senderFrame: {} })).rejects.toThrow('Desktop window required')
    }
  })

  it('fails closed when no Tailscale interface exists or Tailscale is logged out / stopped', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })

    // 1. No 100.64.0.0/10 interface -> refuse.
    const noIfaceCli = makeFakeTailscaleCli()
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: LAN_ONLY_IFACES, binary: '/usr/bin/tailscale', runCli: noIfaceCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: noIfaceCli.runCli }
    })
    const noIface = await ipc({ op: 'start' })
    expect(noIface.runtime.running).toBe(false)
    expect(noIface.runtime.error).toMatch(/No active Tailscale interface/)
    expect(activeListenerCount()).toBe(0)
    expect(mocks.confirm).not.toHaveBeenCalled()

    // 2. Logged out -> refuse.
    const loggedOutCli = makeFakeTailscaleCli({ backendState: 'NeedsLogin' })
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli: loggedOutCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: loggedOutCli.runCli }
    })
    const loggedOut = await ipc({ op: 'start' })
    expect(loggedOut.runtime.running).toBe(false)
    expect(loggedOut.runtime.error).toMatch(/not signed in/)
    expect(loggedOut.tailscaleStatus?.backendState).toBe('needs_login')
    expect(activeListenerCount()).toBe(0)

    // 3. Stopped -> refuse.
    const stoppedCli = makeFakeTailscaleCli({ backendState: 'Stopped' })
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli: stoppedCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: stoppedCli.runCli }
    })
    const stopped = await ipc({ op: 'start' })
    expect(stopped.runtime.running).toBe(false)
    expect(stopped.tailscaleStatus?.backendState).toBe('stopped')
    expect(activeListenerCount()).toBe(0)
  })

  it('requires explicit user confirmation and preserves token & policy invariants (including hard-denied credentials/payment)', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const rotated = await ipc({ op: 'rotateToken' })
    const existingToken = rotated.token!
    expect(existingToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const policiesBefore = { ...rotated.config.categoryPolicies }

    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })

    // User cancels confirmation -> connector must not start.
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    const canceled = await ipc({ op: 'start' })
    expect(canceled.runtime.running).toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(activeListenerCount()).toBe(0)

    // User confirms -> starts bound to Tailscale IP with same token & policies.
    const started = await ipc({ op: 'start' })
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.tunnelMode).toBe('tailscale')
    expect(started.runtime.mcpUrl).toMatch(new RegExp(`^http://${SIMULATED_TS_IP.replace(/\./g, '\\.')}:\\d+/mcp$`))
    expect(started.token).toBe(existingToken)
    expect(started.config.categoryPolicies).toEqual(policiesBefore)
    expect(started.tailscaleStatus).toMatchObject({
      cliInstalled: true,
      backendState: 'running',
      tailscaleIpv4: SIMULATED_TS_IP,
      canBind: true,
      serveAvailable: true
    })
    // Dual listener: Tailscale IP + loopback companion.
    expect(activeListenerCount()).toBe(2)

    // Credentials & payment remain hard-denied even if IPC tries to change them.
    const tamperedCred = await ipc({ op: 'setCategoryPolicy', category: 'credentials', policy: 'allow' })
    const tamperedPay = await ipc({ op: 'setCategoryPolicy', category: 'payment', policy: 'ask' })
    expect(tamperedCred.config.categoryPolicies.credentials).toBe('deny')
    expect(tamperedPay.config.categoryPolicies.payment).toBe('deny')

    // Real HTTP calls on the running listener: Bearer required, list_agents works, delegate_task asks Decision Inbox.
    const port = Number(new URL(started.runtime.mcpUrl!).port)
    const localMcpUrl = `http://127.0.0.1:${port}/mcp`
    expect((await fetch(localMcpUrl, { method: 'POST', body: '{}' })).status).toBe(401)

    const listRes = await fetch(localMcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${existingToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
    })
    expect(listRes.status).toBe(200)

    const pendingDelegate = fetch(localMcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${existingToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-1', task: 'Tailnet task' } }
      })
    }).then(async (r) => (await r.json()) as { result?: { isError?: boolean; content: Array<{ text: string }> } })

    let cards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      cards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(cards).toHaveLength(1)
    })
    await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'allow_once' })
    const delegated = await pendingDelegate
    expect(delegated.result?.isError).toBeFalsy()

    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.tool === 'delegate_task' && e.decision === 'approved')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(existingToken)

    await ipc({ op: 'stop' })
    expect(activeListenerCount()).toBe(0)
  })

  it('switches Off <-> Tailscale <-> Cloudflare cleanly with zero leaked listeners or orphaned processes and removes only BotArk serve rules', async () => {
    const fakeCli = makeFakeTailscaleCli({ initialUserRules: { '8443': 'http://127.0.0.1:3000' } })
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli: fakeCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: fakeCli.runCli }
    })

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })

    // 1. Off (loopback only)
    await ipc({ op: 'setTunnelMode', mode: 'off' })
    const offStarted = await ipc({ op: 'start' })
    expect(offStarted.runtime.running).toBe(true)
    expect(offStarted.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(activeListenerCount()).toBe(1)

    // 2. Off -> Tailscale (direct bind)
    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })
    expect(activeListenerCount()).toBe(0)
    const tsDirect = await ipc({ op: 'start' })
    expect(tsDirect.runtime.mcpUrl).toMatch(new RegExp(`^http://${SIMULATED_TS_IP.replace(/\./g, '\\.')}:\\d+/mcp$`))
    expect(activeListenerCount()).toBe(2)

    // 3. Tailscale -> Quick tunnel (cloudflared)
    const quickKill = vi.fn()
    const quickProc = { kill: quickKill, once: vi.fn(), exitCode: null }
    mocks.startQuick.mockResolvedValueOnce({ publicUrl: 'https://quick-fixture.trycloudflare.com', proc: quickProc })
    await ipc({ op: 'setTunnelMode', mode: 'quick' })
    expect(activeListenerCount()).toBe(0)
    const quickStarted = await ipc({ op: 'start' })
    expect(quickStarted.runtime.mcpUrl).toBe('https://quick-fixture.trycloudflare.com/mcp')
    expect(activeListenerCount()).toBe(1)

    // 4. Quick -> Tailscale with tailscale serve HTTPS opt-in
    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })
    expect(mocks.stopTunnel).toHaveBeenCalledWith(quickProc)
    expect(activeListenerCount()).toBe(0)
    const invalidPort = await ipc({ op: 'setTailscaleConfig', serveHttps: true, httpsPort: 99_999 })
    expect(invalidPort.runtime.error).toMatch(/1 and 65535/)
    const configured = await ipc({ op: 'setTailscaleConfig', serveHttps: true, httpsPort: 443 })
    expect(configured.config.tailscale).toEqual({ serveHttps: true, httpsPort: 443 })
    expect(configured.runtime.configuredMcpUrl).toBe('https://my-mac.tail1234.ts.net/mcp')

    const tsServe = await ipc({ op: 'start' })
    expect(tsServe.runtime.running).toBe(true)
    expect(tsServe.runtime.mcpUrl).toBe('https://my-mac.tail1234.ts.net/mcp')
    expect(fakeCli.proxies.get('443')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(fakeCli.proxies.get('8443')).toBe('http://127.0.0.1:3000')
    expect(readTailscaleServeMarker()).toMatchObject({ httpsPort: 443, host: 'my-mac.tail1234.ts.net' })

    // 5. Tailscale serve -> Off: removes ONLY port 443 BotArk rule; leaves user's 8443 rule untouched.
    const switchedOff = await ipc({ op: 'setTunnelMode', mode: 'off' })
    expect(switchedOff.runtime.running).toBe(false)
    expect(activeListenerCount()).toBe(0)
    expect(fakeCli.proxies.has('443')).toBe(false)
    expect(fakeCli.proxies.get('8443')).toBe('http://127.0.0.1:3000')
    expect(fakeCli.calls.some((c) => c.includes('reset'))).toBe(false)
    expect(readTailscaleServeMarker()).toBeUndefined()
  })

  it('recovers an orphaned BotArk tailscale serve rule on startup without touching user rules', async () => {
    const fakeCli = makeFakeTailscaleCli({
      initialUserRules: {
        '443': 'http://127.0.0.1:43210',
        '8443': 'http://127.0.0.1:3000'
      }
    })
    writeTailscaleServeMarker(
      {
        httpsPort: 443,
        target: 'http://127.0.0.1:43210',
        host: 'my-mac.tail1234.ts.net',
        createdAtMs: Date.now()
      },
      tailscaleServeMarkerPath()
    )
    resetDispatchMcpForTests()
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli: fakeCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: fakeCli.runCli }
    })
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)

    await vi.waitFor(() => {
      expect(fakeCli.proxies.has('443')).toBe(false)
    })
    expect(fakeCli.proxies.get('8443')).toBe('http://127.0.0.1:3000')
    expect(fakeCli.calls).toContainEqual(['serve', '--https=443', 'off'])
    expect(fakeCli.calls.some((c) => c.includes('reset'))).toBe(false)
    expect(readTailscaleServeMarker()).toBeUndefined()
  })

  it('G1: refuses to start tailscale serve when AllowFunnel is enabled on the target host:port and closes the listener', async () => {
    const dnsName = 'my-mac.tail1234.ts.net'
    const calls: string[][] = []
    const runCli: TailscaleCliRunner = async (_binary, args) => {
      calls.push([...args])
      if (args[0] === 'status') {
        return {
          ok: true,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: `${dnsName}.` },
            TailscaleIPs: [SIMULATED_TS_IP]
          }),
          stderr: ''
        }
      }
      if (args[0] === 'serve' && args[1] === 'status') {
        return {
          ok: true,
          stdout: JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            AllowFunnel: { [`${dnsName}:443`]: true }
          }),
          stderr: ''
        }
      }
      return { ok: true, stdout: '', stderr: '' }
    }
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli },
      serve: { binary: '/usr/bin/tailscale', runCli }
    })

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })
    await ipc({ op: 'setTailscaleConfig', serveHttps: true, httpsPort: 443 })

    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(false)
    expect(started.runtime.error).toMatch(/Tailscale Funnel \(public internet exposure\) is enabled on HTTPS port 443/)
    expect(activeListenerCount()).toBe(0)
    expect(calls.some((c) => c[0] === 'serve' && c[1] === '--bg')).toBe(false)
    expect(readTailscaleServeMarker()).toBeUndefined()
  })
})
