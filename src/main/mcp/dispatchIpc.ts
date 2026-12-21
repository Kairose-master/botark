import type { ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL,
  type DispatchAgentTarget,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchTokenView,
  type DispatchTunnelMode
} from '@shared/dispatchMcp'
import { listGrokAccountIds } from '../grok/grokSandAuth'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { deleteVaultSecret, getVaultSecret, setVaultSecret } from '../securityVault'
import {
  CloudflareAccessVerifier,
  normalizeCloudflareAccessAudience,
  normalizeCloudflareAccessConfig,
  normalizeCloudflareAccessTeamDomain
} from './cloudflareAccess'
import {
  normalizeCloudflaredTunnelToken,
  normalizeNamedTunnelPublicUrl,
  startCloudflaredNamedTunnel,
  startCloudflaredQuickTunnel,
  stopCloudflaredTunnel
} from './cloudflaredTunnel'
import { DispatchApprovalCoordinator, DISPATCH_APPROVAL_DEFAULT_TIMEOUT_MS } from './dispatchApprovals'
import { DispatchAuditLog } from './dispatchAuditLog'
import { listGrokAgentsForAccounts, runDelegatedGrokTask } from './dispatchGrok'
import { effectiveDispatchTargets, isHardDeniedDispatchCategory, resolveDispatchCategoryPolicy, sanitizeDispatchCategoryPolicies } from './dispatchPolicy'
import {
  dispatchTokenHashMatches,
  extractDispatchBearerToken,
  generateDispatchToken,
  hashDispatchToken,
  startDispatchMcpServer,
  type DispatchAuthResult,
  type RunningDispatchServer
} from './dispatchServer'
import {
  loadDispatchMcpConfig,
  sanitizeDispatchTargets,
  saveDispatchMcpConfig,
  type StoredDispatchMcpConfig,
  type StoredDispatchToken
} from './dispatchStore'

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
const LOOPBACK_HOST = '127.0.0.1'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const MIN_ENV_TOKEN_LEN = 16
const LAST_USED_PERSIST_INTERVAL_MS = 30_000
export const DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY = 'internal.dispatch.cloudflare-tunnel-token'

/**
 * Optional environment variables for server / headless deployments (ignored for manual UI starts):
 * - `BOTARK_DISPATCH_AUTOSTART=1` — start automatically when the app is ready (no tunnel unless enabled below).
 * - `BOTARK_DISPATCH_PERSISTENT=1` — disable idle auto-shutdown and omit `expiresAt`.
 * - `BOTARK_DISPATCH_IDLE_TIMEOUT_MS=<ms>` — validated non-negative integer (`0` = persistent, `> 0` = custom idle timeout).
 * - `BOTARK_DISPATCH_HOST` — listener bind address (defaults to `127.0.0.1`).
 * - `BOTARK_DISPATCH_PORT` — fixed listener port (`1..65535`; invalid/unset uses an ephemeral port).
 * - `BOTARK_DISPATCH_TOKEN_SHA256` (preferred 64-char hex digest) or `BOTARK_DISPATCH_TOKEN` (>= 16 chars, hashed in memory only).
 * - `BOTARK_DISPATCH_TUNNEL=1` — opt in to starting a `cloudflared` quick tunnel during headless autostart
 *   (intentionally skips the desktop confirmation dialog).
 */
export interface DispatchServerEnvConfig {
  autostart: boolean
  persistent: boolean
  tunnel: boolean
  host: string
  port: number
  /** Custom idle timeout in milliseconds parsed from `BOTARK_DISPATCH_IDLE_TIMEOUT_MS` (`0` = persistent). */
  idleTimeoutMs?: number
  /** Pre-hashed or in-memory SHA-256 digest derived from env; plaintext is never persisted or logged. */
  tokenSha256?: string
  /** Warning if an env token was supplied but rejected (e.g. too short). */
  tokenWarning?: string
  /** Validation warnings for any ignored env values. */
  warnings: string[]
}

function isEnvTruthy(raw: string | undefined): boolean {
  return Boolean(raw && /^(1|true|yes|on)$/i.test(raw.trim()))
}

