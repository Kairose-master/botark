import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type {
  DispatchAgentTarget,
  DispatchGrokAgentOption,
  DispatchOperationCategory,
  DispatchPolicyMode,
  DispatchTokenKind
} from '@shared/dispatchMcp'
import type { DispatchApprovalRequest, DispatchApprovalResolution } from './dispatchApprovals'
import type { DispatchAuditInput } from './dispatchAuditLog'
import {
  classifyDispatchToolCategory,
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  isHardDeniedDispatchCategory
} from './dispatchPolicy'
import { DispatchTaskRegistry } from './dispatchRegistry'
import { sharedMcpJsonSchemaValidator } from './mcpValidator'

const LOOPBACK_HOST = '127.0.0.1'
const MAX_REQUEST_BODY_BYTES = 256 * 1024
export const DISPATCH_MAX_TASK_CHARS = 32_000
export const DISPATCH_DEFAULT_WAIT_MS = 90_000
export const DISPATCH_MAX_WAIT_MS = 120_000
export const DISPATCH_CONFIRM_TIMEOUT_MS = 60_000

const DISPATCH_SERVER_INFO = { name: 'botark-dispatch', version: '1.1.0' } as const
const DISPATCH_TOOLS: Tool[] = [
  {
    name: 'list_agents',
    description:
      'List the BotArk / Grok Bot agents this token is allowed to delegate tasks to. Returns { agents: [{ id, name, description }] }.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'delegate_task',
    description:
      'Delegate one self-contained task to an allowlisted BotArk / Grok Bot agent in a fresh, isolated conversation. ' +
      'Pass only the current task text in `task` (never forward chat history or private transcripts). ' +
      'Returns { task_id, status, result } when finished, or { task_id, status: "running" } if still working—poll get_task_result with that task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'The `id` of an agent returned by list_agents.' },
        task: { type: 'string', description: 'The self-contained task instruction to send to the agent.' }
      },
      required: ['agent_id', 'task'],
      additionalProperties: false
    }
  },
  {
    name: 'get_task_result',
    description:
      'Check the status and result of a task previously started with this token via delegate_task. Returns { task_id, status, result? }.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The task_id returned by delegate_task.' }
      },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'get_status',
    description:
      'Read-only connector status for this token: { ok, service, uptime_ms, in_flight, scope: { agents } }. Contains no credentials or private messages.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
]

export interface DispatchCallerContext {
  tokenId: string
  /** Per-issuance credential key (SHA-256 hash of the bearer token); survives recycled slot ids like `default`. */
  credentialId?: string
  tokenLabel: string
  kind: DispatchTokenKind
  /** Effective scope (already intersected with the connector-wide allowlist). */
  allowedTargets: DispatchAgentTarget[]
}

export type DispatchAuthResult =
  | { status: 'ok'; caller: DispatchCallerContext }
  | { status: 'revoked'; tokenId: string; tokenLabel: string }
  | { status: 'unauthorized' }

export interface DispatchServerDeps {
  /** Legacy single-hash auth adapter (kept for tests and simple embedders). */
  getTokenHash?: () => string | undefined
  /** Multi-token authenticator with revocation state (#219). */
  authenticate?: (header: string | string[] | undefined, clientAddress: string) => DispatchAuthResult
  /** Optional additive Cloudflare Access JWT gate (#245); fails closed with 403 before MCP dispatch. */
  verifyAccess?: (headers: IncomingHttpHeaders) => Promise<{ ok: true; identity?: string } | { ok: false; reason: string }>
  /** Live check used after an async approval resolves so mid-approval revocation takes effect immediately. */
  isCallerActive?: (tokenId: string, credentialId?: string) => boolean
  /** Re-resolves the caller's live effective scope (global allowlist ∩ token scope) at execution time. */
  getCallerScope?: (tokenId: string, credentialId?: string) => DispatchAgentTarget[] | undefined
  getAllowlist?: () => DispatchAgentTarget[]
  getPolicy?: (category: DispatchOperationCategory) => DispatchPolicyMode
  listAgents: (targets: DispatchAgentTarget[]) => Promise<DispatchGrokAgentOption[]>
  runTask: (target: DispatchAgentTarget, task: string, signal: AbortSignal) => Promise<string>
  shouldConfirmTask?: () => boolean
  confirmTask?: (info: { agentName: string; task: string }) => Promise<boolean>
  requestApproval?: (request: DispatchApprovalRequest) => Promise<DispatchApprovalResolution>
  confirmTimeoutMs?: number
  onAudit?: (entry: DispatchAuditInput) => void
  registry?: DispatchTaskRegistry
  defaultWaitMs?: number
  maxWaitMs?: number
  /** Listener host (defaults to loopback `127.0.0.1`). */
  host?: string
  /** Listener port (`0` picks an ephemeral free port). */
  port?: number
  onActivity?: () => void
}

