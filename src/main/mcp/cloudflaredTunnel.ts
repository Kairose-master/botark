import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Readable } from 'node:stream'
import { app } from 'electron'
import { nativeDisplayCopy } from '../nativeDisplayCopy'

const TUNNEL_START_TIMEOUT_MS = 30_000
const TUNNEL_STOP_GRACE_MS = 2_000
const MAX_TUNNEL_OUTPUT_BUFFER_CHARS = 65_536
const QUICK_TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/
const NAMED_TUNNEL_CONNECTED_RE = /Registered tunnel connection/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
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
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'PATHEXT'
] as const

export interface CloudflaredTunnelHandle {
  publicUrl: string
  proc: ChildProcessByStdio<null, Readable, Readable>
}

export interface NamedCloudflaredTunnelOptions {
  localUrl: string
  publicUrl: string
  tunnelToken: string
}

export interface CloudflaredStartHooks {
  /** Cancels startup immediately and kills the spawned child when aborted. */
  signal?: AbortSignal
  /** Invoked synchronously right after spawn so callers can track/kill in-flight children. */
  onSpawn?: (proc: ChildProcessByStdio<null, Readable, Readable>) => void
}

const stoppingTunnels = new WeakSet<object>()

export function normalizeNamedTunnelPublicUrl(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Public tunnel hostname is required.')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 300 || /\s/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Invalid public tunnel hostname.')
  }
  if (/^http:\/\//i.test(trimmed)) {
    throw new Error('Named tunnel public URL must use HTTPS (e.g. https://mcp.example.com).')
  }
  const withScheme = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('Invalid public tunnel hostname.')
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error('Named tunnel public URL must be an HTTPS origin without credentials.')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Named tunnel public URL must not include query parameters or fragments.')
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  if (path && path !== '/mcp') {
    throw new Error('Named tunnel public URL must point to the domain root (e.g. https://mcp.example.com).')
  }
  return parsed.origin
}

export function tryNormalizeNamedTunnelPublicUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    return normalizeNamedTunnelPublicUrl(raw)
  } catch {
    return undefined
  }
}

export function normalizeCloudflaredTunnelToken(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Cloudflare Tunnel token is required.')
  let candidate = raw.trim()
  if (!candidate || candidate.length > 16_384 || /[\u0000-\u001f\u007f]/.test(candidate)) {
    throw new Error('Invalid Cloudflare Tunnel token.')
  }
  // Accept a pasted `cloudflared tunnel run --token <TOKEN>` snippet without retaining the rest.
  if (/\s/.test(candidate)) {
    const match = /(?:^|\s)--token(?:=|\s+)([A-Za-z0-9+/=_-]+)/.exec(candidate)
    candidate = match?.[1] ?? ''
  }
  if (!candidate || !/^[A-Za-z0-9+/=_-]+$/.test(candidate)) {
    throw new Error('Invalid Cloudflare Tunnel token format.')
  }
  let decoded: Record<string, unknown> | undefined
  try {
    const normalized = candidate.replace(/-/g, '+').replace(/_/g, '/')
    const parsed: unknown = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) decoded = parsed as Record<string, unknown>
  } catch {
    decoded = undefined
  }
  const account = decoded?.['a']
  const tunnelId = decoded?.['t']
  const secret = decoded?.['s']
  if (
    typeof account !== 'string' ||
    !account ||
    typeof tunnelId !== 'string' ||
    !UUID_RE.test(tunnelId) ||
    typeof secret !== 'string' ||
    secret.length < 16
  ) {
    throw new Error('Invalid Cloudflare Tunnel token; copy the tunnel token from Cloudflare Zero Trust → Networks → Tunnels.')
  }
  return candidate
}

function sanitizedCloudflaredEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === 'string' && value) env[key] = value
  }
  return { ...env, NO_AUTOUPDATE: '1', ...extra }
}

function sanitizeTunnelError(text: string, secret?: string): string {
  let clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (secret) clean = clean.split(secret).join('[REDACTED]')
  clean = clean.replace(/\beyJ[A-Za-z0-9+/=_-]{8,}(?:\.[A-Za-z0-9_-]+){0,2}\b/g, '[REDACTED]')
  return clean.slice(-240)
}

export function stopCloudflaredTunnel(proc: ChildProcessByStdio<null, Readable, Readable> | null | undefined): void {
  if (!proc || typeof proc.exitCode === 'number' || proc.signalCode) return
  try {
    if (!proc.killed) proc.kill()
  } catch {
    return
  }
  if (typeof proc.once !== 'function' || stoppingTunnels.has(proc)) return
  stoppingTunnels.add(proc)
  const forceTimer = setTimeout(() => {
    if (typeof proc.exitCode !== 'number' && !proc.signalCode) {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already exited */
      }
    }
  }, TUNNEL_STOP_GRACE_MS)
  forceTimer.unref?.()
  proc.once('exit', () => clearTimeout(forceTimer))
}

