import { randomUUID } from 'node:crypto'
import {
  CREDENTIAL_APPROVAL_DEFAULT_TIMEOUT_MS,
  CREDENTIAL_DECISION_ID_PREFIX,
  CREDENTIAL_PASSWORD_MASK,
  type CredentialApprovalDecisionView,
  type CredentialDecideResult
} from '@shared/credentialVault'
import { redactDispatchSummary } from '../mcp/dispatchAuditLog'
import { sanitizeAuditOrigin } from './credentialAuditLog'

export const CREDENTIAL_APPROVAL_MAX_PENDING = 20

export type CredentialApprovalResolution = 'approved' | 'denied' | 'timeout' | 'revoked'

export interface CredentialApprovalRequest {
  callerLabel: string
  botId: string
  accountId: string
  roomId?: string
  entryId: string
  entryName: string
  username: string
  targetOrigin: string
  targetDomain: string
  submit: boolean
  timeoutMs?: number
}

interface PendingCredentialApproval {
  view: CredentialApprovalDecisionView
  resolve: (outcome: CredentialApprovalResolution) => void
  timer: ReturnType<typeof setTimeout>
  resolvedOptionId?: 'allow_once' | 'deny'
}

/**
 * Decision Inbox coordinator for credential autofill approvals (#234).
 * Exposes masked metadata only (`passwordMasked`), auto-denies on timeout, and
 * resolves once per decision ID with idempotent replays.
 */
export class CredentialApprovalCoordinator {
  private readonly pending = new Map<string, PendingCredentialApproval>()
  private readonly recentResolved = new Map<string, 'allow_once' | 'deny' | 'expired'>()
  private readonly timeoutMs: number
  private readonly maxPending: number
  private readonly onChanged?: () => void
  private readonly now: () => number

  constructor(opts: {
    timeoutMs?: number
    maxPending?: number
    onChanged?: () => void
    now?: () => number
  } = {}) {
    this.timeoutMs = opts.timeoutMs ?? CREDENTIAL_APPROVAL_DEFAULT_TIMEOUT_MS
    this.maxPending = Math.max(1, opts.maxPending ?? CREDENTIAL_APPROVAL_MAX_PENDING)
    this.onChanged = opts.onChanged
    this.now = opts.now ?? Date.now
  }

  requestApproval(request: CredentialApprovalRequest): Promise<CredentialApprovalResolution> {
    if (this.pending.size >= this.maxPending) return Promise.resolve('denied')
    const now = this.now()
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    const id = `${CREDENTIAL_DECISION_ID_PREFIX}${randomUUID()}`
    const view: CredentialApprovalDecisionView = {
      id,
      callerLabel: redactDispatchSummary(request.callerLabel, 120),
      botId: request.botId.slice(0, 120),
      accountId: request.accountId.slice(0, 120),
      ...(request.roomId ? { roomId: request.roomId.slice(0, 120) } : {}),
      entryId: request.entryId.slice(0, 80),
      entryName: redactDispatchSummary(request.entryName, 160),
      username: redactDispatchSummary(request.username, 160),
      passwordMasked: CREDENTIAL_PASSWORD_MASK,
      targetOrigin: sanitizeAuditOrigin(request.targetOrigin) ?? '',
      targetDomain: request.targetDomain.slice(0, 253),
      submit: request.submit === true,
      createdAtMs: now,
      expiresAtMs: now + timeoutMs,
      status: 'pending'
    }
    const promise = new Promise<CredentialApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, 'timeout')
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { view, resolve, timer })
    })
    this.onChanged?.()
    return promise
  }

  private remember(id: string, outcome: 'allow_once' | 'deny' | 'expired'): void {
    this.recentResolved.set(id, outcome)
    while (this.recentResolved.size > this.maxPending * 2) {
      const oldest = this.recentResolved.keys().next().value
      if (oldest === undefined) break
      this.recentResolved.delete(oldest)
    }
  }

  private settle(
    id: string,
    resolution: CredentialApprovalResolution,
    optionId?: 'allow_once' | 'deny'
  ): void {
    const entry = this.pending.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(id)
    if (optionId) this.remember(id, optionId)
    else if (resolution === 'timeout') this.remember(id, 'expired')
    this.onChanged?.()
    entry.resolve(resolution)
  }

  list(): CredentialApprovalDecisionView[] {
    const now = this.now()
    const out: CredentialApprovalDecisionView[] = []
    for (const entry of this.pending.values()) {
      if (entry.view.expiresAtMs <= now) continue
      out.push({ ...entry.view })
    }
    return out.sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
  }

  async decide(decisionId: string, optionId: string): Promise<CredentialDecideResult> {
    if (optionId !== 'allow_once' && optionId !== 'deny') {
      return { ok: false, code: 'invalid_option', message: 'Option is not valid for this decision' }
    }
    const entry = this.pending.get(decisionId)
    if (!entry) {
      const previous = this.recentResolved.get(decisionId)
      if (previous === 'expired') {
        return { ok: false, code: 'decision_expired', message: 'This decision has expired' }
      }
      if (previous) {
        return previous === optionId
          ? { ok: true, optionId, alreadyResolved: true }
          : { ok: false, code: 'already_resolved', message: 'This decision was already resolved' }
      }
      return { ok: false, code: 'unknown_decision', message: 'Decision not found' }
    }
    if (entry.view.expiresAtMs <= this.now()) {
      this.settle(decisionId, 'timeout')
      return { ok: false, code: 'decision_expired', message: 'This decision has expired' }
    }
    if (entry.resolvedOptionId) {
      return entry.resolvedOptionId === optionId
        ? { ok: true, optionId, alreadyResolved: true }
        : { ok: false, code: 'already_resolved', message: 'This decision is already being resolved' }
    }
    entry.resolvedOptionId = optionId
    this.settle(decisionId, optionId === 'allow_once' ? 'approved' : 'denied', optionId)
    return { ok: true, optionId }
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, 'revoked')
    }
  }
}
