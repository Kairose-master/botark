export const CREDENTIAL_VAULT_CHANNEL = 'botark:credential-vault'
export const CREDENTIAL_VAULT_DECISIONS_CHANGED_CHANNEL = 'botark:credential-vault:decisions-changed'
export const CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL = 'botark:credential-vault:open-web-session'

export const CREDENTIAL_DECISION_ID_PREFIX = 'credential:'
export const CREDENTIAL_PASSWORD_MASK = '••••••••'
export const CREDENTIAL_VAULT_DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
export const CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES = 1
export const CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES = 120
export const CREDENTIAL_APPROVAL_DEFAULT_TIMEOUT_MS = 60_000

export type CredentialProviderKind = 'local' | 'bitwarden' | 'kdbx'
export type CredentialVaultLockState = 'unconfigured' | 'locked' | 'unlocked'
export type CredentialDomainMatchMode = 'exact' | 'etld1'

export interface CredentialEntryScope {
  /** Explicit allowlist of Bot IDs. Empty means no bot is authorized (fail closed). */
  botIds: string[]
  /** Optional account allowlist; when non-empty, only these accounts' isolated sessions may be filled. */
  accountIds: string[]
  /** Optional collaboration room allowlist; when non-empty, room tool calls must originate from one of these rooms. */
  roomIds: string[]
}

/** Renderer-safe entry metadata. Plaintext passwords, TOTP seeds, notes, and keys never cross IPC. */
export interface CredentialEntryView {
  id: string
  provider: CredentialProviderKind
  name: string
  username: string
  domains: string[]
  matchMode: CredentialDomainMatchMode
  loginUrl?: string
  hasPassword: boolean
  hasTotp: boolean
  scope: CredentialEntryScope
  readOnly: boolean
  updatedAtMs: number
}

export type CredentialAuditAction =
  | 'unlock'
  | 'lock'
  | 'autofill'
  | 'entry_upsert'
  | 'entry_delete'
  | 'scope_update'
  | 'provider_configure'
  | 'kdbx_write'

export type CredentialAuditDecision =
  | 'ok'
  | 'approved'
  | 'denied'
  | 'timeout'
  | 'locked'
  | 'out_of_scope'
  | 'domain_mismatch'
  | 'conflict'
  | 'verified'
  | 'rolled_back'
  | 'failed'

export type KdbxWriteMode = 'create' | 'update'

export type KdbxWriteField = 'Title' | 'UserName' | 'Password' | 'URL'

export interface CredentialAuditEntry {
  id: string
  timestampMs: number
  action: CredentialAuditAction
  provider?: CredentialProviderKind
  entryId?: string
  entryName?: string
  botId?: string
  accountId?: string
  roomId?: string
  callerLabel?: string
  /** Scheme + host (+ non-default port) only; paths, queries, and fragments are stripped. */
  targetOrigin?: string
  /** KeePass write metadata (never carries secret values or full local paths). */
  kdbxMode?: KdbxWriteMode
  kdbxGroupPath?: string
  decision: CredentialAuditDecision
  errorCode?: string
}

export type CredentialApprovalKind = 'autofill' | 'kdbx_write'

/** Renderer- and mobile-safe summary of a pending KeePass write. Plaintext secrets never appear here. */
export interface KdbxWriteApprovalSummary {
  mode: KdbxWriteMode
  /** Basename only (e.g. `Personal.kdbx`), never a full local path. */
  databaseFileName: string
  /** Slash-separated KeePass group path including the root group name (e.g. `Root/Accounts`). */
  groupPath: string
  url?: string
  changedFields: KdbxWriteField[]
  /** True when the Password field will be set or replaced; the value itself is always masked. */
  passwordChanged: boolean
}

export interface CredentialApprovalDecisionView {
  id: string
  /** Defaults to `autofill` when omitted. */
  kind?: CredentialApprovalKind
  callerLabel: string
  botId: string
  accountId: string
  roomId?: string
  entryId: string
  entryName: string
  username: string
  passwordMasked: typeof CREDENTIAL_PASSWORD_MASK
  targetOrigin: string
  targetDomain: string
  submit: boolean
  createdAtMs: number
  expiresAtMs: number
  status: 'pending'
  kdbxWrite?: KdbxWriteApprovalSummary
}

export interface CredentialDecideResult {
  ok: boolean
  optionId?: string
  alreadyResolved?: boolean
  code?: 'invalid_option' | 'unknown_decision' | 'already_resolved' | 'decision_expired'
  message?: string
}

export type CredentialVaultErrorCode =
  | 'invalid_request'
  | 'vault_unconfigured'
  | 'vault_locked'
  | 'invalid_master_password'
  | 'weak_master_password'
  | 'keychain_unavailable'
  | 'invalid_url'
  | 'invalid_domain'
  | 'domain_not_allowed'
  | 'origin_mismatch'
  | 'entry_not_found'
  | 'scope_denied'
  | 'approval_timeout'
  | 'approval_denied'
  | 'autofill_failed'
  | 'view_unavailable'
  | 'bitwarden_not_configured'
  | 'bitwarden_auth_failed'
  | 'bitwarden_sync_failed'
  | 'kdf_out_of_range'
  | 'kdbx_not_configured'
  | 'kdbx_unsupported'
  | 'kdbx_corrupt'
  | 'kdbx_write_disabled'
  | 'kdbx_conflict'
  | 'kdbx_group_not_found'
  | 'kdbx_verify_failed'
  | 'kdbx_write_failed'
  | 'operation_superseded'

export interface CredentialOperationResult {
  ok: boolean
  code?: CredentialVaultErrorCode
  message?: string
}