export interface RunningDispatchServer {
  readonly localUrl: string
  readonly mcpUrl: string
  readonly healthUrl: string
  readonly port: number
  /** Immediately aborts all in-flight executions started by `credentialKey` (SHA-256 hash or token id) and marks it revoked for this server lifetime. */
  abortToken(credentialKey: string): void
  isCredentialRevoked(credentialKey: string): boolean
  close(): Promise<void>
}

/** Cryptographically random 256-bit Bearer token (base64url, 43 chars). */
export function generateDispatchToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashDispatchToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function extractDispatchBearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+([A-Za-z0-9_-]+)$/i.exec(header.trim())
  return match?.[1]
}

export function verifyDispatchBearer(header: string | string[] | undefined, expectedHashHex: string | undefined): boolean {
  if (!expectedHashHex || !/^[0-9a-f]{64}$/i.test(expectedHashHex)) return false
  const token = extractDispatchBearerToken(header)
  if (!token) return false
  const suppliedHash = Buffer.from(hashDispatchToken(token), 'hex')
  const expectedHash = Buffer.from(expectedHashHex, 'hex')
  if (suppliedHash.length !== expectedHash.length) return false
  return timingSafeEqual(suppliedHash, expectedHash)
}

export function dispatchTokenHashMatches(suppliedHashHex: string, expectedHashHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(suppliedHashHex) || !/^[0-9a-f]{64}$/i.test(expectedHashHex)) return false
  const a = Buffer.from(suppliedHashHex, 'hex')
  const b = Buffer.from(expectedHashHex, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function canonicalDispatchAgentId(accountId: string, agentId: string): string {
  return `${accountId.trim()}:${agentId.trim()}`
}

/**
 * Resolve a caller-supplied `agent_id` strictly against the allowlist.
 * Canonical `${accountId}:${agentId}` ids always match; a bare `agentId` is
 * accepted only when it uniquely identifies a single allowlisted target.
 */
export function resolveAllowedTarget(
  rawAgentId: unknown,
  allowlist: readonly DispatchAgentTarget[]
): DispatchAgentTarget | undefined {
  if (typeof rawAgentId !== 'string') return undefined
  const input = rawAgentId.trim()
  if (!input || input.length > 512) return undefined
  for (const target of allowlist) {
    if (canonicalDispatchAgentId(target.accountId, target.agentId) === input) {
      return { accountId: target.accountId, agentId: target.agentId }
    }
  }
  const matches = allowlist.filter((target) => target.agentId === input)
  if (matches.length === 1) {
    return { accountId: matches[0]!.accountId, agentId: matches[0]!.agentId }
  }
  return undefined
}

function normalizeClientAddress(raw: string | undefined): string {
  if (!raw) return 'unknown'
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw
}

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }]
  }
}

function writeJson(res: import('node:http').ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store',
    ...headers
  })
  res.end(payload)
}

