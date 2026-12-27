import { execFile } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { delimiter, join } from 'node:path'
import { app } from 'electron'
import type { DispatchTailscaleBackendState, DispatchTailscaleStatusView } from '@shared/dispatchMcp'
import {
  discoverTailscaleHosts,
  isLoopbackOrTailscaleAddress,
  isTailscaleAddress,
  type NetworkInterfaceMap
} from '../mobileSync/mobileSyncBindPolicy'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { nativeDisplayCopy } from '../nativeDisplayCopy'

export const TAILSCALE_SERVE_MARKER_FILE = 'botark-dispatch-tailscale-serve.json'
export const TAILSCALE_CLI_DEFAULT_TIMEOUT_MS = 5_000
export const TAILSCALE_SERVE_SETUP_TIMEOUT_MS = 10_000
const TAILSCALE_CLI_MAX_BUFFER_BYTES = 256 * 1024
const MAX_CLI_ERROR_DETAIL_CHARS = 240
const MAX_ARG_LENGTH = 512

const STRICT_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const LOOPBACK_PROXY_TARGET_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/
const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'XDG_RUNTIME_DIR',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'PATHEXT'
] as const

export interface TailscaleCliRunResult {
  ok: boolean
  stdout: string
  stderr: string
  code?: 'not_installed' | 'timeout' | 'aborted' | 'exit_nonzero' | 'output_too_large' | 'invalid_args'
  exitCode?: number | null
}

export type TailscaleCliRunner = (
  binary: string,
  args: readonly string[],
  opts: { timeoutMs: number; signal?: AbortSignal }
) => Promise<TailscaleCliRunResult>

export interface ParsedTailscaleCliStatus {
  ok: boolean
  reason?: 'malformed'
  backendState: DispatchTailscaleBackendState
  rawBackendState?: string
  dnsName?: string
  tailscaleIps: string[]
}

export interface TailscaleDetectDeps {
  ifaces?: NetworkInterfaceMap
  binary?: string | null
  runCli?: TailscaleCliRunner
  timeoutMs?: number
}

export interface StoredTailscaleServeMarker {
  httpsPort: number
  target: string
  host: string
  createdAtMs: number
}

export interface TailscaleServeStatus {
  /** Map of lowercase `"<host>:<port>"` -> root handler proxy URL. */
  webProxyByHostPort: Map<string, string>
  /** Map of lowercase `"<host>:<port>"` -> all configured handler mount paths (e.g. `"/"`, `"/grafana"`). */
  webHandlerPathsByHostPort: Map<string, string[]>
  /** Lowercase `"<host>:<port>"` entries with Tailscale Funnel (public internet exposure) enabled. */
  funnelEnabledHostPorts: Set<string>
  /** Ports with any TCP, Web, or Funnel serve rule configured. */
  configuredPorts: Set<number>
}

export interface TailscaleServeSetupOptions {
  localPort: number
  httpsPort: number
  dnsName: string
  markerPath?: string
  signal?: AbortSignal
}

export interface TailscaleServeHandle {
  mcpUrl: string
  target: string
  httpsPort: number
  dnsName: string
}

export interface TailscaleServeDeps {
  binary?: string | null
  runCli?: TailscaleCliRunner
  timeoutMs?: number
  markerPath?: string
}

export interface TailscaleServeTeardownResult {
  removed: boolean
  reason:
    | 'removed'
    | 'no_marker'
    | 'cli_missing'
    | 'already_absent'
    | 'not_ours'
    | 'shared_port'
    | 'status_unavailable'
    | 'remove_failed'
}

/** Strict `100.64.0.0/10` dotted-quad check (rejects brackets, IPv6, `%zone` suffixes, and `100.63.x` / `100.128.x`). */
export function isTailscaleIpv4(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    !raw.includes(':') &&
    !raw.includes('[') &&
    !raw.includes('%') &&
    isTailscaleAddress(raw)
  )
}