export interface CredentialAutofillResult {
  ok: boolean
  code?: CredentialVaultErrorCode
  message?: string
  entryId?: string
  targetOrigin?: string
  filled?: Array<'username' | 'password'>
  submitted?: boolean
}

export interface CredentialAutofillRequest {
  entryId: string
  url: string
  botId: string
  accountId: string
  roomId?: string
  callerLabel?: string
  submit?: boolean
}

export interface BitwardenConnectionView {
  configured: boolean
  serverUrl: string
  email: string
  clientIdMasked?: string
  lastSyncedAtMs?: number
}

export interface KdbxConnectionView {
  configured: boolean
  fileName?: string
  hasKeyFile: boolean
  keyFileName?: string
  lastUnlockedAtMs?: number
  /** Opt-in (default false): allow per-write-approved add/update writes to this specific `.kdbx` file. */
  writesEnabled: boolean
}

/**
 * Request to add or update one entry in the unlocked local KeePass `.kdbx` database.
 * `password` is write-only: it stays in main-process memory and is never returned,
 * logged, synced to mobile, or included in Decision Inbox payloads.
 */
export interface KdbxWriteRequest {
  mode: KdbxWriteMode
  /** Required for `update` (`kdbx:<uuid>` from `vault_list_entries`). */
  entryId?: string
  /** Slash-separated KeePass group path relative to the root group; empty means the root group. */
  groupPath?: string
  title?: string
  username?: string
  url?: string
  /** Write-only secret: required for `create`, optional for `update` (omitted keeps the current password). */
  password?: string
  botId: string
  accountId: string
  roomId?: string
  callerLabel?: string
}

/** Never contains plaintext secrets. */
export interface KdbxWriteResult {
  ok: boolean
  code?: CredentialVaultErrorCode
  message?: string
  mode?: KdbxWriteMode
  entryId?: string
  backupFileName?: string
}

export interface CredentialVaultStateView {
  lockState: CredentialVaultLockState
  activeProvider?: CredentialProviderKind
  keychainAvailable: boolean
  keychainUnlockEnabled: boolean
  idleTimeoutMs: number
  unlockedAtMs?: number
  expiresAtMs?: number
  localConfigured: boolean
  localEntryCount: number
  bitwarden: BitwardenConnectionView
  kdbx: KdbxConnectionView
  /** Unlocked provider entry metadata only; empty while locked. */
  entries: CredentialEntryView[]
  /** Persisted local policy overlays for synced providers (safe metadata). */
  bitwardenEntryCount: number
  kdbxEntryCount: number
  operationResult?: CredentialOperationResult
  autofillResult?: CredentialAutofillResult
  kdbxWriteResult?: KdbxWriteResult
  decisionResult?: CredentialDecideResult
  decisions?: CredentialApprovalDecisionView[]
  auditLog?: CredentialAuditEntry[]
}

export interface CredentialEntryInput {
  entryId?: string
  name: string
  username: string
  /** Write-only: required on create, optional on update (omitted keeps the existing password). Never returned. */
  password?: string
  domains: string[]
  matchMode: CredentialDomainMatchMode
  loginUrl?: string
  scope: CredentialEntryScope
}

export interface CredentialScopeUpdateInput {
  entryId: string
  provider: CredentialProviderKind
  scope: CredentialEntryScope
  domains?: string[]
  matchMode?: CredentialDomainMatchMode
}

export type CredentialVaultRequest =
  | { op: 'getState' }
  | {
      op: 'setupLocal'
      masterPassword: string
      idleTimeoutMinutes?: number
      enableKeychainUnlock?: boolean
    }
  | { op: 'unlockLocal'; masterPassword?: string; useKeychain?: boolean }
  | {
      op: 'configureBitwarden'
      serverUrl: string
      email: string
      clientId: string
      clientSecret: string
    }
  | { op: 'clearBitwarden' }
  | { op: 'unlockBitwarden'; masterPassword: string }
  | { op: 'selectKdbxFile' }
  | { op: 'selectKdbxKeyFile' }
  | { op: 'configureKdbx'; databasePath: string; keyFilePath?: string }
  | { op: 'clearKdbx' }
  | { op: 'unlockKdbx'; masterPassword?: string }
  | { op: 'setKdbxWritesEnabled'; enabled: boolean }
  | { op: 'requestKdbxWrite'; request: KdbxWriteRequest }
  | { op: 'lock' }
  | { op: 'purge' }
  | { op: 'setIdleTimeout'; idleTimeoutMinutes: number }
  | { op: 'setKeychainUnlock'; enabled: boolean }
  | { op: 'upsertLocalEntry'; entry: CredentialEntryInput }
  | { op: 'deleteLocalEntry'; entryId: string }
  | { op: 'updateEntryScope'; update: CredentialScopeUpdateInput }
  | { op: 'requestAutofill'; request: CredentialAutofillRequest }
  | { op: 'listAuditLog' }
  | { op: 'clearAuditLog' }
  | { op: 'listPendingDecisions' }
  | { op: 'decideApproval'; decisionId: string; optionId: string }

export interface CredentialOpenWebSessionEvent {
  botId: string
  url: string
}

export interface CredentialVaultBridge {
  request(request: CredentialVaultRequest): Promise<CredentialVaultStateView>
  onDecisionsChanged?(listener: () => void): () => void
  onOpenWebSession?(listener: (event: CredentialOpenWebSessionEvent) => void): () => void
}

export const EMPTY_CREDENTIAL_SCOPE: CredentialEntryScope = {
  botIds: [],
  accountIds: [],
  roomIds: []
}
