import { randomUUID } from 'node:crypto'
import {
  CREDENTIAL_APPROVAL_DEFAULT_TIMEOUT_MS,
  CREDENTIAL_DECISION_ID_PREFIX,
  CREDENTIAL_PASSWORD_MASK,
  type CredentialApprovalDecisionView,
  type CredentialApprovalKind,
  type CredentialDecideResult,
  type KdbxWriteApprovalSummary,
  type KdbxWriteField
} from '@shared/credentialVault'
import { redactDispatchSummary } from '../mcp/dispatchAuditLog'
import { sanitizeAuditOrigin } from './credentialAuditLog'

export const CREDENTIAL_APPROVAL_MAX_PENDING = 20

export type CredentialApprovalResolution = 'approved' | 'denied' | 'timeout' | 'revoked'

const KDBX_WRITE_FIELDS = new Set<KdbxWriteField>(['Title', 'UserName', 'Password', 'URL'])

/** Reduces any path-like string to a basename so local directories never reach Decision Inbox or mobile. */
export function safeDatabaseFileName(raw: string): string {
  const base = raw.split(/[\\/]/).filter(Boolean).pop() ?? ''
  return redactDispatchSummary(base, 160)
}

function sanitizeKdbxWriteSummary(raw: KdbxWriteApprovalSummary): KdbxWriteApprovalSummary {
  const changedFields = raw.changedFields.filter((field): field is KdbxWriteField => KDBX_WRITE_FIELDS.has(field))
  const url = typeof raw.url === 'string' && raw.url.trim() ? redactDispatchSummary(raw.url, 512) : undefined
  return {
    mode: raw.mode === 'update' ? 'update' : 'create',
    databaseFileName: safeDatabaseFileName(raw.databaseFileName) || 'database.kdbx',
    groupPath: redactDispatchSummary(raw.groupPath, 200),
    ...(url ? { url } : {}),
    changedFields,
    passwordChanged: raw.passwordChanged === true
  }
}

export interface CredentialApprovalRequest {
  kind?: CredentialApprovalKind
  /** Optional single-use nonce (used by KeePass writes so one approval can authorize at most one write). */
  nonce?: string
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
  kdbxWrite?: KdbxWriteApprovalSummary
  timeoutMs?: number
}

interface PendingCredentialApproval {
  view: CredentialApprovalDecisionView
  resolve: (outcome: CredentialApprovalResolution) => void
  timer: ReturnType<typeof setTimeout>
  nonce?: string
  resolvedOptionId?: 'allow_once' | 'deny'
}

/**
 * Decision Inbox coordinator for credential autofill approvals (#234) and KeePass writes (#326).
 * Exposes masked metadata only (`passwordMasked`), auto-denies on timeout, and
 * resolves once per decision ID with idempotent replays.
 */
export class CredentialApprovalCoordinator {
  private readonly pending = new Map<string, PendingCredentialApproval>()
  private readonly recentResolved = new Map<string, 'allow_once' | 'deny' | 'expired'>()
  private readonly activeNonces = new Set<string>()
  private readonly approvedNonces = new Set<string>()
  private readonly spentNonces = new Set<string>()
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
    const nonce = request.nonce
    if (nonce && (this.activeNonces.has(nonce) || this.approvedNonces.has(nonce) || this.spentNonces.has(nonce))) {
      return Promise.resolve('denied')
    }
    const now = this.now()
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    const id = `${CREDENTIAL_DECISION_ID_PREFIX}${randomUUID()}`
    const view: CredentialApprovalDecisionView = {
      id,
      ...(request.kind === 'kdbx_write' ? { kind: 'kdbx_write' as const } : {}),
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
      status: 'pending',
      ...(request.kind === 'kdbx_write' && request.kdbxWrite
        ? { kdbxWrite: sanitizeKdbxWriteSummary(request.kdbxWrite) }
        : {})
    }
    const promise = new Promise<CredentialApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, 'timeout')
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { view, resolve, timer, ...(nonce ? { nonce } : {}) })
    })
    if (nonce) this.activeNonces.add(nonce)
    this.onChanged?.()
    return promise
  }

  /**
   * Consumes an approved nonce exactly once. Returns `false` if the nonce was never
   * approved, was revoked/expired, or has already been spent.
   */
  consumeApprovedNonce(nonce: string): boolean {
    if (!nonce || this.spentNonces.has(nonce) || !this.approvedNonces.delete(nonce)) return false
    this.spentNonces.add(nonce)
    while (this.spentNonces.size > this.maxPending * 4) {
      const oldest = this.spentNonces.values().next().value
      if (oldest === undefined) break
      this.spentNonces.delete(oldest)
    }
    return true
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
    if (entry.nonce) {
      this.activeNonces.delete(entry.nonce)
      if (resolution === 'approved') this.approvedNonces.add(entry.nonce)
    }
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
      out.push({
        ...entry.view,
        ...(entry.view.kdbxWrite
          ? { kdbxWrite: { ...entry.view.kdbxWrite, changedFields: [...entry.view.kdbxWrite.changedFields] } }
          : {})
      })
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
    this.approvedNonces.clear()
    for (const id of [...this.pending.keys()]) {
      this.settle(id, 'revoked')
    }
  }
}
