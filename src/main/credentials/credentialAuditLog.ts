import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import type {
  CredentialAuditAction,
  CredentialAuditDecision,
  CredentialAuditEntry,
  CredentialProviderKind,
  KdbxWriteMode
} from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { redactDispatchSummary } from '../mcp/dispatchAuditLog'

export const CREDENTIAL_AUDIT_FILE = 'botark-credential-audit.json'
export const CREDENTIAL_AUDIT_MAX_ENTRIES = 200

export type CredentialAuditInput = Omit<CredentialAuditEntry, 'id' | 'timestampMs'>

const VALID_ACTIONS = new Set<CredentialAuditAction>([
  'unlock',
  'lock',
  'autofill',
  'entry_upsert',
  'entry_delete',
  'scope_update',
  'provider_configure',
  'kdbx_write'
])
const VALID_DECISIONS = new Set<CredentialAuditDecision>([
  'ok',
  'approved',
  'denied',
  'timeout',
  'locked',
  'out_of_scope',
  'domain_mismatch',
  'conflict',
  'verified',
  'rolled_back',
  'failed'
])
const VALID_KDBX_MODES = new Set<KdbxWriteMode>(['create', 'update'])
const VALID_PROVIDERS = new Set<CredentialProviderKind>(['local', 'bitwarden', 'kdbx'])

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function cleanText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  return redactDispatchSummary(raw, maxChars)
}

/** Strip path, query, fragment, and userinfo so URLs in audit records can never carry tokens. */
export function sanitizeAuditOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    return parsed.origin.slice(0, 256)
  } catch {
    return undefined
  }
}

function sanitizeStored(raw: unknown): CredentialAuditEntry | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw['id'] !== 'string' || typeof raw['timestampMs'] !== 'number' || !Number.isFinite(raw['timestampMs'])) {
    return undefined
  }
  const action = VALID_ACTIONS.has(raw['action'] as CredentialAuditAction)
    ? (raw['action'] as CredentialAuditAction)
    : undefined
  const decision = VALID_DECISIONS.has(raw['decision'] as CredentialAuditDecision)
    ? (raw['decision'] as CredentialAuditDecision)
    : undefined
  if (!action || !decision) return undefined
  const provider = VALID_PROVIDERS.has(raw['provider'] as CredentialProviderKind)
    ? (raw['provider'] as CredentialProviderKind)
    : undefined
  const targetOrigin = sanitizeAuditOrigin(raw['targetOrigin'])
  const kdbxMode = VALID_KDBX_MODES.has(raw['kdbxMode'] as KdbxWriteMode)
    ? (raw['kdbxMode'] as KdbxWriteMode)
    : undefined
  const kdbxGroupPath = cleanText(raw['kdbxGroupPath'], 160)
  return {
    id: raw['id'].slice(0, 80),
    timestampMs: raw['timestampMs'],
    action,
    ...(provider ? { provider } : {}),
    ...(cleanText(raw['entryId'], 80) ? { entryId: cleanText(raw['entryId'], 80)! } : {}),
    ...(cleanText(raw['entryName'], 120) ? { entryName: cleanText(raw['entryName'], 120)! } : {}),
    ...(cleanText(raw['botId'], 120) ? { botId: cleanText(raw['botId'], 120)! } : {}),
    ...(cleanText(raw['accountId'], 120) ? { accountId: cleanText(raw['accountId'], 120)! } : {}),
    ...(cleanText(raw['roomId'], 120) ? { roomId: cleanText(raw['roomId'], 120)! } : {}),
    ...(cleanText(raw['callerLabel'], 120) ? { callerLabel: cleanText(raw['callerLabel'], 120)! } : {}),
    ...(targetOrigin ? { targetOrigin } : {}),
    ...(kdbxMode ? { kdbxMode } : {}),
    ...(kdbxGroupPath ? { kdbxGroupPath } : {}),
    decision,
    ...(cleanText(raw['errorCode'], 80) ? { errorCode: cleanText(raw['errorCode'], 80)! } : {})
  }
}

export function defaultCredentialAuditPath(): string {
  return join(app.getPath('userData'), CREDENTIAL_AUDIT_FILE)
}

/**
 * Bounded, append-only local credential usage log. Persists redacted metadata and
 * origin-only URLs with atomic 0600 writes; never stores passwords, TOTPs, or tokens.
 */
export class CredentialAuditLog {
  private readonly filePath: string
  private readonly maxEntries: number
  private readonly now: () => number
  private entries: CredentialAuditEntry[] = []

  constructor(opts: { filePath?: string; maxEntries?: number; now?: () => number } = {}) {
    this.filePath = opts.filePath ?? defaultCredentialAuditPath()
    this.maxEntries = Math.max(1, opts.maxEntries ?? CREDENTIAL_AUDIT_MAX_ENTRIES)
    this.now = opts.now ?? Date.now
    this.load()
  }

  private load(): void {
    const raw = readJsonFile<unknown>(this.filePath, [], (v) => Array.isArray(v) || isRecord(v))
    const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw['entries']) ? raw['entries'] : []
    this.entries = list
      .map(sanitizeStored)
      .filter((entry): entry is CredentialAuditEntry => Boolean(entry))
      .slice(-this.maxEntries)
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.entries, 0o600)
  }

  record(input: CredentialAuditInput): CredentialAuditEntry {
    const targetOrigin = sanitizeAuditOrigin(input.targetOrigin)
    const kdbxMode = input.kdbxMode && VALID_KDBX_MODES.has(input.kdbxMode) ? input.kdbxMode : undefined
    const kdbxGroupPath = cleanText(input.kdbxGroupPath, 160)
    const entry: CredentialAuditEntry = {
      id: randomUUID(),
      timestampMs: this.now(),
      action: input.action,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(cleanText(input.entryId, 80) ? { entryId: cleanText(input.entryId, 80)! } : {}),
      ...(cleanText(input.entryName, 120) ? { entryName: cleanText(input.entryName, 120)! } : {}),
      ...(cleanText(input.botId, 120) ? { botId: cleanText(input.botId, 120)! } : {}),
      ...(cleanText(input.accountId, 120) ? { accountId: cleanText(input.accountId, 120)! } : {}),
      ...(cleanText(input.roomId, 120) ? { roomId: cleanText(input.roomId, 120)! } : {}),
      ...(cleanText(input.callerLabel, 120) ? { callerLabel: cleanText(input.callerLabel, 120)! } : {}),
      ...(targetOrigin ? { targetOrigin } : {}),
      ...(kdbxMode ? { kdbxMode } : {}),
      ...(kdbxGroupPath ? { kdbxGroupPath } : {}),
      decision: input.decision,
      ...(cleanText(input.errorCode, 80) ? { errorCode: cleanText(input.errorCode, 80)! } : {})
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    this.persist()
    return entry
  }

  list(limit = 50): CredentialAuditEntry[] {
    const count = Math.max(0, Math.min(this.entries.length, limit))
    const out: CredentialAuditEntry[] = []
    for (let i = this.entries.length - 1; i >= 0 && out.length < count; i--) {
      out.push({ ...this.entries[i]! })
    }
    return out
  }

  clear(): void {
    this.entries = []
    this.persist()
  }
}