/** First local non-internal Tailscale IPv4 (`100.64.0.0/10`) from `os.networkInterfaces()`. */
export function discoverTailscaleIpv4(ifaces: NetworkInterfaceMap = networkInterfaces()): string | undefined {
  for (const host of discoverTailscaleHosts(ifaces)) {
    if (isTailscaleIpv4(host)) return host
  }
  return undefined
}

/**
 * Defense-in-depth peer gate for `req.socket.remoteAddress` only (never client headers).
 * Allows loopback (`127.0.0.0/8`, `::1`) and Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`),
 * unwrapping IPv4-mapped IPv6 forms and failing closed on anything else.
 */
export function isDispatchTailscaleRemoteAllowed(remoteAddress: string | null | undefined): boolean {
  return isLoopbackOrTailscaleAddress(remoteAddress)
}

/** Validates a MagicDNS hostname (`my-mac.tail1234.ts.net`), stripping a single trailing dot. */
export function normalizeTailscaleDnsName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let clean = raw.trim().toLowerCase()
  if (clean.endsWith('.')) clean = clean.slice(0, -1)
  if (!clean || clean.length > 253 || !STRICT_DNS_NAME_RE.test(clean)) return undefined
  return clean
}

export function isValidTailscalePort(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65_535
}

export function buildTailscaleServeMcpUrl(dnsName: string, httpsPort = 443): string {
  const host = normalizeTailscaleDnsName(dnsName)
  if (!host) throw new Error('Invalid Tailscale MagicDNS hostname.')
  if (!isValidTailscalePort(httpsPort)) throw new Error('Invalid Tailscale HTTPS port.')
  return httpsPort === 443 ? `https://${host}/mcp` : `https://${host}:${httpsPort}/mcp`
}

export function tailscaleBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const name = platform === 'win32' ? 'tailscale.exe' : 'tailscale'
  const candidates: string[] = []
  if (platform === 'darwin') {
    candidates.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale')
    candidates.push(join('/opt/homebrew/bin', name), join('/usr/local/bin', name), join('/usr/bin', name))
  } else if (platform === 'win32') {
    const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = env['LOCALAPPDATA']
    candidates.push(join(programFiles, 'Tailscale', name), join(programFilesX86, 'Tailscale', name))
    if (localAppData) candidates.push(join(localAppData, 'Tailscale', name))
  } else {
    candidates.push(join('/usr/bin', name), join('/usr/local/bin', name), join('/usr/sbin', name), join('/snap/bin', name))
  }
  const pathValue = env['PATH'] ?? env['Path'] ?? ''
  for (const dir of pathValue.split(delimiter)) {
    if (dir) candidates.push(join(dir, name))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function sanitizedTailscaleEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === 'string' && value) env[key] = value
  }
  return env
}

export function validateTailscaleArgv(args: readonly string[]): boolean {
  if (!Array.isArray(args) || args.length === 0 || args.length > 16) return false
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg || arg.length > MAX_ARG_LENGTH || /[\u0000-\u001f\u007f]/.test(arg)) {
      return false
    }
  }
  return true
}

function sanitizeCliDetail(stderr: string, stdout = ''): string {
  return (stderr || stdout).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(-MAX_CLI_ERROR_DETAIL_CHARS)
}

