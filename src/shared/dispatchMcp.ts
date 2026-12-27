import type { MiniAppApprovalDecisionView, MiniAppDecideResult, MiniAppView } from './miniApps'

export const DISPATCH_MCP_CHANNEL = 'botark:dispatch-mcp'
export const DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL = 'botark:dispatch-mcp:decisions-changed'
/** Renderer -> main: live bot-request / room-turn lifecycle events for the Active Runs Registry (#219 Phase 3). */
export const DISPATCH_MCP_RUN_EVENT_CHANNEL = 'botark:dispatch-mcp:run-event'
/** Main -> renderer: request/response bridge for room listings, room messages, and stop_run. */
export const DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL = 'botark:dispatch-mcp:runtime-request'
export const DISPATCH_MCP_RUNTIME_RESULT_CHANNEL = 'botark:dispatch-mcp:runtime-result'
/** Local desktop Live Runs panel (primary window main frame only; not gated by external Dispatch tokens). */
export const DISPATCH_RUNS_LIST_CHANNEL = 'dispatch:runs:list'
export const DISPATCH_RUNS_STOP_CHANNEL = 'dispatch:runs:stop'
/** Main -> renderer push carrying a fresh `DesktopLiveRunsSnapshot` whenever the Active Runs Registry changes. */
export const DISPATCH_RUNS_CHANGED_CHANNEL = 'dispatch:runs:changed'

export const DISPATCH_DOT_INSTRUCTION =
  'When I ask you to delegate to a BotArk/Grok agent, call delegate_task with only the current task content.'

export interface DispatchAgentTarget {
  accountId: string
  agentId: string
}

export interface DispatchGrokAgentOption {
  accountId: string
  agentId: string
  /** Canonical MCP `agent_id` exposed by `list_agents`. */
  id: string
  name: string
  description: string
  accountLabel: string
}

export type DispatchOperationCategory = 'read' | 'send' | 'manage' | 'tools' | 'file' | 'credentials' | 'payment'

export const DISPATCH_OPERATION_CATEGORIES: readonly DispatchOperationCategory[] = [
  'read',
  'send',
  'manage',
  'tools',
  'file',
  'credentials',
  'payment'
] as const

export type DispatchPolicyMode = 'allow' | 'ask' | 'deny'

export type DispatchCategoryPolicies = Record<DispatchOperationCategory, DispatchPolicyMode>

/**
 * Safe defaults for external AI callers (#219, #298):
 * - `read`: allow (still strictly scoped to each token's allowlist)
 * - `send`: ask (human confirmation via Decision Inbox before delegating)
 * - `manage`: deny (Step 3 management APIs stay off until explicitly enabled)
 * - `tools`: ask (mini app submissions & calls require user approval unless explicitly allowed)
 * - `file`: deny
 * - `credentials` / `payment`: hard-denied, never exposed to external AI callers
 */
export const DEFAULT_DISPATCH_CATEGORY_POLICIES: DispatchCategoryPolicies = {
  read: 'allow',
  send: 'ask',
  manage: 'deny',
  tools: 'ask',
  file: 'deny',
  credentials: 'deny',
  payment: 'deny'
}

export type DispatchTokenKind = 'default' | 'named' | 'env'

export type DispatchTunnelMode = 'off' | 'quick' | 'named' | 'tailscale'

export interface DispatchNamedTunnelConfigView {
  /** Configured HTTPS origin (e.g. `https://mcp.example.com`); never contains credentials. */
  publicUrl: string
  hasToken: boolean
  persistent: boolean
}

export interface DispatchCloudflareAccessView {
  enabled: boolean
  teamDomain: string
  audience: string
}

export type DispatchTailscaleBackendState =
  | 'running'
  | 'needs_login'
  | 'stopped'
  | 'not_installed'
  | 'unavailable'

export interface DispatchTailscaleConfigView {
  /** Explicit opt-in to `tailscale serve` HTTPS on the tailnet (requires the Tailscale CLI). */
  serveHttps: boolean
  /** Tailnet HTTPS port for `tailscale serve` (default 443). */
  httpsPort: number
}