export function readDispatchServerEnvConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): DispatchServerEnvConfig {
  const warnings: string[] = []
  const rawPort = env['BOTARK_DISPATCH_PORT']?.trim()
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 0
  const port =
    rawPort && /^\d+$/.test(rawPort) && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535
      ? parsedPort
      : 0
  if (rawPort && port === 0) {
    warnings.push('BOTARK_DISPATCH_PORT must be an integer between 1 and 65535; ignoring.')
  }

  const host = env['BOTARK_DISPATCH_HOST']?.trim() || LOOPBACK_HOST
  const rawIdle = env['BOTARK_DISPATCH_IDLE_TIMEOUT_MS']?.trim()
  let parsedIdleTimeoutMs: number | undefined
  if (rawIdle) {
    const n = Number(rawIdle)
    if (/^\d+$/.test(rawIdle) && Number.isSafeInteger(n) && n >= 0) {
      parsedIdleTimeoutMs = n
    } else {
      warnings.push('BOTARK_DISPATCH_IDLE_TIMEOUT_MS must be a non-negative integer; ignoring.')
    }
  }
  const persistent = isEnvTruthy(env['BOTARK_DISPATCH_PERSISTENT']) || parsedIdleTimeoutMs === 0

  let tokenSha256: string | undefined
  let tokenWarning: string | undefined
  const envHash = env['BOTARK_DISPATCH_TOKEN_SHA256']?.trim()
  const envToken = env['BOTARK_DISPATCH_TOKEN']?.trim()
  if (envHash) {
    if (SHA256_HEX_RE.test(envHash)) {
      tokenSha256 = envHash.toLowerCase()
    } else {
      tokenWarning = 'BOTARK_DISPATCH_TOKEN_SHA256 must be a 64-character hex SHA-256 digest; ignoring.'
      warnings.push(tokenWarning)
    }
  } else if (envToken) {
    if (envToken.length >= MIN_ENV_TOKEN_LEN) {
      tokenSha256 = hashDispatchToken(envToken)
    } else {
      tokenWarning = `BOTARK_DISPATCH_TOKEN must be at least ${MIN_ENV_TOKEN_LEN} characters; ignoring.`
      warnings.push(tokenWarning)
    }
  }

  return {
    autostart: isEnvTruthy(env['BOTARK_DISPATCH_AUTOSTART']),
    persistent,
    tunnel: isEnvTruthy(env['BOTARK_DISPATCH_TUNNEL']),
    host,
    port,
    ...(parsedIdleTimeoutMs !== undefined ? { idleTimeoutMs: parsedIdleTimeoutMs } : {}),
    ...(tokenSha256 ? { tokenSha256 } : {}),
    ...(tokenWarning ? { tokenWarning } : {}),
    warnings
  }
}

interface ActiveConnector {
  server: RunningDispatchServer
  tunnel: ChildProcessByStdio<null, Readable, Readable> | null
  tunnelMode: DispatchTunnelMode
  mcpUrl: string
  persistent: boolean
  idleTimeoutMs: number
  expiresAt?: number
  idleTimer: ReturnType<typeof setTimeout> | null
  /** SHA-256 hash committed after a headless server starts cleanly (memory only); cleared by explicit UI token rotation. */
  envTokenHash?: string
  envTokenCreatedAtMs?: number
}

let cachedConfig: StoredDispatchMcpConfig | undefined
/** Kept only in main-process memory for the current session so the user can copy the default token; never logged or written to disk. */
let sessionToken: string | undefined
/** Last start/autostart failure surfaced in `stateView()` until a successful start or explicit stop. */
let lastRuntimeError: string | undefined
interface PendingStart {
  generation: number
  promise?: Promise<DispatchMcpStateView>
  abortController: AbortController
  server?: RunningDispatchServer
  tunnel?: ChildProcessByStdio<null, Readable, Readable> | null
}

let active: ActiveConnector | undefined
let pendingStart: PendingStart | undefined
let stopGeneration = 0
let currentOwner: (() => BrowserWindow | null) | null = null
let tunnelEnabled = true
let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
let approvalTimeoutMs = DISPATCH_APPROVAL_DEFAULT_TIMEOUT_MS
let registered = false
let auditLog: DispatchAuditLog | undefined
let approvals: DispatchApprovalCoordinator | undefined
let hasVaultTunnelToken = false
let vaultTunnelTokenLoaded = false
let accessVerifier: CloudflareAccessVerifier | undefined
let accessVerifierKey = ''
const lastUsedPersistedAt = new Map<string, number>()

function config(): StoredDispatchMcpConfig {
  if (!cachedConfig) cachedConfig = loadDispatchMcpConfig()
  return cachedConfig
}

function persist(next: StoredDispatchMcpConfig): void {
  cachedConfig = saveDispatchMcpConfig(next)
}

async function ensureVaultTunnelTokenLoaded(): Promise<boolean> {
  if (!vaultTunnelTokenLoaded) {
    const existing = await getVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY).catch(() => null)
    hasVaultTunnelToken = Boolean(existing)
    vaultTunnelTokenLoaded = true
  }
  return hasVaultTunnelToken
}

async function verifyAccessRequest(
  headers: import('node:http').IncomingHttpHeaders
): Promise<{ ok: true; identity?: string } | { ok: false; reason: string }> {
  const access = config().cloudflareAccess
  if (!access.enabled) return { ok: true }
  try {
    const issuer = normalizeCloudflareAccessTeamDomain(access.teamDomain)
    const audience = normalizeCloudflareAccessAudience(access.audience)
    const key = `${issuer}\0${audience}`
    if (!accessVerifier || accessVerifierKey !== key) {
      accessVerifier = new CloudflareAccessVerifier({ teamDomain: issuer, audience })
      accessVerifierKey = key
    }
    return await accessVerifier.verifyRequestHeaders(headers)
  } catch {
    return { ok: false, reason: 'access_misconfigured' }
  }
}

function getAuditLog(): DispatchAuditLog {
  if (!auditLog) auditLog = new DispatchAuditLog()
  return auditLog
}

function notifyDecisionsChanged(): void {
  for (const win of BrowserWindow.getAllWindows?.() ?? []) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL)
    } catch {
      /* renderer may be reloading */
    }
  }
}

function getApprovals(): DispatchApprovalCoordinator {
  if (!approvals) {
    approvals = new DispatchApprovalCoordinator({
      timeoutMs: approvalTimeoutMs,
      onChanged: notifyDecisionsChanged
    })
  }
  return approvals
}

function hasActiveStoredToken(cfg: StoredDispatchMcpConfig): boolean {
  return cfg.tokens.some((t) => t.revokedAtMs === undefined)
}