/** Executes `tailscale` strictly via `execFile` with an argv array, minimal env, and bounded timeout. */
export const runTailscaleCli: TailscaleCliRunner = (binary, args, opts) => {
  if (!binary) return Promise.resolve({ ok: false, stdout: '', stderr: '', code: 'not_installed' })
  if (!validateTailscaleArgv(args)) {
    return Promise.resolve({ ok: false, stdout: '', stderr: '', code: 'invalid_args' })
  }
  if (opts.signal?.aborted) {
    return Promise.resolve({ ok: false, stdout: '', stderr: '', code: 'aborted' })
  }
  return new Promise<TailscaleCliRunResult>((resolve) => {
    execFile(
      binary,
      [...args],
      {
        timeout: opts.timeoutMs,
        maxBuffer: TAILSCALE_CLI_MAX_BUFFER_BYTES,
        windowsHide: true,
        env: sanitizedTailscaleEnv(),
        encoding: 'utf8',
        ...(opts.signal ? { signal: opts.signal } : {})
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : ''
        const errOut = typeof stderr === 'string' ? stderr : ''
        if (!error) {
          resolve({ ok: true, stdout: out, stderr: errOut })
          return
        }
        const nodeErr = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
        if (nodeErr.name === 'AbortError' || nodeErr.code === 'ABORT_ERR' || opts.signal?.aborted) {
          resolve({ ok: false, stdout: out, stderr: errOut, code: 'aborted' })
          return
        }
        if (nodeErr.code === 'ENOENT') {
          resolve({ ok: false, stdout: out, stderr: errOut, code: 'not_installed' })
          return
        }
        if (nodeErr.killed || nodeErr.code === 'ETIMEDOUT' || nodeErr.signal === 'SIGTERM') {
          resolve({ ok: false, stdout: out, stderr: errOut, code: 'timeout' })
          return
        }
        if (nodeErr.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ ok: false, stdout: out, stderr: errOut, code: 'output_too_large' })
          return
        }
        const numericCode = typeof nodeErr.code === 'number' ? nodeErr.code : null
        resolve({ ok: false, stdout: out, stderr: errOut, code: 'exit_nonzero', exitCode: numericCode })
      }
    )
  })
}

/** Parses `tailscale status --json`, failing closed on malformed JSON or non-Running states. */
export function parseTailscaleStatusJson(raw: string): ParsedTailscaleCliStatus {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'malformed', backendState: 'unavailable', tailscaleIps: [] }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'malformed', backendState: 'unavailable', tailscaleIps: [] }
  }
  const rec = parsed as Record<string, unknown>
  const rawState = typeof rec['BackendState'] === 'string' ? rec['BackendState'].trim().slice(0, 64) : ''
  const authUrl = typeof rec['AuthURL'] === 'string' ? rec['AuthURL'].trim() : ''

  let backendState: DispatchTailscaleBackendState
  if (rawState === 'Running') backendState = 'running'
  else if (rawState === 'NeedsLogin' || (!rawState && Boolean(authUrl))) backendState = 'needs_login'
  else if (rawState) backendState = 'stopped'
  else backendState = 'unavailable'

  const self = rec['Self'] && typeof rec['Self'] === 'object' && !Array.isArray(rec['Self'])
    ? (rec['Self'] as Record<string, unknown>)
    : {}
  const currentTailnet =
    rec['CurrentTailnet'] && typeof rec['CurrentTailnet'] === 'object' && !Array.isArray(rec['CurrentTailnet'])
      ? (rec['CurrentTailnet'] as Record<string, unknown>)
      : {}

  let dnsName = normalizeTailscaleDnsName(self['DNSName'])
  if (!dnsName) {
    const hostName = typeof self['HostName'] === 'string' ? self['HostName'].trim() : ''
    const suffixRaw =
      typeof rec['MagicDNSSuffix'] === 'string'
        ? rec['MagicDNSSuffix']
        : typeof currentTailnet['MagicDNSSuffix'] === 'string'
          ? currentTailnet['MagicDNSSuffix']
          : ''
    const suffix = suffixRaw.trim().replace(/\.$/, '')
    if (hostName && suffix) dnsName = normalizeTailscaleDnsName(`${hostName}.${suffix}`)
  }

  const ips: string[] = []
  const seen = new Set<string>()
  const collect = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      if (isTailscaleIpv4(entry) && !seen.has(entry)) {
        seen.add(entry)
        ips.push(entry)
      }
    }
  }
  collect(rec['TailscaleIPs'])
  collect(self['TailscaleIPs'])

  return {
    ok: true,
    backendState,
    ...(rawState ? { rawBackendState: rawState } : {}),
    ...(dnsName ? { dnsName } : {}),
    tailscaleIps: ips
  }
}

/**
 * Detects local Tailscale availability via `tailscale status --json` (when the CLI is installed)
 * combined with strict `100.64.0.0/10` interface discovery via `os.networkInterfaces()`.
 * Fails closed whenever no Tailscale IPv4 interface exists or the daemon reports logged-out/stopped.
 */