export function cloudflaredBinary(): string | null {
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extraUnixDirs = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
  const roots = [
    process.resourcesPath ? join(process.resourcesPath, 'bin') : null,
    process.resourcesPath ?? null,
    join(app.getPath('userData'), 'bin'),
    join(process.cwd(), 'resources', 'bin'),
    ...extraUnixDirs,
    ...pathDirs
  ].filter((root): root is string => Boolean(root))

  for (const root of roots) {
    const candidate = join(root, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export async function startCloudflaredQuickTunnel(
  localUrl: string,
  hooks: CloudflaredStartHooks = {}
): Promise<CloudflaredTunnelHandle> {
  const binary = cloudflaredBinary()
  if (!binary) throw new Error('未找到 cloudflared，无法发布临时公网门户')
  if (hooks.signal?.aborted) throw new Error('cloudflared 隧道启动已取消')
  const proc = spawn(binary, ['tunnel', '--url', localUrl, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: sanitizedCloudflaredEnv()
  })
  hooks.onSpawn?.(proc)
  const found = await new Promise<string | undefined>((resolve) => {
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      hooks.signal?.removeEventListener('abort', onAbort)
      proc.stdout?.off('data', onData)
      proc.stderr?.off('data', onData)
      proc.off('exit', onExit)
      proc.off('error', onError)
      resolve(value)
    }
    const onAbort = (): void => {
      stopCloudflaredTunnel(proc)
      finish(undefined)
    }
    const timer = setTimeout(() => finish(undefined), TUNNEL_START_TIMEOUT_MS)
    let buffered = ''
    const onData = (chunk: Buffer | string): void => {
      buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      if (buffered.length > MAX_TUNNEL_OUTPUT_BUFFER_CHARS) {
        buffered = buffered.slice(-MAX_TUNNEL_OUTPUT_BUFFER_CHARS)
      }
      const match = QUICK_TUNNEL_URL_RE.exec(buffered)
      if (match) finish(match[0])
    }
    const onExit = (): void => finish(undefined)
    const onError = (): void => finish(undefined)
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.on('exit', onExit)
    proc.on('error', onError)
    if (hooks.signal?.aborted) onAbort()
    else hooks.signal?.addEventListener('abort', onAbort, { once: true })
  })
  if (!found || hooks.signal?.aborted) {
    stopCloudflaredTunnel(proc)
    throw new Error('cloudflared 隧道启动超时或失败')
  }
  return { publicUrl: found, proc }
}

/**
 * Starts a remotely-managed named Cloudflare Tunnel (`cloudflared tunnel ... run`) with
 * the tunnel token passed exclusively via `TUNNEL_TOKEN` in a minimal environment so
 * neither process listings (`ps`) nor child env inheritance expose BotArk secrets.
 */
export async function startCloudflaredNamedTunnel(
  options: NamedCloudflaredTunnelOptions,
  hooks: CloudflaredStartHooks = {}
): Promise<CloudflaredTunnelHandle> {
  const publicUrl = normalizeNamedTunnelPublicUrl(options.publicUrl)
  const token = normalizeCloudflaredTunnelToken(options.tunnelToken)
  const binary = cloudflaredBinary()
  if (!binary) {
    throw new Error(
      nativeDisplayCopy('未找到 cloudflared，无法启动命名域名隧道', 'cloudflared was not found; cannot start the named tunnel.')
    )
  }
  if (hooks.signal?.aborted) {
    throw new Error(
      nativeDisplayCopy('cloudflared 命名隧道启动已取消', 'Named cloudflared tunnel startup was canceled.')
    )
  }
  const proc = spawn(binary, ['tunnel', '--no-autoupdate', '--url', options.localUrl, 'run'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: sanitizedCloudflaredEnv({ TUNNEL_TOKEN: token })
  })
  hooks.onSpawn?.(proc)
  const result = await new Promise<{ ok: boolean; detail?: string; canceled?: boolean }>((resolve) => {
    let settled = false
    let buffered = ''
    const finish = (value: { ok: boolean; detail?: string; canceled?: boolean }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      hooks.signal?.removeEventListener('abort', onAbort)
      proc.stdout?.off('data', onData)
      proc.stderr?.off('data', onData)
      proc.off('exit', onExit)
      proc.off('error', onError)
      resolve(value)
    }
    const onAbort = (): void => {
      stopCloudflaredTunnel(proc)
      finish({ ok: false, canceled: true })
    }
    const timer = setTimeout(() => finish({ ok: false }), TUNNEL_START_TIMEOUT_MS)
    const onData = (chunk: Buffer | string): void => {
      buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (buffered.length > MAX_TUNNEL_OUTPUT_BUFFER_CHARS) {
        buffered = buffered.slice(-MAX_TUNNEL_OUTPUT_BUFFER_CHARS)
      }
      if (NAMED_TUNNEL_CONNECTED_RE.test(buffered)) finish({ ok: true })
    }
    const onExit = (code: number | null): void => finish({ ok: false, detail: buffered || `exit code ${code ?? 'unknown'}` })
    const onError = (err: Error): void => finish({ ok: false, detail: err.message })
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.on('exit', onExit)
    proc.on('error', onError)
    if (hooks.signal?.aborted) onAbort()
    else hooks.signal?.addEventListener('abort', onAbort, { once: true })
  })
  if (!result.ok || hooks.signal?.aborted) {
    stopCloudflaredTunnel(proc)
    if (result.canceled || hooks.signal?.aborted) {
      throw new Error(nativeDisplayCopy('cloudflared 命名隧道启动已取消', 'Named cloudflared tunnel startup was canceled.'))
    }
    const detail = result.detail ? sanitizeTunnelError(result.detail, token) : ''
    throw new Error(
      detail
        ? nativeDisplayCopy('cloudflared 命名隧道启动失败：{0}', 'The named cloudflared tunnel failed to start: {0}', [detail])
        : nativeDisplayCopy('cloudflared 命名隧道启动超时或失败', 'The named cloudflared tunnel failed to start or timed out.')
    )
  }
  return { publicUrl, proc }
}