export interface DispatchTailscaleStatusView {
  /** True when a local `tailscale` CLI binary was found. */
  cliInstalled: boolean
  /** Normalized Tailscale daemon / interface state. */
  backendState: DispatchTailscaleBackendState
  /** Sanitized raw `BackendState` string from `tailscale status --json` (diagnostics only). */
  rawBackendState?: string
  /** Local Tailscale IPv4 in `100.64.0.0/10` discovered via `os.networkInterfaces()`. */
  tailscaleIpv4?: string
  /** MagicDNS hostname (`*.ts.net`) reported by the Tailscale CLI, trailing dot stripped. */
  dnsName?: string
  /** True when a `100.64.0.0/10` interface exists and Tailscale is not logged out or stopped. */
  canBind: boolean
  /** True when `tailscale serve` HTTPS can be configured (CLI installed, Running, MagicDNS name, IPv4 present). */
  serveAvailable: boolean
}

export interface DispatchTokenView {
  id: string
  label: string
  kind: DispatchTokenKind
  createdAtMs: number
  allowedTargets: DispatchAgentTarget[]
  /** Optional per-token mini-app allowlist. Omitted = inherit all approved mini apps; `[]` = none. */
  allowedMiniApps?: string[]
  revokedAtMs?: number
  lastUsedAtMs?: number
  /** True only when the legacy default token is still held in this process's memory. */
  sessionRevealable?: boolean
}

export type DispatchAuditDecision = 'allow' | 'approved' | 'denied' | 'timeout' | 'revoked' | 'out_of_scope'
export type DispatchAuditOutcome = 'ok' | 'error' | 'pending'

export interface DispatchAuditEntry {
  id: string
  timestampMs: number
  tokenId: string
  tokenLabel: string
  /** Verified Cloudflare Access email/sub when Access is enabled; raw JWTs are never stored. */
  accessIdentity?: string
  clientAddress: string
  tool: string
  category: DispatchOperationCategory
  target?: string
  /** Truncated and secret-redacted summary; raw tokens and full message bodies are never stored. */
  summary?: string
  decision: DispatchAuditDecision
  outcome: DispatchAuditOutcome
  errorCategory?: string
}

export interface DispatchApprovalDecisionView {
  id: string
  tokenId: string
  tokenLabel: string
  clientAddress: string
  tool: string
  category: DispatchOperationCategory
  target?: string
  agentName?: string
  accountLabel?: string
  summary: string
  createdAtMs: number
  expiresAtMs: number
  status: 'pending'
}

export interface DispatchDecideResult {
  ok: boolean
  optionId?: string
  alreadyResolved?: boolean
  code?: 'invalid_option' | 'unknown_decision' | 'already_resolved' | 'decision_expired'
  message?: string
}

export interface DispatchMcpConfigView {
  allowedTargets: DispatchAgentTarget[]
  /** Backward-compatible mirror of `categoryPolicies.send === 'ask'`. */
  confirmEachTask: boolean
  categoryPolicies: DispatchCategoryPolicies
  hasToken: boolean
  tokenCreatedAtMs?: number
  tokens: DispatchTokenView[]
  tunnelMode?: DispatchTunnelMode
  namedTunnel?: DispatchNamedTunnelConfigView
  cloudflareAccess?: DispatchCloudflareAccessView
  tailscale?: DispatchTailscaleConfigView
}

export interface DispatchMcpRuntimeView {
  running: boolean
  /** Active MCP endpoint (Cloudflare HTTPS URL, tailnet URL, or loopback URL) when running. */
  mcpUrl?: string
  /** Configured named-tunnel or Tailscale HTTPS MCP URL shown for copying before the connector is started. */
  configuredMcpUrl?: string
  tunnelMode?: DispatchTunnelMode
  /** Loopback URL, kept in main-process diagnostics only when needed. */
  expiresAt?: number
  error?: string
}

export interface DispatchMcpStateView {
  config: DispatchMcpConfigView
  runtime: DispatchMcpRuntimeView
  /** Populated on `listAgents` for the allowlist picker in Settings. */
  agents?: DispatchGrokAgentOption[]
  /** Present only when the current process generated or revealed the default session token. */
  token?: string
  /** Identifies which token entry `token` belongs to (currently `default`). */
  tokenId?: string
  /** Copy-once plaintext for a newly issued named token; never persisted or returned again. */
  issuedToken?: { id: string; label: string; token: string }
  auditLog?: DispatchAuditEntry[]
  decisions?: DispatchApprovalDecisionView[]
  decisionResult?: DispatchDecideResult
  miniApps?: MiniAppView[]
  miniAppDecisions?: MiniAppApprovalDecisionView[]
  miniAppDecisionResult?: MiniAppDecideResult
  /** Local Tailscale detection snapshot for Settings → Cross-platform dispatch. */
  tailscaleStatus?: DispatchTailscaleStatusView
}