export async function detectTailscaleStatus(deps: TailscaleDetectDeps = {}): Promise<DispatchTailscaleStatusView> {
  const ifaces = deps.ifaces ?? networkInterfaces()
  const tailscaleIpv4 = discoverTailscaleIpv4(ifaces)
  const binary = deps.binary !== undefined ? deps.binary : tailscaleBinary()
  const runCli = deps.runCli ?? runTailscaleCli

  if (!binary) {
    return {
      cliInstalled: false,
      backendState: tailscaleIpv4 ? 'running' : 'not_installed',
      ...(tailscaleIpv4 ? { tailscaleIpv4 } : {}),
      canBind: Boolean(tailscaleIpv4),
      serveAvailable: false
    }
  }

  const cli = await runCli(binary, ['status', '--json'], {
    timeoutMs: deps.timeoutMs ?? TAILSCALE_CLI_DEFAULT_TIMEOUT_MS
  })
  if (!cli.ok) {
    const notInstalled = cli.code === 'not_installed'
    return {
      cliInstalled: !notInstalled,
      backendState: notInstalled && !tailscaleIpv4 ? 'not_installed' : 'unavailable',
      ...(tailscaleIpv4 ? { tailscaleIpv4 } : {}),
      canBind: notInstalled && Boolean(tailscaleIpv4),
      serveAvailable: false
    }
  }

  const parsed = parseTailscaleStatusJson(cli.stdout)
  if (!parsed.ok) {
    return {
      cliInstalled: true,
      backendState: 'unavailable',
      ...(tailscaleIpv4 ? { tailscaleIpv4 } : {}),
      canBind: false,
      serveAvailable: false
    }
  }

  const canBind = Boolean(tailscaleIpv4) && parsed.backendState === 'running'
  const serveAvailable = Boolean(canBind && parsed.dnsName)
  return {
    cliInstalled: true,
    backendState: parsed.backendState,
    ...(parsed.rawBackendState ? { rawBackendState: parsed.rawBackendState } : {}),
    ...(tailscaleIpv4 ? { tailscaleIpv4 } : {}),
    ...(parsed.dnsName ? { dnsName: parsed.dnsName } : {}),
    canBind,
    serveAvailable
  }
}

/** Parses `tailscale serve status --json` into a port/host proxy, handler-path, and Funnel index. */
export function parseTailscaleServeStatusJson(raw: string): TailscaleServeStatus | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'null') {
    return {
      webProxyByHostPort: new Map(),
      webHandlerPathsByHostPort: new Map(),
      funnelEnabledHostPorts: new Set(),
      configuredPorts: new Set()
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  const webProxyByHostPort = new Map<string, string>()
  const webHandlerPathsByHostPort = new Map<string, string[]>()
  const funnelEnabledHostPorts = new Set<string>()
  const configuredPorts = new Set<number>()

  const addPortFromHostPort = (hostPort: string): void => {
    const portMatch = /:(\d{1,5})$/.exec(hostPort)
    if (!portMatch) return
    const port = Number(portMatch[1])
    if (isValidTailscalePort(port)) configuredPorts.add(port)
  }

  const tcp = rec['TCP']
  if (tcp && typeof tcp === 'object' && !Array.isArray(tcp)) {
    for (const key of Object.keys(tcp)) {
      if (/^\d{1,5}$/.test(key)) {
        const port = Number(key)
        if (isValidTailscalePort(port)) configuredPorts.add(port)
      }
    }
  }

  const allowFunnel = rec['AllowFunnel']
  if (allowFunnel && typeof allowFunnel === 'object' && !Array.isArray(allowFunnel)) {
    for (const [hostPort, enabled] of Object.entries(allowFunnel as Record<string, unknown>)) {
      if (enabled === true) {
        funnelEnabledHostPorts.add(hostPort.toLowerCase())
        addPortFromHostPort(hostPort)
      }
    }
  }

  const web = rec['Web']
  if (web && typeof web === 'object' && !Array.isArray(web)) {
    for (const [hostPort, value] of Object.entries(web as Record<string, unknown>)) {
      addPortFromHostPort(hostPort)
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const handlers = (value as Record<string, unknown>)['Handlers']
      if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) continue
      const key = hostPort.toLowerCase()
      webHandlerPathsByHostPort.set(key, Object.keys(handlers))
      const root = (handlers as Record<string, unknown>)['/']
      if (!root || typeof root !== 'object' || Array.isArray(root)) continue
      const proxy = (root as Record<string, unknown>)['Proxy']
      if (typeof proxy === 'string' && proxy) {
        webProxyByHostPort.set(key, proxy)
      }
    }
  }

  return { webProxyByHostPort, webHandlerPathsByHostPort, funnelEnabledHostPorts, configuredPorts }
}