function defaultToken(cfg: StoredDispatchMcpConfig): StoredDispatchToken | undefined {
  return cfg.tokens.find((t) => t.kind === 'default' && t.revokedAtMs === undefined)
}

function isDefaultTokenRevealable(cfg: StoredDispatchMcpConfig): boolean {
  const def = defaultToken(cfg)
  return Boolean(sessionToken && def && dispatchTokenHashMatches(hashDispatchToken(sessionToken), def.tokenSha256))
}

function ensureSessionToken(): string {
  const cfg = config()
  const existing = defaultToken(cfg)
  if (sessionToken && existing && dispatchTokenHashMatches(hashDispatchToken(sessionToken), existing.tokenSha256)) {
    return sessionToken
  }
  const token = generateDispatchToken()
  const now = Date.now()
  const others = cfg.tokens.filter((t) => t.kind !== 'default' || t.revokedAtMs !== undefined)
  const entry: StoredDispatchToken = {
    id: 'default',
    label: 'Default',
    kind: 'default',
    tokenSha256: hashDispatchToken(token),
    createdAtMs: now,
    allowedTargets: [...cfg.allowedTargets]
  }
  persist({
    ...cfg,
    tokens: [entry, ...others]
  })
  sessionToken = token
  return token
}

function authenticateCaller(header: string | string[] | undefined): DispatchAuthResult {
  const raw = extractDispatchBearerToken(header)
  if (!raw) return { status: 'unauthorized' }
  const suppliedHash = hashDispatchToken(raw)
  const cfg = config()

  for (const token of cfg.tokens) {
    if (!dispatchTokenHashMatches(suppliedHash, token.tokenSha256)) continue
    if (token.revokedAtMs !== undefined) {
      return { status: 'revoked', tokenId: token.id, tokenLabel: token.label }
    }
    const now = Date.now()
    token.lastUsedAtMs = now
    const prevPersist = lastUsedPersistedAt.get(token.id) ?? 0
    if (now - prevPersist >= LAST_USED_PERSIST_INTERVAL_MS) {
      lastUsedPersistedAt.set(token.id, now)
      persist(cfg)
    }
    return {
      status: 'ok',
      caller: {
        tokenId: token.id,
        credentialId: token.tokenSha256,
        tokenLabel: token.label,
        kind: token.kind,
        allowedTargets: effectiveDispatchTargets(cfg.allowedTargets, token.allowedTargets)
      }
    }
  }

  const envHash = active?.envTokenHash
  if (envHash && dispatchTokenHashMatches(suppliedHash, envHash)) {
    return {
      status: 'ok',
      caller: {
        tokenId: 'env',
        credentialId: envHash,
        tokenLabel: 'Environment token',
        kind: 'env',
        allowedTargets: [...cfg.allowedTargets]
      }
    }
  }
  if (active?.server.isCredentialRevoked(suppliedHash)) {
    return { status: 'revoked', tokenId: 'revoked', tokenLabel: 'Revoked token' }
  }
  return { status: 'unauthorized' }
}

function isCallerActive(tokenId: string, credentialId?: string): boolean {
  if (tokenId === 'env') {
    return Boolean(active?.envTokenHash && (!credentialId || active.envTokenHash === credentialId))
  }
  const token = config().tokens.find((t) => t.id === tokenId)
  return Boolean(token && token.revokedAtMs === undefined && (!credentialId || token.tokenSha256 === credentialId))
}

function resolveCallerEffectiveScope(tokenId: string, credentialId?: string): DispatchAgentTarget[] | undefined {
  const cfg = config()
  if (tokenId === 'env') {
    return active?.envTokenHash && (!credentialId || active.envTokenHash === credentialId)
      ? [...cfg.allowedTargets]
      : undefined
  }
  const token = cfg.tokens.find((t) => t.id === tokenId)
  if (!token || token.revokedAtMs !== undefined || (credentialId && token.tokenSha256 !== credentialId)) {
    return undefined
  }
  return effectiveDispatchTargets(cfg.allowedTargets, token.allowedTargets)
}

function touchConnector(): void {
  if (!active) return
  if (active.idleTimer) {
    clearTimeout(active.idleTimer)
    active.idleTimer = null
  }
  if (active.persistent || active.idleTimeoutMs <= 0) {
    active.expiresAt = undefined
    return
  }
  active.expiresAt = Date.now() + active.idleTimeoutMs
  active.idleTimer = setTimeout(() => {
    void stopDispatchConnector()
  }, active.idleTimeoutMs)
  active.idleTimer.unref?.()
}

function tokenViews(cfg: StoredDispatchMcpConfig): DispatchTokenView[] {
  const revealable = isDefaultTokenRevealable(cfg)
  const views: DispatchTokenView[] = cfg.tokens.map((t) => ({
    id: t.id,
    label: t.label,
    kind: t.kind,
    createdAtMs: t.createdAtMs,
    allowedTargets: t.allowedTargets.map((target) => ({ ...target })),
    ...(t.revokedAtMs !== undefined ? { revokedAtMs: t.revokedAtMs } : {}),
    ...(t.lastUsedAtMs !== undefined ? { lastUsedAtMs: t.lastUsedAtMs } : {}),
    ...(t.kind === 'default' && revealable ? { sessionRevealable: true } : {})
  }))
  if (active?.envTokenHash) {
    views.unshift({
      id: 'env',
      label: 'Environment token',
      kind: 'env',
      createdAtMs: active.envTokenCreatedAtMs ?? Date.now(),
      allowedTargets: cfg.allowedTargets.map((target) => ({ ...target }))
    })
  }
  return views
}