export type DispatchMcpRequest =
  | { op: 'getState' }
  | { op: 'listAgents' }
  | { op: 'setAllowlist'; targets: DispatchAgentTarget[] }
  | { op: 'setConfirmEachTask'; enabled: boolean }
  | { op: 'setCategoryPolicy'; category: DispatchOperationCategory; policy: DispatchPolicyMode }
  | { op: 'issueToken'; label: string; targets: DispatchAgentTarget[]; miniApps?: string[] }
  | { op: 'setTokenMiniAppScope'; tokenId: string; miniApps?: string[] }
  | { op: 'revokeToken'; tokenId: string }
  | { op: 'revealToken' }
  | { op: 'rotateToken' }
  | { op: 'listAuditLog' }
  | { op: 'clearAuditLog' }
  | { op: 'listPendingDecisions' }
  | { op: 'decideApproval'; decisionId: string; optionId: string }
  | { op: 'listMiniApps' }
  | { op: 'approveMiniApp'; appId: string; digest?: string }
  | { op: 'rejectMiniApp'; appId: string }
  | { op: 'revokeMiniApp'; appId: string }
  | { op: 'deleteMiniApp'; appId: string }
  | { op: 'listPendingMiniAppDecisions' }
  | { op: 'decideMiniAppApproval'; decisionId: string; optionId: string }
  | { op: 'purgeMiniApps' }
  | { op: 'setTunnelMode'; mode: DispatchTunnelMode }
  | { op: 'setNamedTunnelConfig'; publicUrl: string; tunnelToken?: string; clearToken?: boolean; persistent?: boolean }
  | { op: 'setCloudflareAccess'; enabled: boolean; teamDomain: string; audience: string }
  | { op: 'setTailscaleConfig'; serveHttps?: boolean; httpsPort?: number }
  | { op: 'refreshTailscaleStatus' }
  | { op: 'start' }
  | { op: 'stop' }

export interface DispatchMcpBridge {
  request(request: DispatchMcpRequest): Promise<DispatchMcpStateView>
  onDecisionsChanged?(listener: () => void): () => void
}

/* -------------------------------------------------------------------------- */
/* Phase 3 (#219): live runs registry, room inspection & stop_run             */
/* -------------------------------------------------------------------------- */

/** Upper bound on rooms returned by `list_rooms`. */
export const DISPATCH_ROOMS_MAX_LIST = 200
/** Raw room-message window the renderer sends so main can filter excluded rows and still fill a page. */
export const DISPATCH_ROOM_SCAN_LIMIT = 400

export type DispatchActiveRunKind = 'bot' | 'room'

export type DispatchActiveRunPhase =
  | 'queued'
  | 'connecting'
  | 'streaming'
  | 'waiting_tool'
  | 'waiting_approval'
  | 'retrying'

export const DISPATCH_ACTIVE_RUN_PHASES: readonly DispatchActiveRunPhase[] = [
  'queued',
  'connecting',
  'streaming',
  'waiting_tool',
  'waiting_approval',
  'retrying'
] as const

/**
 * Renderer -> main lifecycle payload for an in-flight bot request or room turn.
 * `accountId`, `agentId`, and `sessionId` are main-process-only correlation fields
 * used for scope evaluation and are never returned by any Dispatch MCP tool.
 */
export interface DispatchActiveRunEventInput {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  accountId?: string
  agentId?: string
  roomId?: string
  sessionId?: string
  phase: DispatchActiveRunPhase
  startedAt?: number
  /** Short non-sensitive status label (phase or tool name) — never prompt text or message content. */
  lastSummary?: string
}

export type DispatchRunLifecycleEvent =
  | { op: 'upsert'; run: DispatchActiveRunEventInput }
  | { op: 'end'; runId: string }