export function findServeProxyForPort(
  status: TailscaleServeStatus,
  httpsPort: number,
  dnsName?: string
): string | undefined {
  if (dnsName) {
    const normalized = normalizeTailscaleDnsName(dnsName)
    if (normalized) {
      const exact = status.webProxyByHostPort.get(`${normalized}:${httpsPort}`)
      if (exact) return exact
    }
  }
  const suffix = `:${httpsPort}`
  for (const [hostPort, proxy] of status.webProxyByHostPort) {
    if (hostPort.endsWith(suffix)) return proxy
  }
  return undefined
}

/** True when Tailscale Funnel (public internet exposure) is enabled on `httpsPort` for `dnsName` or any host. */
export function isFunnelEnabledForPort(
  status: TailscaleServeStatus,
  httpsPort: number,
  dnsName?: string
): boolean {
  if (dnsName) {
    const normalized = normalizeTailscaleDnsName(dnsName)
    if (normalized && status.funnelEnabledHostPorts.has(`${normalized}:${httpsPort}`)) return true
  }
  const suffix = `:${httpsPort}`
  for (const hostPort of status.funnelEnabledHostPorts) {
    if (hostPort.endsWith(suffix)) return true
  }
  return false
}

/** True when any Web entry on `httpsPort` has handlers beyond the single root `'/'` path (e.g. `/grafana`). */
export function hasExtraServeHandlersOnPort(status: TailscaleServeStatus, httpsPort: number): boolean {
  const suffix = `:${httpsPort}`
  for (const [hostPort, paths] of status.webHandlerPathsByHostPort) {
    if (!hostPort.endsWith(suffix)) continue
    if (paths.length > 1 || paths.some((p) => p !== '/')) return true
  }
  return false
}

export function tailscaleServeMarkerPath(): string {
  return join(app.getPath('userData'), TAILSCALE_SERVE_MARKER_FILE)
}

function isValidStoredMarker(raw: unknown): raw is StoredTailscaleServeMarker {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (!isValidTailscalePort(rec['httpsPort'])) return false
  if (typeof rec['target'] !== 'string' || !LOOPBACK_PROXY_TARGET_RE.test(rec['target'])) return false
  const portMatch = LOOPBACK_PROXY_TARGET_RE.exec(rec['target'])
  if (!portMatch || !isValidTailscalePort(Number(portMatch[1]))) return false
  if (!normalizeTailscaleDnsName(rec['host'])) return false
  if (typeof rec['createdAtMs'] !== 'number' || !Number.isFinite(rec['createdAtMs']) || rec['createdAtMs'] <= 0) {
    return false
  }
  return true
}

export function readTailscaleServeMarker(filePath = tailscaleServeMarkerPath()): StoredTailscaleServeMarker | undefined {
  try {
    const marker = readJsonFile<StoredTailscaleServeMarker | undefined>(filePath, undefined, isValidStoredMarker)
    return marker
  } catch {
    return undefined
  }
}

export function writeTailscaleServeMarker(
  marker: StoredTailscaleServeMarker,
  filePath = tailscaleServeMarkerPath()
): void {
  writeJsonAtomic(filePath, marker, 0o600)
}

export function clearTailscaleServeMarker(filePath = tailscaleServeMarkerPath()): void {
  try {
    unlinkSync(filePath)
  } catch {
    /* already removed */
  }
}