function stateView(opts: { includeToken?: boolean; error?: string } = {}): DispatchMcpStateView {
  const cfg = config()
  const envHash = active?.envTokenHash
  const def = defaultToken(cfg)
  const error = opts.error ?? (!active ? lastRuntimeError : undefined)
  const revealable = isDefaultTokenRevealable(cfg)
  return {
    config: {
      allowedTargets: cfg.allowedTargets.map((target) => ({ ...target })),
      confirmEachTask: cfg.categoryPolicies.send === 'ask',
      categoryPolicies: { ...cfg.categoryPolicies },
      hasToken: Boolean(envHash || hasActiveStoredToken(cfg)),
      ...(def ? { tokenCreatedAtMs: def.createdAtMs } : {}),
      tokens: tokenViews(cfg),
      tunnelMode: cfg.tunnelMode,
      namedTunnel: {
        publicUrl: cfg.namedTunnel.publicUrl,
        hasToken: hasVaultTunnelToken,
        persistent: cfg.namedTunnel.persistent
      },
      cloudflareAccess: { ...cfg.cloudflareAccess }
    },
    runtime: {
      running: Boolean(active),
      ...(active ? { mcpUrl: active.mcpUrl } : {}),
      ...(!active && cfg.namedTunnel.publicUrl ? { configuredMcpUrl: `${cfg.namedTunnel.publicUrl}/mcp` } : {}),
      tunnelMode: active ? active.tunnelMode : cfg.tunnelMode,
      ...(active?.expiresAt !== undefined ? { expiresAt: active.expiresAt } : {}),
      ...(error ? { error } : {})
    },
    ...(opts.includeToken && sessionToken && !envHash && revealable ? { token: sessionToken, tokenId: 'default' } : {})
  }
}

