export const DISPATCH_MCP_CHANNEL = 'botark:dispatch-mcp'
export const DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL = 'botark:dispatch-mcp:decisions-changed'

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

export type DispatchOperationCategory = 'read' | 'send' | 'manage' | 'file' | 'credentials' | 'payment'

export const DISPATCH_OPERATION_CATEGORIES: readonly DispatchOperationCategory[] = [
  'read',
  'send',
  'manage',
  'file',
  'credentials',
  'payment'
] as const

export type DispatchPolicyMode = 'allow' | 'ask' | 'deny'

export type DispatchCategoryPolicies = Record<DispatchOperationCategory, DispatchPolicyMode>

/**
 * Safe defaults for external AI callers (#219):
 * - `read`: allow (still strictly scoped to each token's allowlist)
 * - `send`: ask (human confirmation via Decision Inbox before delegating)
 * - `manage`: deny (Step 3 management APIs stay off until explicitly enabled)
 * - `file`: deny
 * - `credentials` / `payment`: hard-denied, never exposed to external AI callers
 */
export const DEFAULT_DISPATCH_CATEGORY_POLICIES: DispatchCategoryPolicies = {
  read: 'allow',
  send: 'ask',
  manage: 'deny',
  file: 'deny',
  credentials: 'deny',
  payment: 'deny'
}

export type DispatchTokenKind = 'default' | 'named' | 'env'

export type DispatchTunnelMode = 'off' | 'quick' | 'named'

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

export interface DispatchTokenView {
  id: string
  label: string
  kind: DispatchTokenKind
  createdAtMs: number
  allowedTargets: DispatchAgentTarget[]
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
}

export interface DispatchMcpRuntimeView {
  running: boolean
  /** Public HTTPS MCP endpoint (https://….trycloudflare.com/mcp or https://mcp.example.com/mcp) when published. */
  mcpUrl?: string
  /** Configured named-tunnel MCP URL shown for copying before the connector is started. */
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
}

export type DispatchMcpRequest =
  | { op: 'getState' }
  | { op: 'listAgents' }
  | { op: 'setAllowlist'; targets: DispatchAgentTarget[] }
  | { op: 'setConfirmEachTask'; enabled: boolean }
  | { op: 'setCategoryPolicy'; category: DispatchOperationCategory; policy: DispatchPolicyMode }
  | { op: 'issueToken'; label: string; targets: DispatchAgentTarget[] }
  | { op: 'revokeToken'; tokenId: string }
  | { op: 'revealToken' }
  | { op: 'rotateToken' }
  | { op: 'listAuditLog' }
  | { op: 'clearAuditLog' }
  | { op: 'listPendingDecisions' }
  | { op: 'decideApproval'; decisionId: string; optionId: string }
  | { op: 'setTunnelMode'; mode: DispatchTunnelMode }
  | { op: 'setNamedTunnelConfig'; publicUrl: string; tunnelToken?: string; clearToken?: boolean; persistent?: boolean }
  | { op: 'setCloudflareAccess'; enabled: boolean; teamDomain: string; audience: string }
  | { op: 'start' }
  | { op: 'stop' }

export interface DispatchMcpBridge {
  request(request: DispatchMcpRequest): Promise<DispatchMcpStateView>
  onDecisionsChanged?(listener: () => void): () => void
}