/**
 * Configures `tailscale serve --bg --https=<port> http://127.0.0.1:<localPort>` on the tailnet.
 * Refuses to overwrite an existing non-BotArk serve rule on the same HTTPS port, and persists
 * a `0600` crash-recovery marker before invoking the CLI so teardown only ever removes our rule.
 */
export async function setupTailscaleServe(
  options: TailscaleServeSetupOptions,
  deps: TailscaleServeDeps = {}
): Promise<TailscaleServeHandle> {
  const host = normalizeTailscaleDnsName(options.dnsName)
  if (!host) {
    throw new Error(
      nativeDisplayCopy(
        'Tailscale MagicDNS 主机名不可用，无法配置 tailscale serve HTTPS。',
        'Tailscale MagicDNS hostname is unavailable; cannot configure tailscale serve HTTPS.'
      )
    )
  }
  if (!isValidTailscalePort(options.localPort) || !isValidTailscalePort(options.httpsPort)) {
    throw new Error(
      nativeDisplayCopy(
        'Tailscale HTTPS 端口必须是 1–65535 之间的整数。',
        'Tailscale HTTPS port must be an integer between 1 and 65535.'
      )
    )
  }
  if (options.signal?.aborted) {
    throw new Error(nativeDisplayCopy('tailscale serve 配置已取消。', 'tailscale serve setup was canceled.'))
  }

  const binary = deps.binary !== undefined ? deps.binary : tailscaleBinary()
  if (!binary) {
    throw new Error(
      nativeDisplayCopy(
        '未找到 tailscale CLI，无法启用 tailscale serve HTTPS。',
        'The tailscale CLI was not found; cannot enable tailscale serve HTTPS.'
      )
    )
  }
  const runCli = deps.runCli ?? runTailscaleCli
  const timeoutMs = deps.timeoutMs ?? TAILSCALE_SERVE_SETUP_TIMEOUT_MS
  const markerPath = deps.markerPath ?? options.markerPath ?? tailscaleServeMarkerPath()
  const target = `http://127.0.0.1:${options.localPort}`

  const statusRes = await runCli(binary, ['serve', 'status', '--json'], {
    timeoutMs,
    ...(options.signal ? { signal: options.signal } : {})
  })
  if (options.signal?.aborted || statusRes.code === 'aborted') {
    throw new Error(nativeDisplayCopy('tailscale serve 配置已取消。', 'tailscale serve setup was canceled.'))
  }
  if (!statusRes.ok) {
    const detail = sanitizeCliDetail(statusRes.stderr, statusRes.stdout)
    throw new Error(
      detail
        ? nativeDisplayCopy('无法读取 tailscale serve 状态：{0}', 'Could not read tailscale serve status: {0}', [detail])
        : nativeDisplayCopy('无法读取 tailscale serve 状态。', 'Could not read tailscale serve status.')
    )
  }
  const existingStatus = parseTailscaleServeStatusJson(statusRes.stdout)
  if (!existingStatus) {
    throw new Error(
      nativeDisplayCopy('tailscale serve 状态返回了无效的 JSON。', 'tailscale serve status returned invalid JSON.')
    )
  }
  if (isFunnelEnabledForPort(existingStatus, options.httpsPort, host)) {
    throw new Error(
      nativeDisplayCopy(
        'Tailscale HTTPS 端口 {0} 已启用 Funnel 公网暴露；BotArk 仅限 Tailnet 内访问，已拒绝配置 tailscale serve。请先关闭该端口的 Funnel 或更换端口。',
        'Tailscale Funnel (public internet exposure) is enabled on HTTPS port {0}; BotArk is tailnet-only and refused to configure tailscale serve. Disable Funnel on that port or choose a different port first.',
        [options.httpsPort]
      )
    )
  }
  if (existingStatus.configuredPorts.has(options.httpsPort)) {
    const existingProxy = findServeProxyForPort(existingStatus, options.httpsPort, host)
    if (existingProxy !== target) {
      throw new Error(
        nativeDisplayCopy(
          'Tailscale HTTPS 端口 {0} 已被其他 tailscale serve 规则占用；请更换端口或先移除该规则。',
          'Tailscale HTTPS port {0} is already used by another tailscale serve rule; choose a different port or remove that rule first.',
          [options.httpsPort]
        )
      )
    }
  }

  // Persist the exact rule identity BEFORE mutating tailscaled so a crash mid-command can still be recovered safely.
  writeTailscaleServeMarker(
    {
      httpsPort: options.httpsPort,
      target,
      host,
      createdAtMs: Date.now()
    },
    markerPath
  )

  const applyRes = await runCli(binary, ['serve', '--bg', `--https=${options.httpsPort}`, target], {
    timeoutMs,
    ...(options.signal ? { signal: options.signal } : {})
  })
  if (!applyRes.ok || options.signal?.aborted) {
    await teardownTailscaleServe({ binary, runCli, timeoutMs, markerPath }).catch(() => undefined)
    if (options.signal?.aborted || applyRes.code === 'aborted') {
      throw new Error(nativeDisplayCopy('tailscale serve 配置已取消。', 'tailscale serve setup was canceled.'))
    }
    if (applyRes.code === 'timeout') {
      throw new Error(
        nativeDisplayCopy('tailscale serve 配置超时。', 'tailscale serve setup timed out.')
      )
    }
    const detail = sanitizeCliDetail(applyRes.stderr, applyRes.stdout)
    throw new Error(
      detail
        ? nativeDisplayCopy('tailscale serve 配置失败：{0}', 'tailscale serve setup failed: {0}', [detail])
        : nativeDisplayCopy('tailscale serve 配置失败。', 'tailscale serve setup failed.')
    )
  }

  return {
    mcpUrl: buildTailscaleServeMcpUrl(host, options.httpsPort),
    target,
    httpsPort: options.httpsPort,
    dnsName: host
  }
}