async function confirmPublicTunnel(
  owner: BrowserWindow,
  agentCount: number,
  mode: DispatchTunnelMode = 'quick',
  publicUrl?: string,
  persistent = false
): Promise<boolean> {
  const idleMinutes = Math.max(1, Math.round(idleTimeoutMs / 60_000))
  const accessOn = config().cloudflareAccess.enabled
  const intro =
    mode === 'named' && publicUrl
      ? nativeDisplayCopy(
          '开启后将通过你自己的 Cloudflare 命名隧道在 {0}/mcp 发布专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {1} 个 Grok Bot 智能体。\n\n',
          'This publishes a dedicated MCP connector at {0}/mcp through your own named Cloudflare Tunnel so you can delegate tasks from a ChatGPT / Dot private chat to your {1} allowed Grok Bot agents.\n\n',
          [publicUrl, agentCount]
        )
      : nativeDisplayCopy(
          '开启后将通过临时 HTTPS 隧道（trycloudflare.com）发布一个专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {0} 个 Grok Bot 智能体。\n\n',
          'This publishes a dedicated MCP connector through a temporary HTTPS tunnel (trycloudflare.com) so you can delegate tasks from a ChatGPT / Dot private chat to your {0} allowed Grok Bot agents.\n\n',
          [agentCount]
        )
  const closing = persistent
    ? nativeDisplayCopy(
        '• 持续运行（无空闲自动关闭）；点击停止、切换为关闭、删除账号或退出应用时立即关闭',
        '• Runs persistently (no idle auto-shutdown); closes immediately when you click Stop, switch tunnel Off, remove an account, or quit BotArk.'
      )
    : nativeDisplayCopy(
        '• 空闲 {0} 分钟后或点击停止、退出应用时自动关闭',
        '• Closes automatically after {0} minutes of inactivity, when you click Stop, or when BotArk quits.',
        [idleMinutes]
      )
  const accessNote = accessOn
    ? nativeDisplayCopy(
        '\n• 已在源站启用 Cloudflare Access JWT 校验，绕过 Access 的直连请求将被拒绝（403）',
        '\n• Cloudflare Access JWT verification is enforced at the origin; direct requests bypassing Access are rejected (403).'
      )
    : ''
  const choice = await dialog.showMessageBox(owner, {
    type: 'question',
    message: nativeDisplayCopy(
      '为 ChatGPT / Dot 开启 BotArk 跨平台调度连接器？',
      'Enable the BotArk dispatch connector for ChatGPT / Dot?'
    ),
    detail:
      intro +
      nativeDisplayCopy(
        '• 仅允许访问你在设置中勾选的智能体，每次任务都在全新独立对话中运行\n• 每个请求都必须携带随机 256 位 Bearer Token（本地仅存哈希）\n',
        '• Only the agents you checked in Settings are reachable; each task runs in a fresh, isolated conversation.\n• Every request requires a random 256-bit Bearer token (only its hash is stored on disk).\n'
      ) +
      closing +
      accessNote,
    buttons: [
      nativeDisplayCopy('取消', 'Cancel'),
      nativeDisplayCopy('开启连接器', 'Enable connector')
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return choice.response === 1
}

async function listAllowedAgents(targets: readonly DispatchAgentTarget[]) {
  if (targets.length === 0) return []
  const allowedKeys = new Set(targets.map((t) => `${t.accountId}:${t.agentId}`))
  const accountIds = [...new Set(targets.map((t) => t.accountId))]
  const agents = await listGrokAgentsForAccounts(accountIds)
  return agents.filter((agent) => allowedKeys.has(`${agent.accountId}:${agent.agentId}`))
}

async function startConnectorInternal(
  owner: BrowserWindow | null,
  pending: PendingStart,
  options: { envConfig?: DispatchServerEnvConfig; headless?: boolean } = {}
): Promise<DispatchMcpStateView> {
  const { generation } = pending
  const isCurrent = (): boolean => generation === stopGeneration && !pending.abortController.signal.aborted
  const isHeadless = options.headless === true
  const cfg = config()
  // Apply env overrides strictly for headless autostart; manual UI starts always use explicit desktop defaults.
  const envCfg = isHeadless ? (options.envConfig ?? readDispatchServerEnvConfig()) : undefined
  const host = envCfg?.host ?? LOOPBACK_HOST
  const port = envCfg?.port ?? 0
  const tunnelMode: DispatchTunnelMode = envCfg
    ? envCfg.tunnel
      ? 'quick'
      : 'off'
    : tunnelEnabled
      ? cfg.tunnelMode
      : 'off'
  const namedPersistent = !envCfg && tunnelMode === 'named' && cfg.namedTunnel.persistent
  const effectiveIdleTimeoutMs = envCfg
    ? (envCfg.persistent ? 0 : (envCfg.idleTimeoutMs ?? idleTimeoutMs))
    : namedPersistent
      ? 0
      : idleTimeoutMs
  const persistent = Boolean(envCfg?.persistent || namedPersistent || effectiveIdleTimeoutMs <= 0)

  const failStart = (error: string): DispatchMcpStateView => {
    lastRuntimeError = error
    return stateView({ error })
  }

  if (cfg.allowedTargets.length === 0) {
    return failStart(
      nativeDisplayCopy(
        '请先在下方勾选至少一个允许委派的 Grok Bot 智能体。',
        'Select at least one Grok Bot agent below before enabling the connector.'
      )
    )
  }
  if (active) {
    touchConnector()
    const hasEnvToken = Boolean(active.envTokenHash)
    if (!hasEnvToken) ensureSessionToken()
    return stateView({ includeToken: !hasEnvToken })
  }

  let namedTunnelToken: string | undefined
  if (tunnelMode === 'named') {
    if (!cfg.namedTunnel.publicUrl) {
      return failStart(
        nativeDisplayCopy(
          '请先填写命名隧道的公网域名（例如 https://mcp.example.com）。',
          'Enter your named tunnel public hostname (e.g. https://mcp.example.com) before enabling the connector.'
        )
      )
    }
    const storedToken = await getVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY).catch(() => null)
    if (!isCurrent()) return stateView()
    if (!storedToken) {
      hasVaultTunnelToken = false
      vaultTunnelTokenLoaded = true
      return failStart(
        nativeDisplayCopy(
          '请先保存 Cloudflare Tunnel 令牌（Token）后再开启命名隧道。',
          'Save your Cloudflare Tunnel token before enabling the named tunnel.'
        )
      )
    }
    hasVaultTunnelToken = true
    vaultTunnelTokenLoaded = true
    namedTunnelToken = storedToken
  }

  if (tunnelMode !== 'off' && !isHeadless) {
    if (!owner) {
      return failStart(nativeDisplayCopy('已取消开启跨平台调度连接器。', 'Connector setup was canceled.'))
    }
    const approved = await confirmPublicTunnel(
      owner,
      cfg.allowedTargets.length,
      tunnelMode,
      cfg.namedTunnel.publicUrl,
      persistent
    )
    if (!isCurrent()) return stateView()
    if (!approved) {
      return failStart(nativeDisplayCopy('已取消开启跨平台调度连接器。', 'Connector setup was canceled.'))
    }
  }

  // Commit the env token onto `active` only after the listener (and optional tunnel) start cleanly.
  const candidateEnvTokenHash = isHeadless ? envCfg?.tokenSha256 : undefined
  if (isHeadless) {
    if (!candidateEnvTokenHash && !hasActiveStoredToken(config())) {
      return failStart(
        'Set BOTARK_DISPATCH_TOKEN_SHA256 (or configure a token in Settings) before enabling headless autostart.'
      )
    }
  } else {
    ensureSessionToken()
  }

  let connector: ActiveConnector | undefined
  let server: RunningDispatchServer
  try {
    server = await startDispatchMcpServer({
      authenticate: authenticateCaller,
      verifyAccess: verifyAccessRequest,
      isCallerActive,
      getCallerScope: resolveCallerEffectiveScope,
      getPolicy: (category) => resolveDispatchCategoryPolicy(config().categoryPolicies, category),
      listAgents: listAllowedAgents,
      runTask: runDelegatedGrokTask,
      requestApproval: (request) => getApprovals().requestApproval({ ...request, timeoutMs: approvalTimeoutMs }),
      onAudit: (entry) => getAuditLog().record(entry),
      host,
      port,
      onActivity: touchConnector
    })
  } catch (error) {
    namedTunnelToken = undefined
    if (!isCurrent()) return stateView()
    return failStart(error instanceof Error ? error.message : String(error))
  }
  pending.server = server
  if (!isCurrent()) {
    namedTunnelToken = undefined
    await server.close()
    return stateView()
  }

  let tunnel: ChildProcessByStdio<null, Readable, Readable> | null = null
  let mcpUrl = server.mcpUrl
  if (tunnelMode !== 'off') {
    const hooks = {
      signal: pending.abortController.signal,
      onSpawn: (proc: ChildProcessByStdio<null, Readable, Readable>) => {
        pending.tunnel = proc
        if (!isCurrent()) stopCloudflaredTunnel(proc)
      }
    }
    try {
      const handle =
        tunnelMode === 'named' && namedTunnelToken
          ? await startCloudflaredNamedTunnel(
              {
                localUrl: server.localUrl,
                publicUrl: cfg.namedTunnel.publicUrl,
                tunnelToken: namedTunnelToken
              },
              hooks
            )
          : await startCloudflaredQuickTunnel(server.localUrl, hooks)
      tunnel = handle.proc
      pending.tunnel = tunnel
      mcpUrl = `${handle.publicUrl}/mcp`
    } catch (error) {
      namedTunnelToken = undefined
      await server.close()
      if (!isCurrent()) return stateView()
      return failStart(error instanceof Error ? error.message : String(error))
    }
  }
  namedTunnelToken = undefined
  if (!isCurrent()) {
    stopCloudflaredTunnel(tunnel)
    await server.close()
    return stateView()
  }

  lastRuntimeError = undefined
  connector = {
    server,
    tunnel,
    tunnelMode,
    mcpUrl,
    persistent,
    idleTimeoutMs: effectiveIdleTimeoutMs,
    ...(persistent ? {} : { expiresAt: Date.now() + effectiveIdleTimeoutMs }),
    idleTimer: null,
    ...(candidateEnvTokenHash ? { envTokenHash: candidateEnvTokenHash, envTokenCreatedAtMs: Date.now() } : {})
  }
  active = connector
  tunnel?.once('exit', () => {
    if (active === connector) void stopDispatchConnector()
  })
  touchConnector()
  return stateView({ includeToken: !connector.envTokenHash })
}

function launchConnectorStart(
  owner: BrowserWindow | null,
  options: {
    envConfig?: DispatchServerEnvConfig
    headless?: boolean
    onSettled?: (view: DispatchMcpStateView) => DispatchMcpStateView
    onError?: (message: string) => void
  } = {}
): Promise<DispatchMcpStateView> {
  const pending: PendingStart = {
    generation: stopGeneration,
    abortController: new AbortController()
  }
  const run = startConnectorInternal(owner, pending, options)
    .then((view) => (options.onSettled ? options.onSettled(view) : view))
    .catch((error: unknown) => {
      if (pending.generation !== stopGeneration || pending.abortController.signal.aborted) return stateView()
      const msg = error instanceof Error ? error.message : String(error)
      options.onError?.(msg)
      lastRuntimeError = msg
      return stateView({ error: msg })
    })
    .finally(() => {
      if (pendingStart === pending) pendingStart = undefined
    })
  pending.promise = run
  pendingStart = pending
  return run
}

/**
 * Start the dispatch MCP server automatically in Linux server / headless deployments
 * when `BOTARK_DISPATCH_AUTOSTART=1` is set. Defaults to loopback-only with no tunnel.
 */
export async function maybeStartDispatchConnectorFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<DispatchMcpStateView | null> {
  const envCfg = readDispatchServerEnvConfig(env)
  for (const warning of envCfg.warnings) {
    console.warn(`[dispatch] ${warning}`)
  }
  if (!envCfg.autostart) return null
  if (pendingStart && pendingStart.generation === stopGeneration && pendingStart.promise) return pendingStart.promise

  return launchConnectorStart(currentOwner?.() ?? null, {
    envConfig: envCfg,
    headless: true,
    onSettled: (view) => {
      if (view.runtime.running && active) {
        console.info(
          `[dispatch] listening on ${active.mcpUrl} (health: ${active.server.healthUrl}, persistent=${active.persistent})`
        )
      } else if (view.runtime.error) {
        lastRuntimeError = view.runtime.error
        console.warn(`[dispatch] autostart skipped: ${view.runtime.error}`)
      }
      return view
    },
    onError: (msg) => console.error(`[dispatch] autostart failed: ${msg}`)
  })
}

export async function stopDispatchConnector(opts: { awaitPending?: boolean } = {}): Promise<void> {
  stopGeneration += 1
  lastRuntimeError = undefined
  const inflight = pendingStart
  const connector = active
  active = undefined
  approvals?.cancelAll()
  if (inflight) {
    inflight.abortController.abort()
    stopCloudflaredTunnel(inflight.tunnel)
  }
  const closes: Promise<void>[] = []
  if (inflight?.server) closes.push(inflight.server.close())
  if (connector) {
    if (connector.idleTimer) clearTimeout(connector.idleTimer)
    stopCloudflaredTunnel(connector.tunnel)
    if (connector.server !== inflight?.server) closes.push(connector.server.close())
  }
  await Promise.allSettled(closes)
  if (opts.awaitPending && inflight?.promise) {
    await inflight.promise.catch(() => undefined)
  }
}

/**
 * Immediately tears down any running public tunnel / connector when a Grok account
 * backing the allowlist is signed out or purged (`'*'` clears all targets).
 */
export async function handleDispatchAccountPurged(accountId: string): Promise<void> {
  const id = typeof accountId === 'string' ? accountId.trim() : ''
  if (!id) return
  const cfg = config()
  const affectsAllowlist = id === '*' || cfg.allowedTargets.some((t) => t.accountId === id)
  const noGrokAccountsLeft = id !== '*' && listGrokAccountIds().length === 0
  if (!affectsAllowlist && !noGrokAccountsLeft) return
  await stopDispatchConnector({ awaitPending: true })
  const matches = (target: DispatchAgentTarget): boolean => id !== '*' && target.accountId !== id
  persist({
    ...cfg,
    allowedTargets: cfg.allowedTargets.filter(matches),
    tokens: cfg.tokens.map((t) => ({
      ...t,
      allowedTargets: t.allowedTargets.filter(matches)
    }))
  })
}

function sanitizeNewTokenLabel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80)
}