/** Public, whitelisted room member projection returned by `list_rooms`. */
export interface DispatchRoomMemberView {
  botId: string
  name: string
  platformId: string
  online: boolean
}

/** Public, whitelisted room projection returned by `list_rooms`. */
export interface DispatchRoomView {
  roomId: string
  name: string
  mode: 'manual' | 'auto'
  memberCount: number
  members: DispatchRoomMemberView[]
  messageCount: number
  lastActivityAt?: number
  activeRunId?: string
}

export type DispatchRoomMessageRole = 'user' | 'assistant' | 'member'

/** Public, whitelisted room message projection returned by `get_room_messages`. */
export interface DispatchRoomMessageView {
  id: string
  author: string
  role: DispatchRoomMessageRole
  createdAt?: number
  text: string
}

/**
 * Internal renderer -> main room snapshot. `members[].accountId` / `agentId` exist solely so the
 * main process can evaluate token scope and are stripped before any MCP response is built.
 */
export interface DispatchRoomSnapshotMember extends DispatchRoomMemberView {
  accountId: string
  agentId?: string
}

export interface DispatchRoomSnapshot {
  roomId: string
  name: string
  mode: 'manual' | 'auto'
  members: DispatchRoomSnapshotMember[]
  messageCount: number
  lastActivityAt?: number
}

/** Internal renderer -> main message snapshot; main re-applies every exclusion and redaction rule. */
export interface DispatchRoomMessageSnapshot {
  id: string
  author: string
  authorBotId?: string
  role: DispatchRoomMessageRole
  createdAt?: number
  text: string
  notice?: boolean
  localOnly?: boolean
  hasMedia?: boolean
}

export interface DispatchRoomMessagesSnapshot {
  roomId: string
  messages: DispatchRoomMessageSnapshot[]
  hasMore: boolean
}

export type DispatchRendererRuntimeRequest =
  | { op: 'list_rooms' }
  | { op: 'get_room_messages'; roomId: string; limit: number; before?: string }
  | { op: 'stop_run'; runId: string; kind: DispatchActiveRunKind; roomId?: string; botId?: string }

export type DispatchRendererRuntimeResponse =
  | { op: 'list_rooms'; ok: true; rooms: DispatchRoomSnapshot[] }
  | { op: 'get_room_messages'; ok: true; page: DispatchRoomMessagesSnapshot | null }
  | { op: 'stop_run'; ok: true; stopped: boolean }
  | { op: DispatchRendererRuntimeRequest['op']; ok: false; error: string; message: string }

export interface DispatchRuntimeBridge {
  pushRunEvent(event: DispatchRunLifecycleEvent): void
  onRequest(
    listener: (
      request: DispatchRendererRuntimeRequest
    ) => Promise<DispatchRendererRuntimeResponse> | DispatchRendererRuntimeResponse
  ): () => void
}

/* -------------------------------------------------------------------------- */
/* Desktop Live Runs overview panel (local IPC over the Active Runs Registry) */
/* -------------------------------------------------------------------------- */

/**
 * Whitelisted live-run row for the local desktop Live Runs panel. Mirrors `ActiveRunView`
 * minus internal correlation fields (`accountId`, `agentId`, `sessionId`, owner ids); the
 * renderer computes ticking `elapsedMs` / `stuck` from `startedAt` / `lastActivityAt`.
 */
export interface DesktopLiveRunView {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  roomId?: string
  phase: DispatchActiveRunPhase
  startedAt: number
  lastActivityAt: number
  stuck: boolean
  lastSummary: string
}

export interface DesktopLiveRunsSnapshot {
  runs: DesktopLiveRunView[]
  stuckThresholdMs: number
  /** Main-process clock reading when the snapshot was produced. */
  now: number
}

export type DesktopLiveRunStopCode = 'invalid_run_id' | 'not_found' | 'unavailable'

export interface DesktopLiveRunStopResult {
  ok: boolean
  stopped: boolean
  code?: DesktopLiveRunStopCode
  message?: string
}

export interface DispatchRunsBridge {
  list(): Promise<DesktopLiveRunsSnapshot>
  stop(runId: string): Promise<DesktopLiveRunStopResult>
  onChanged(listener: (snapshot: DesktopLiveRunsSnapshot) => void): () => void
}