/**
 * Removes ONLY the exact `tailscale serve` rule previously created by BotArk (matched by port,
 * MagicDNS host, and loopback proxy target via `tailscale serve status --json`). Never invokes
 * `tailscale serve reset` and never deletes user-owned serve rules.
 */
export async function teardownTailscaleServe(
  deps: TailscaleServeDeps = {}
): Promise<TailscaleServeTeardownResult> {
  const markerPath = deps.markerPath ?? tailscaleServeMarkerPath()
  const marker = readTailscaleServeMarker(markerPath)
  if (!marker) return { removed: false, reason: 'no_marker' }

  const binary = deps.binary !== undefined ? deps.binary : tailscaleBinary()
  if (!binary) return { removed: false, reason: 'cli_missing' }
  const runCli = deps.runCli ?? runTailscaleCli
  const timeoutMs = deps.timeoutMs ?? TAILSCALE_CLI_DEFAULT_TIMEOUT_MS

  const statusRes = await runCli(binary, ['serve', 'status', '--json'], { timeoutMs })
  if (!statusRes.ok) {
    if (statusRes.code === 'not_installed') return { removed: false, reason: 'cli_missing' }
    return { removed: false, reason: 'status_unavailable' }
  }
  const status = parseTailscaleServeStatusJson(statusRes.stdout)
  if (!status) return { removed: false, reason: 'status_unavailable' }

  const proxy = findServeProxyForPort(status, marker.httpsPort, marker.host)
  if (proxy === marker.target) {
    if (hasExtraServeHandlersOnPort(status, marker.httpsPort)) {
      // Another handler path (e.g. /grafana) shares this HTTPS port; never drop the whole port.
      return { removed: false, reason: 'shared_port' }
    }
    const offRes = await runCli(binary, ['serve', `--https=${marker.httpsPort}`, 'off'], { timeoutMs })
    if (!offRes.ok) return { removed: false, reason: 'remove_failed' }
    clearTailscaleServeMarker(markerPath)
    return { removed: true, reason: 'removed' }
  }

  // Either already absent or replaced by a different user rule — never touch someone else's serve config.
  clearTailscaleServeMarker(markerPath)
  if (!status.configuredPorts.has(marker.httpsPort)) {
    return { removed: false, reason: 'already_absent' }
  }
  return { removed: false, reason: 'not_ours' }
}