export function registerDispatchMcpIpc(owner: () => BrowserWindow | null): void {
  currentOwner = owner
  if (registered) return
  registered = true

  ipcMain.handle(DISPATCH_MCP_CHANNEL, async (event, request: DispatchMcpRequest): Promise<DispatchMcpStateView> => {
    const win = owner()
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
    switch (request.op) {
      case 'getState':
        await ensureVaultTunnelTokenLoaded()
        return stateView()
      case 'listAgents': {
        const [agents] = await Promise.all([listGrokAgentsForAccounts(), ensureVaultTunnelTokenLoaded()])
        return { ...stateView(), agents }
      }
      case 'setAllowlist': {
        const cfg = config()
        const targets = sanitizeDispatchTargets(request.targets)
        persist({
          ...cfg,
          allowedTargets: targets,
          tokens: cfg.tokens.map((t) => (t.kind === 'default' && t.revokedAtMs === undefined ? { ...t, allowedTargets: targets } : t))
        })
        return stateView()
      }
      case 'setConfirmEachTask': {
        const cfg = config()
        persist({
          ...cfg,
          categoryPolicies: sanitizeDispatchCategoryPolicies({
            ...cfg.categoryPolicies,
            send: request.enabled ? 'ask' : 'allow'
          })
        })
        return stateView()
      }
      case 'setCategoryPolicy': {
        const cfg = config()
        const category = request.category
        const policy = isHardDeniedDispatchCategory(category) ? 'deny' : request.policy
        persist({
          ...cfg,
          categoryPolicies: sanitizeDispatchCategoryPolicies({
            ...cfg.categoryPolicies,
            [category]: policy
          })
        })
        return stateView()
      }
      case 'issueToken': {
        const label = sanitizeNewTokenLabel(request.label)
        if (!label) throw new Error('Token label is required')
        const cfg = config()
        // Store only targets already in the global allowlist so widening it later never widens existing tokens.
        const targets = effectiveDispatchTargets(cfg.allowedTargets, sanitizeDispatchTargets(request.targets))
        const token = generateDispatchToken()
        const id = `tok_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        const entry: StoredDispatchToken = {
          id,
          label,
          kind: 'named',
          tokenSha256: hashDispatchToken(token),
          createdAtMs: Date.now(),
          allowedTargets: targets
        }
        persist({ ...cfg, tokens: [...cfg.tokens, entry] })
        return {
          ...stateView(),
          issuedToken: { id, label, token }
        }
      }
      case 'revokeToken': {
        const tokenId = typeof request.tokenId === 'string' ? request.tokenId.trim() : ''
        const cfg = config()
        if (tokenId === 'env') {
          if (active?.envTokenHash) {
            const revokedEnvHash = active.envTokenHash
            active.envTokenHash = undefined
            active.server.abortToken(revokedEnvHash)
            approvals?.cancelForToken('env')
          }
          return stateView()
        }
        const index = cfg.tokens.findIndex((t) => t.id === tokenId)
        if (index >= 0 && cfg.tokens[index]!.revokedAtMs === undefined) {
          const revokedHash = cfg.tokens[index]!.tokenSha256
          cfg.tokens[index] = { ...cfg.tokens[index]!, revokedAtMs: Date.now() }
          persist({ ...cfg, tokens: [...cfg.tokens] })
          active?.server.abortToken(revokedHash)
          approvals?.cancelForToken(tokenId)
          if (cfg.tokens[index]!.kind === 'default') sessionToken = undefined
        }
        return stateView()
      }
      case 'listAuditLog':
        return { ...stateView(), auditLog: getAuditLog().list(50) }
      case 'clearAuditLog':
        getAuditLog().clear()
        return { ...stateView(), auditLog: [] }
      case 'listPendingDecisions':
        return { ...stateView(), decisions: getApprovals().list() }
      case 'decideApproval': {
        const decisionId = typeof request.decisionId === 'string' ? request.decisionId : ''
        const optionId = typeof request.optionId === 'string' ? request.optionId : ''
        const decisionResult = await getApprovals().decide(decisionId, optionId)
        return { ...stateView(), decisionResult }
      }
      case 'revealToken': {
        if (active?.envTokenHash) return stateView({ includeToken: false })
        return stateView({ includeToken: isDefaultTokenRevealable(config()) })
      }
      case 'rotateToken': {
        const cfg = config()
        const now = Date.now()
        // Retire the outgoing default credential under a unique historical id so callers get 401 token_revoked
        // while the replacement 'default' slot stays unpoisoned on the running server.
        const retained = cfg.tokens
          .filter((t) => !(t.id === 'default' && t.revokedAtMs === undefined))
          .map((t) =>
            t.kind === 'default' && t.revokedAtMs === undefined
              ? { ...t, id: `default_${randomUUID().replace(/-/g, '').slice(0, 12)}`, revokedAtMs: now }
              : t
          )
        const outgoingDefault = cfg.tokens.find((t) => t.id === 'default' && t.revokedAtMs === undefined)
        // Explicit UI token rotation supersedes a running headless connector's env token in place.
        if (active?.envTokenHash) {
          const previousEnvHash = active.envTokenHash
          active.envTokenHash = undefined
          active.server.abortToken(previousEnvHash)
          approvals?.cancelForToken('env')
        }
        // Abort only the outgoing credential hash, never the recycled 'default' slot id.
        if (outgoingDefault) active?.server.abortToken(outgoingDefault.tokenSha256)
        approvals?.cancelForToken('default')
        const token = generateDispatchToken()
        const entry: StoredDispatchToken = {
          id: 'default',
          label: 'Default',
          kind: 'default',
          tokenSha256: hashDispatchToken(token),
          createdAtMs: now,
          allowedTargets: [...cfg.allowedTargets]
        }
        persist({
          ...cfg,
          tokens: [entry, ...retained]
        })
        sessionToken = token
        return stateView({ includeToken: true })
      }
      case 'setTunnelMode': {
        const mode = request.mode
        if (mode !== 'off' && mode !== 'quick' && mode !== 'named') {
          return stateView({ error: 'Invalid tunnel mode.' })
        }
        if (pendingStart || (active && active.tunnelMode !== mode)) {
          await stopDispatchConnector()
        }
        persist({ ...config(), tunnelMode: mode })
        return stateView()
      }
      case 'setNamedTunnelConfig': {
        let publicUrl: string
        try {
          publicUrl = normalizeNamedTunnelPublicUrl(request.publicUrl)
        } catch (err) {
          return stateView({ error: err instanceof Error ? err.message : String(err) })
        }
        const prev = config()
        let tokenChanged = false
        if (typeof request.tunnelToken === 'string' && request.tunnelToken.trim()) {
          let cleanToken: string
          try {
            cleanToken = normalizeCloudflaredTunnelToken(request.tunnelToken)
          } catch (err) {
            return stateView({ error: err instanceof Error ? err.message : String(err) })
          }
          try {
            await setVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY, cleanToken)
          } catch (err) {
            return stateView({ error: err instanceof Error ? err.message : String(err) })
          }
          hasVaultTunnelToken = true
          vaultTunnelTokenLoaded = true
          tokenChanged = true
        } else if (request.clearToken) {
          await deleteVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY)
          hasVaultTunnelToken = false
          vaultTunnelTokenLoaded = true
          tokenChanged = true
        }
        const persistent = typeof request.persistent === 'boolean' ? request.persistent : prev.namedTunnel.persistent
        const namedConfigChanged =
          tokenChanged || publicUrl !== prev.namedTunnel.publicUrl || persistent !== prev.namedTunnel.persistent
        if (
          namedConfigChanged &&
          ((active && active.tunnelMode === 'named') || (pendingStart && prev.tunnelMode === 'named'))
        ) {
          await stopDispatchConnector()
        }
        persist({
          ...config(),
          namedTunnel: { publicUrl, persistent }
        })
        return stateView()
      }
      case 'setCloudflareAccess': {
        let nextAccess: StoredDispatchMcpConfig['cloudflareAccess']
        try {
          nextAccess = request.enabled
            ? normalizeCloudflareAccessConfig({
                enabled: true,
                teamDomain: request.teamDomain,
                audience: request.audience
              })
            : { ...config().cloudflareAccess, enabled: false }
        } catch (err) {
          return stateView({ error: err instanceof Error ? err.message : String(err) })
        }
        persist({
          ...config(),
          cloudflareAccess: nextAccess
        })
        return stateView()
      }
      case 'start': {
        if (pendingStart && pendingStart.generation === stopGeneration && pendingStart.promise) return pendingStart.promise
        return launchConnectorStart(win)
      }
      case 'stop': {
        await stopDispatchConnector()
        return stateView()
      }
      default:
        throw new Error('Unknown dispatch connector operation')
    }
  })
}

/** Test hooks */
export function setDispatchTunnelEnabled(enabled: boolean): void {
  tunnelEnabled = enabled
}

export function setDispatchIdleTimeoutMs(ms: number): void {
  idleTimeoutMs = ms
}

export function setDispatchApprovalTimeoutMs(ms: number): void {
  approvalTimeoutMs = Math.max(1, ms)
  if (approvals) {
    approvals.cancelAll()
    approvals = undefined
  }
}

export function resetDispatchMcpForTests(): void {
  stopGeneration += 1
  pendingStart?.abortController.abort()
  stopCloudflaredTunnel(pendingStart?.tunnel)
  void pendingStart?.server?.close().catch(() => undefined)
  pendingStart = undefined
  cachedConfig = undefined
  sessionToken = undefined
  lastRuntimeError = undefined
  approvals?.cancelAll()
  approvals = undefined
  auditLog = undefined
  hasVaultTunnelToken = false
  vaultTunnelTokenLoaded = false
  accessVerifier = undefined
  accessVerifierKey = ''
  lastUsedPersistedAt.clear()
}