export async function startDispatchMcpServer(deps: DispatchServerDeps): Promise<RunningDispatchServer> {
  const registry = deps.registry ?? new DispatchTaskRegistry()
  const maxWaitMs = deps.maxWaitMs ?? DISPATCH_MAX_WAIT_MS
  const defaultWaitMs = Math.min(maxWaitMs, deps.defaultWaitMs ?? DISPATCH_DEFAULT_WAIT_MS)
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? DISPATCH_CONFIRM_TIMEOUT_MS
  const host = deps.host?.trim() || LOOPBACK_HOST
  const port = deps.port ?? 0
  const startedAtMs = Date.now()
  const inFlight = new Map<string, AbortController>()
  const inFlightByCredential = new Map<string, Set<AbortController>>()
  const revocationListeners = new Map<string, Set<() => void>>()
  const revokedCredentialIds = new Set<string>()
  let closed = false

  const credentialKey = (caller: DispatchCallerContext): string => caller.credentialId ?? caller.tokenId

  const isCallerRevoked = (caller: DispatchCallerContext): boolean => {
    const key = credentialKey(caller)
    return revokedCredentialIds.has(key) || deps.isCallerActive?.(caller.tokenId, key) === false
  }

  const liveScopeFor = (caller: DispatchCallerContext): DispatchAgentTarget[] => {
    if (deps.getCallerScope) return deps.getCallerScope(caller.tokenId, credentialKey(caller)) ?? []
    if (deps.getAllowlist) return deps.getAllowlist()
    return caller.allowedTargets
  }

  const resolveAuth = (header: string | string[] | undefined, clientAddress: string): DispatchAuthResult => {
    if (deps.authenticate) return deps.authenticate(header, clientAddress)
    const hash = deps.getTokenHash?.()
    if (!verifyDispatchBearer(header, hash)) return { status: 'unauthorized' }
    return {
      status: 'ok',
      caller: {
        tokenId: 'default',
        tokenLabel: 'Default',
        kind: 'default',
        allowedTargets: deps.getAllowlist?.() ?? []
      }
    }
  }

  const policyFor = (category: DispatchOperationCategory): DispatchPolicyMode => {
    if (isHardDeniedDispatchCategory(category)) return 'deny'
    if (deps.getPolicy) return deps.getPolicy(category)
    if (category === 'send') return deps.shouldConfirmTask?.() ? 'ask' : 'allow'
    return DEFAULT_DISPATCH_CATEGORY_POLICIES[category]
  }

  const emitAudit = (entry: DispatchAuditInput): void => {
    try {
      deps.onAudit?.(entry)
    } catch {
      /* auditing must never crash the connector */
    }
  }

  const confirmViaLegacyDialog = async (agentName: string, task: string): Promise<'approved' | 'denied'> => {
    if (!deps.confirmTask) return 'denied'
    let confirmTimer: ReturnType<typeof setTimeout> | undefined
    const approved = await Promise.race([
      deps.confirmTask({ agentName, task }).catch(() => false),
      new Promise<false>((resolve) => {
        confirmTimer = setTimeout(() => resolve(false), confirmTimeoutMs)
        confirmTimer.unref?.()
      })
    ]).finally(() => clearTimeout(confirmTimer))
    return approved ? 'approved' : 'denied'
  }

  type ApprovalGateResult =
    | { ok: true; decision: 'approved'; scope: DispatchAgentTarget[] }
    | { ok: false; response: CallToolResult }

  const handleToolCall = async (
    caller: DispatchCallerContext,
    clientAddress: string,
    name: string,
    args: Record<string, unknown>,
    onRevokedMidFlight: () => void,
    accessIdentity?: string
  ): Promise<CallToolResult> => {
    const category = classifyDispatchToolCategory(name)
    const initialScope = liveScopeFor(caller)
    const rawAgentId = typeof args['agent_id'] === 'string' ? args['agent_id'].trim() : undefined
    const rawTask = typeof args['task'] === 'string' ? args['task'].trim() : undefined
    const auditBase = {
      tokenId: caller.tokenId,
      tokenLabel: caller.tokenLabel,
      ...(accessIdentity ? { accessIdentity } : {}),
      clientAddress,
      tool: name,
      category,
      ...(rawAgentId ? { target: rawAgentId } : {})
    }
    const policy = policyFor(category)
    if (policy === 'deny') {
      const hardDenied = isHardDeniedDispatchCategory(category)
      emitAudit({
        ...auditBase,
        decision: 'denied',
        outcome: 'error',
        errorCategory: hardDenied ? 'hard_denied' : 'policy_denied'
      })
      return jsonResult(
        {
          error: 'policy_denied',
          message: hardDenied
            ? `The "${category}" category is always blocked for external AI callers in BotArk.`
            : `The "${category}" category is currently set to Deny in BotArk dispatch settings.`
        },
        true
      )
    }

    const gateApproval = async (info: {
      summary: string
      target?: string
      agentName?: string
      accountLabel?: string
      legacyConfirm?: () => Promise<'approved' | 'denied'>
    }): Promise<ApprovalGateResult> => {
      const auditTarget = info.target ?? auditBase.target
      const withTarget = {
        ...auditBase,
        ...(auditTarget ? { target: auditTarget } : {}),
        summary: info.summary
      }
      if (closed) {
        return {
          ok: false,
          response: jsonResult(
            { error: 'server_closed', message: 'The BotArk connector was stopped before this request was confirmed.' },
            true
          )
        }
      }
      const resolution: DispatchApprovalResolution = deps.requestApproval
        ? await deps.requestApproval({
            tokenId: caller.tokenId,
            tokenLabel: caller.tokenLabel,
            clientAddress,
            tool: name,
            category,
            ...(info.target ? { target: info.target } : {}),
            ...(info.agentName ? { agentName: info.agentName } : {}),
            ...(info.accountLabel ? { accountLabel: info.accountLabel } : {}),
            summary: info.summary,
            timeoutMs: confirmTimeoutMs
          }).catch((): DispatchApprovalResolution => 'denied')
        : info.legacyConfirm
          ? await info.legacyConfirm()
          : 'denied'

      if (closed) {
        return {
          ok: false,
          response: jsonResult(
            { error: 'server_closed', message: 'The BotArk connector was stopped before this request was confirmed.' },
            true
          )
        }
      }
      if (resolution === 'timeout') {
        emitAudit({ ...withTarget, decision: 'timeout', outcome: 'error', errorCategory: 'timeout' })
        return {
          ok: false,
          response: jsonResult(
            { error: 'approval_timeout', message: 'The approval request timed out and was automatically denied.' },
            true
          )
        }
      }
      if (resolution === 'revoked' || isCallerRevoked(caller)) {
        onRevokedMidFlight()
        emitAudit({ ...withTarget, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
        return {
          ok: false,
          response: jsonResult(
            { error: 'token_revoked', message: 'This access token was revoked before the request could run.' },
            true
          )
        }
      }
      if (resolution !== 'approved') {
        emitAudit({ ...withTarget, decision: 'denied', outcome: 'error', errorCategory: 'declined' })
        return {
          ok: false,
          response: jsonResult({ error: 'declined', message: 'The user declined this request in BotArk.' }, true)
        }
      }
      if (policyFor(category) === 'deny') {
        emitAudit({ ...withTarget, decision: 'denied', outcome: 'error', errorCategory: 'policy_denied' })
        return {
          ok: false,
          response: jsonResult(
            { error: 'policy_denied', message: `The "${category}" category was set to Deny while awaiting approval.` },
            true
          )
        }
      }
      return { ok: true, decision: 'approved', scope: liveScopeFor(caller) }
    }

    if (name === 'list_agents') {
      let decision: 'allow' | 'approved' = 'allow'
      let scopeTargets = initialScope
      if (policy === 'ask') {
        const gate = await gateApproval({
          agentName: 'Allowed agents',
          summary: 'List the Grok Bot agents within this token\'s scope.'
        })
        if (!gate.ok) return gate.response
        decision = gate.decision
        scopeTargets = gate.scope
      }
      if (scopeTargets.length === 0) {
        emitAudit({ ...auditBase, decision, outcome: 'ok' })
        return jsonResult({ agents: [] })
      }
      const agents = await deps.listAgents(scopeTargets)
      if (isCallerRevoked(caller)) {
        onRevokedMidFlight()
        emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
        return jsonResult({ error: 'token_revoked', message: 'This access token was revoked.' }, true)
      }
      emitAudit({ ...auditBase, decision, outcome: 'ok' })
      return jsonResult({
        agents: agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          description: agent.description
        }))
      })
    }

    if (name === 'get_status') {
      let decision: 'allow' | 'approved' = 'allow'
      let scopeTargets = initialScope
      if (policy === 'ask') {
        const gate = await gateApproval({
          agentName: 'Connector status',
          summary: 'Read connector uptime, in-flight count, and scoped agent count.'
        })
        if (!gate.ok) return gate.response
        decision = gate.decision
        scopeTargets = gate.scope
      }
      emitAudit({ ...auditBase, decision, outcome: 'ok' })
      return jsonResult({
        ok: true,
        service: 'botark-dispatch',
        uptime_ms: Math.max(0, Date.now() - startedAtMs),
        in_flight: inFlight.size,
        scope: { agents: scopeTargets.length }
      })
    }

    if (name === 'delegate_task') {
      if (closed) {
        return jsonResult(
          { error: 'server_closed', message: 'The BotArk connector is stopped.' },
          true
        )
      }
      const target = resolveAllowedTarget(args['agent_id'], initialScope)
      if (!target) {
        emitAudit({
          ...auditBase,
          summary: rawTask,
          decision: 'out_of_scope',
          outcome: 'error',
          errorCategory: 'out_of_scope'
        })
        return jsonResult(
          {
            error: 'agent_not_allowed',
            message: 'This agent_id is not in the BotArk connector allowlist for this token. Call list_agents to see allowed agents.'
          },
          true
        )
      }
      const task = rawTask ?? ''
      const targetId = canonicalDispatchAgentId(target.accountId, target.agentId)
      if (!task || task.length > DISPATCH_MAX_TASK_CHARS) {
        emitAudit({
          ...auditBase,
          target: targetId,
          decision: 'allow',
          outcome: 'error',
          errorCategory: 'invalid_request'
        })
        return jsonResult(
          {
            error: 'invalid_task',
            message: `task must be a non-empty string up to ${DISPATCH_MAX_TASK_CHARS} characters.`
          },
          true
        )
      }

      let decision: 'allow' | 'approved' = 'allow'
      if (policy === 'ask') {
        let agentName = target.agentId
        let accountLabel: string | undefined
        try {
          const [matched] = await deps.listAgents([target])
          if (matched?.name) agentName = matched.name
          if (matched?.accountLabel) accountLabel = matched.accountLabel
        } catch {
          /* fall back to the id for the approval prompt */
        }
        const gate = await gateApproval({
          target: targetId,
          agentName,
          ...(accountLabel ? { accountLabel } : {}),
          summary: task,
          legacyConfirm: () => confirmViaLegacyDialog(agentName, task)
        })
        if (!gate.ok) return gate.response
        if (!resolveAllowedTarget(targetId, gate.scope)) {
          emitAudit({
            ...auditBase,
            target: targetId,
            summary: task,
            decision: 'out_of_scope',
            outcome: 'error',
            errorCategory: 'out_of_scope'
          })
          return jsonResult(
            {
              error: 'agent_not_allowed',
              message: 'This agent_id is no longer in the BotArk connector allowlist for this token.'
            },
            true
          )
        }
        decision = gate.decision
      }

      if (isCallerRevoked(caller)) {
        onRevokedMidFlight()
        emitAudit({
          ...auditBase,
          target: targetId,
          summary: task,
          decision: 'revoked',
          outcome: 'error',
          errorCategory: 'revoked'
        })
        return jsonResult(
          { error: 'token_revoked', message: 'This access token was revoked before the task could run.' },
          true
        )
      }

      const callerCredKey = credentialKey(caller)
      const record = registry.create(target, undefined, callerCredKey)
      const taskId = record.taskId
      const controller = new AbortController()
      inFlight.set(taskId, controller)
      let tokenControllers = inFlightByCredential.get(callerCredKey)
      if (!tokenControllers) {
        tokenControllers = new Set()
        inFlightByCredential.set(callerCredKey, tokenControllers)
      }
      tokenControllers.add(controller)
      let notifyRevoked!: () => void
      const revokedDuringRun = new Promise<void>((resolve) => {
        notifyRevoked = resolve
      })
      let tokenRevListeners = revocationListeners.get(callerCredKey)
      if (!tokenRevListeners) {
        tokenRevListeners = new Set()
        revocationListeners.set(callerCredKey, tokenRevListeners)
      }
      tokenRevListeners.add(notifyRevoked)
      const timeout = setTimeout(() => controller.abort(), maxWaitMs)
      timeout.unref?.()

      const execution = deps
        .runTask(target, task, controller.signal)
        .then((result) => {
          if (isCallerRevoked(caller)) {
            registry.fail(taskId, 'Access token was revoked before completion.')
            return
          }
          if (controller.signal.aborted || closed) {
            registry.fail(taskId, 'Task was aborted before completion.')
            return
          }
          registry.complete(taskId, result)
        })
        .catch((error: unknown) => {
          const message = isCallerRevoked(caller)
            ? 'Access token was revoked.'
            : controller.signal.aborted
              ? 'Timed out waiting for the Grok agent reply.'
              : error instanceof Error
                ? error.message
                : String(error)
          registry.fail(taskId, message)
        })
        .finally(() => {
          clearTimeout(timeout)
          inFlight.delete(taskId)
          tokenControllers.delete(controller)
          if (tokenControllers.size === 0) inFlightByCredential.delete(callerCredKey)
          tokenRevListeners.delete(notifyRevoked)
          if (tokenRevListeners.size === 0) revocationListeners.delete(callerCredKey)
        })

      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        execution,
        revokedDuringRun,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, defaultWaitMs)
          timer.unref?.()
        })
      ])
      clearTimeout(timer)
      tokenRevListeners.delete(notifyRevoked)
      if (tokenRevListeners.size === 0) revocationListeners.delete(callerCredKey)
      deps.onActivity?.()
      if (isCallerRevoked(caller)) {
        onRevokedMidFlight()
        emitAudit({
          ...auditBase,
          target: targetId,
          summary: task,
          decision: 'revoked',
          outcome: 'error',
          errorCategory: 'revoked'
        })
        return jsonResult(
          { error: 'token_revoked', message: 'This access token was revoked while the task was running.' },
          true
        )
      }
      const view = registry.view(taskId) ?? { task_id: taskId, status: 'running' as const }
      emitAudit({
        ...auditBase,
        target: targetId,
        summary: task,
        decision,
        outcome: view.status === 'failed' ? 'error' : view.status === 'running' ? 'pending' : 'ok',
        ...(view.status === 'failed'
          ? { errorCategory: controller.signal.aborted ? 'timeout' : 'execution_failed' }
          : {})
      })
      return jsonResult(view)
    }

    if (name === 'get_task_result') {
      const rawId = args['task_id']
      if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 128) {
        emitAudit({ ...auditBase, decision: 'allow', outcome: 'error', errorCategory: 'invalid_request' })
        return jsonResult({ error: 'invalid_task_id', message: 'task_id must be a non-empty string.' }, true)
      }
      const taskId = rawId.trim()
      const isOutOfScope = (scopeTargets: readonly DispatchAgentTarget[]): boolean => {
        const record = registry.get(taskId)
        return Boolean(
          record &&
            ((record.tokenId && record.tokenId !== credentialKey(caller)) ||
              !resolveAllowedTarget(canonicalDispatchAgentId(record.accountId, record.agentId), scopeTargets))
        )
      }
      if (isOutOfScope(initialScope)) {
        emitAudit({
          ...auditBase,
          target: taskId,
          decision: 'out_of_scope',
          outcome: 'error',
          errorCategory: 'out_of_scope'
        })
        return jsonResult({ task_id: taskId, status: 'not_found', error: 'Task not found or expired.' })
      }

      let decision: 'allow' | 'approved' = 'allow'
      if (policy === 'ask') {
        const existing = registry.get(taskId)
        const gate = await gateApproval({
          target: taskId,
          agentName: existing ? canonicalDispatchAgentId(existing.accountId, existing.agentId) : 'Task result',
          summary: `Read status and result of task ${taskId}.`
        })
        if (!gate.ok) return gate.response
        if (isOutOfScope(gate.scope)) {
          emitAudit({
            ...auditBase,
            target: taskId,
            decision: 'out_of_scope',
            outcome: 'error',
            errorCategory: 'out_of_scope'
          })
          return jsonResult({ task_id: taskId, status: 'not_found', error: 'Task not found or expired.' })
        }
        decision = gate.decision
      }
      if (isCallerRevoked(caller)) {
        onRevokedMidFlight()
        emitAudit({ ...auditBase, target: taskId, decision: 'revoked', outcome: 'error', errorCategory: 'revoked' })
        return jsonResult({ error: 'token_revoked', message: 'This access token was revoked.' }, true)
      }
      const view = registry.view(taskId)
      emitAudit({
        ...auditBase,
        target: taskId,
        decision,
        outcome: view ? 'ok' : 'error',
        ...(view ? {} : { errorCategory: 'not_found' })
      })
      if (!view) {
        return jsonResult({ task_id: taskId, status: 'not_found', error: 'Task not found or expired.' })
      }
      return jsonResult(view)
    }

    emitAudit({ ...auditBase, decision: 'denied', outcome: 'error', errorCategory: 'unknown_tool' })
    return jsonResult({ error: 'unknown_tool', message: `Unknown tool: ${name}` }, true)
  }

  const http: HttpServer = createServer((req, res) => {
    void (async () => {
      const pathname = (req.url ?? '/').split('?')[0]?.replace(/\/+$/, '') || '/'
      const clientAddress = normalizeClientAddress(req.socket.remoteAddress)
      // Unauthenticated liveness probe for Docker/systemd/reverse proxies.
      // Intentionally omits tokens, accounts, and allowlist details, and does not reset idle timers.
      if (pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
          return
        }
        const body = {
          ok: true,
          service: 'botark-dispatch',
          uptime_ms: Math.max(0, Date.now() - startedAtMs),
          in_flight: inFlight.size
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        writeJson(res, 200, body)
        return
      }

      if (req.headers.origin) {
        writeJson(res, 403, { error: 'forbidden' })
        return
      }
      const auth = resolveAuth(req.headers.authorization, clientAddress)
      let accessIdentity: string | undefined
      if (deps.verifyAccess) {
        const access = await deps.verifyAccess(req.headers)
        if (!access.ok) {
          emitAudit({
            tokenId: auth.status === 'ok' ? auth.caller.tokenId : auth.status === 'revoked' ? auth.tokenId : 'unknown',
            tokenLabel:
              auth.status === 'ok' ? auth.caller.tokenLabel : auth.status === 'revoked' ? auth.tokenLabel : 'Unknown token',
            clientAddress,
            tool: 'http_request',
            category: 'read',
            decision: 'denied',
            outcome: 'error',
            errorCategory: access.reason
          })
          writeJson(res, 403, { error: 'access_forbidden' })
          return
        }
        accessIdentity = access.identity
      }
      if (auth.status !== 'ok') {
        emitAudit({
          tokenId: auth.status === 'revoked' ? auth.tokenId : 'unknown',
          tokenLabel: auth.status === 'revoked' ? auth.tokenLabel : 'Unknown token',
          ...(accessIdentity ? { accessIdentity } : {}),
          clientAddress,
          tool: 'http_request',
          category: 'read',
          decision: auth.status === 'revoked' ? 'revoked' : 'denied',
          outcome: 'error',
          errorCategory: auth.status === 'revoked' ? 'revoked' : 'unauthorized'
        })
        writeJson(
          res,
          401,
          { error: auth.status === 'revoked' ? 'token_revoked' : 'unauthorized' },
          { 'WWW-Authenticate': 'Bearer' }
        )
        return
      }
      const caller = auth.caller
      deps.onActivity?.()

      if (pathname !== '/mcp') {
        writeJson(res, 404, { error: 'not_found' })
        return
      }
      const contentLength = Number(req.headers['content-length'] ?? 0)
      if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
        writeJson(res, 413, { error: 'payload_too_large' })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        return
      }

      // Upgrade any success response to HTTP 401 if this caller was revoked/rotated mid-request.
      const revokedBody = Buffer.from(JSON.stringify({ error: 'token_revoked' }), 'utf8')
      let revokedMidFlight = false
      const rawWriteHead = res.writeHead as unknown as (this: import('node:http').ServerResponse, ...args: unknown[]) => import('node:http').ServerResponse
      const rawWrite = res.write as unknown as (this: import('node:http').ServerResponse, ...args: unknown[]) => boolean
      const rawEnd = res.end as unknown as (this: import('node:http').ServerResponse, ...args: unknown[]) => import('node:http').ServerResponse
      res.writeHead = function (
        this: import('node:http').ServerResponse,
        ...args: unknown[]
      ): import('node:http').ServerResponse {
        const statusCode = typeof args[0] === 'number' ? args[0] : 200
        if (revokedMidFlight && statusCode < 400) {
          return rawWriteHead.call(this, 401, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(revokedBody.byteLength),
            'Cache-Control': 'no-store',
            'WWW-Authenticate': 'Bearer'
          })
        }
        return rawWriteHead.apply(this, args)
      } as typeof res.writeHead
      res.write = function (this: import('node:http').ServerResponse, ...chunks: unknown[]): boolean {
        if (revokedMidFlight) return true
        return rawWrite.apply(this, chunks)
      } as typeof res.write
      res.end = function (this: import('node:http').ServerResponse, ...chunks: unknown[]): import('node:http').ServerResponse {
        if (revokedMidFlight) {
          return rawEnd.call(this, revokedBody)
        }
        return rawEnd.apply(this, chunks)
      } as typeof res.end

      const server = new Server(
        DISPATCH_SERVER_INFO,
        { capabilities: { tools: {} }, jsonSchemaValidator: sharedMcpJsonSchemaValidator() }
      )
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: DISPATCH_TOOLS }))
      server.setRequestHandler(CallToolRequestSchema, async (call) => {
        try {
          return await handleToolCall(
            caller,
            clientAddress,
            call.params.name,
            call.params.arguments ?? {},
            () => {
              revokedMidFlight = true
            },
            accessIdentity
          )
        } catch (error) {
          if (isCallerRevoked(caller)) revokedMidFlight = true
          emitAudit({
            tokenId: caller.tokenId,
            tokenLabel: caller.tokenLabel,
            ...(accessIdentity ? { accessIdentity } : {}),
            clientAddress,
            tool: call.params.name,
            category: classifyDispatchToolCategory(call.params.name),
            decision: revokedMidFlight ? 'revoked' : 'allow',
            outcome: 'error',
            errorCategory: revokedMidFlight ? 'revoked' : 'dispatch_failed'
          })
          return jsonResult(
            { error: 'dispatch_failed', message: error instanceof Error ? error.message : String(error) },
            true
          )
        }
      })

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      res.on('close', () => {
        void server.close()
      })
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } catch {
        if (!res.headersSent) writeJson(res, 500, { error: 'internal_error' })
        else res.end()
      }
    })()
  })

  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(port, host, resolve)
    })
  } catch (error) {
    http.close()
    throw error
  }
  const address = http.address()
  if (!address || typeof address === 'string') {
    http.close()
    throw new Error('Dispatch MCP listener unavailable')
  }
  const urlHost = host === '0.0.0.0'
    ? '127.0.0.1'
    : host === '::' || host === '::0' || host === '[::]'
      ? '[::1]'
      : host.includes(':') && !host.startsWith('[')
        ? `[${host}]`
        : host
  const localUrl = `http://${urlHost}:${address.port}`
  return {
    localUrl,
    mcpUrl: `${localUrl}/mcp`,
    healthUrl: `${localUrl}/healthz`,
    port: address.port,
    abortToken(credentialId: string): void {
      revokedCredentialIds.add(credentialId)
      const listeners = revocationListeners.get(credentialId)
      if (listeners) {
        for (const notify of [...listeners]) notify()
        revocationListeners.delete(credentialId)
      }
      const controllers = inFlightByCredential.get(credentialId)
      if (!controllers) return
      for (const controller of controllers) controller.abort()
      inFlightByCredential.delete(credentialId)
    },
    isCredentialRevoked(credentialId: string): boolean {
      return revokedCredentialIds.has(credentialId)
    },
    async close(): Promise<void> {
      closed = true
      for (const controller of inFlight.values()) controller.abort()
      inFlight.clear()
      inFlightByCredential.clear()
      revocationListeners.clear()
      await new Promise<void>((resolve) => {
        http.closeAllConnections?.()
        http.close(() => resolve())
      })
    }
  }
}
