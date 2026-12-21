import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import {
  CREDENTIAL_VAULT_DEFAULT_IDLE_TIMEOUT_MS,
  CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES,
  CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES,
  type CredentialApprovalDecisionView,
  type CredentialAuditEntry,
  type CredentialAutofillRequest,
  type CredentialAutofillResult,
  type CredentialDecideResult,
  type CredentialDomainMatchMode,
  type CredentialEntryInput,
  type CredentialEntryScope,
  type CredentialEntryView,
  type CredentialOpenWebSessionEvent,
  type CredentialOperationResult,
  type CredentialProviderKind,
  type CredentialScopeUpdateInput,
  type CredentialVaultErrorCode,
  type CredentialVaultStateView
} from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { autofillIntoWebContents, type AutofillWebContentsLike } from './autofill'
import { BitwardenVaultProvider } from './bitwardenProvider'
import { CredentialApprovalCoordinator } from './credentialApprovals'
import { CredentialAuditLog } from './credentialAuditLog'
import { isDomainAllowed, normalizeDomainList, parseCredentialTargetUrl } from './domainPolicy'
import { CredentialVaultError, toCredentialError } from './errors'
import { KdbxVaultProvider } from './kdbxProvider'
import {
  defaultKeychainAdapter,
  LocalVaultProvider,
  sanitizeMatchMode,
  sanitizeScope,
  zeroizeEntries,
  zeroizeEntry,
  type DecryptedCredentialEntry,
  type KeychainSecretAdapter,
  type UnlockedLocalVault
} from './localVaultProvider'

export const CREDENTIAL_POLICIES_FILE = 'botark-credential-policies.json'

export type TargetWebContentsResolver = (req: {
  botId: string
  accountId: string
  url: string
}) => Promise<AutofillWebContentsLike | undefined>

interface ReadOnlyScopeOverlay {
  scope: CredentialEntryScope
  domains?: string[]
  matchMode?: CredentialDomainMatchMode
}

interface StoredCredentialPolicies {
  version: 1
  idleTimeoutMs: number
  bitwardenScopes: Record<string, ReadOnlyScopeOverlay>
  bitwardenEntryCount: number
  kdbxScopes: Record<string, ReadOnlyScopeOverlay>
  kdbxEntryCount: number
}

function parseScopeOverlayMap(raw: unknown, idPrefix: string): Record<string, ReadOnlyScopeOverlay> {
  const out: Record<string, ReadOnlyScopeOverlay> = {}
  if (!isRecord(raw)) return out
  for (const [entryId, value] of Object.entries(raw)) {
    if (!entryId.startsWith(idPrefix) || entryId.length > 100 || !isRecord(value)) continue
    let domains: string[] | undefined
    if (Array.isArray(value['domains'])) {
      try {
        domains = normalizeDomainList(value['domains'] as string[])
      } catch {
        domains = undefined
      }
    }
    out[entryId] = {
      scope: sanitizeScope(value['scope']),
      ...(domains ? { domains } : {}),
      ...(value['matchMode'] === 'etld1' || value['matchMode'] === 'exact'
        ? { matchMode: value['matchMode'] }
        : {})
    }
  }
  return out
}

interface UnlockedSession {
  provider: CredentialProviderKind
  dek?: Buffer
  entries: Map<string, DecryptedCredentialEntry>
  unlockedAtMs: number
  expiresAtMs?: number
  idleTimer?: ReturnType<typeof setTimeout>
}

export interface CredentialBrokerOptions {
  userDataDir?: string
  keychain?: KeychainSecretAdapter
  pbkdf2Iterations?: number
  approvalTimeoutMs?: number
  now?: () => number
  resolveTarget?: TargetWebContentsResolver
  onDecisionsChanged?: () => void
  onStateChanged?: () => void
  onOpenWebSession?: (event: CredentialOpenWebSessionEvent) => void
  fetchImpl?: typeof fetch
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function toEntryView(entry: DecryptedCredentialEntry): CredentialEntryView {
  return {
    id: entry.id,
    provider: entry.provider,
    name: entry.name,
    username: entry.username,
    domains: [...entry.domains],
    matchMode: entry.matchMode,
    ...(entry.loginUrl ? { loginUrl: entry.loginUrl } : {}),
    hasPassword: entry.password.length > 0,
    hasTotp: entry.hasTotp,
    scope: {
      botIds: [...entry.scope.botIds],
      accountIds: [...entry.scope.accountIds],
      roomIds: [...entry.scope.roomIds]
    },
    readOnly: entry.readOnly,
    updatedAtMs: entry.updatedAtMs
  }
}

export function isEntryScopeAllowed(
  scope: CredentialEntryScope,
  caller: { botId: string; accountId: string; roomId?: string }
): boolean {
  if (!caller.botId || !scope.botIds.includes(caller.botId)) return false
  if (!caller.accountId) return false
  if (scope.accountIds.length > 0 && !scope.accountIds.includes(caller.accountId)) return false
  if (scope.roomIds.length > 0 && (!caller.roomId || !scope.roomIds.includes(caller.roomId))) return false
  return true
}

export function idleTimeoutMinutesToMs(minutes: unknown): number {
  const value = typeof minutes === 'number' && Number.isFinite(minutes) ? Math.round(minutes) : NaN
  if (
    !Number.isInteger(value) ||
    value < CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES ||
    value > CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES
  ) {
    throw new CredentialVaultError(
      'invalid_request',
      `Idle timeout must be between ${CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES} and ${CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES} minutes.`
    )
  }
  return value * 60_000
}

/**
 * Main-process credential broker (#234).
 * Owns the unlock lifecycle, plaintext secret buffers, per-entry scope enforcement,
 * Decision Inbox approval gating, origin-verified autofill, and redacted audit trail.
 */
export class CredentialBroker {
  private readonly userDataDir: string
  private readonly policiesPath: string
  private readonly keychain: KeychainSecretAdapter
  private readonly localProvider: LocalVaultProvider
  private readonly bitwardenProvider: BitwardenVaultProvider
  private readonly kdbxProvider: KdbxVaultProvider
  private readonly audit: CredentialAuditLog
  private readonly approvals: CredentialApprovalCoordinator
  private readonly now: () => number
  private readonly resolveTarget: TargetWebContentsResolver
  private readonly onStateChanged?: () => void
  private readonly onOpenWebSession?: (event: CredentialOpenWebSessionEvent) => void
  private policies: StoredCredentialPolicies
  private session?: UnlockedSession
  private disposed = false
  private operationEpoch = 0
  private activePurges = 0

  constructor(opts: CredentialBrokerOptions = {}) {
    this.userDataDir = opts.userDataDir ?? app.getPath('userData')
    this.policiesPath = join(this.userDataDir, CREDENTIAL_POLICIES_FILE)
    this.keychain = opts.keychain ?? defaultKeychainAdapter
    this.now = opts.now ?? Date.now
    this.localProvider = new LocalVaultProvider({
      filePath: join(this.userDataDir, 'botark-credential-vault.json'),
      keychain: this.keychain,
      ...(opts.pbkdf2Iterations !== undefined ? { pbkdf2Iterations: opts.pbkdf2Iterations } : {})
    })
    this.bitwardenProvider = new BitwardenVaultProvider({
      filePath: join(this.userDataDir, 'botark-credential-bitwarden.json'),
      keychain: this.keychain,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {})
    })
    this.kdbxProvider = new KdbxVaultProvider({
      filePath: join(this.userDataDir, 'botark-credential-kdbx.json')
    })
    this.audit = new CredentialAuditLog({
      filePath: join(this.userDataDir, 'botark-credential-audit.json'),
      now: this.now
    })
    this.approvals = new CredentialApprovalCoordinator({
      ...(opts.approvalTimeoutMs !== undefined ? { timeoutMs: opts.approvalTimeoutMs } : {}),
      now: this.now,
      onChanged: opts.onDecisionsChanged
    })
    this.resolveTarget = opts.resolveTarget ?? (async () => undefined)
    this.onStateChanged = opts.onStateChanged
    this.onOpenWebSession = opts.onOpenWebSession
    this.policies = this.loadPolicies()
  }

  private loadPolicies(): StoredCredentialPolicies {
    const fallback: StoredCredentialPolicies = {
      version: 1,
      idleTimeoutMs: CREDENTIAL_VAULT_DEFAULT_IDLE_TIMEOUT_MS,
      bitwardenScopes: {},
      bitwardenEntryCount: 0,
      kdbxScopes: {},
      kdbxEntryCount: 0
    }
    if (!existsSync(this.policiesPath)) return fallback
    const raw = readJsonFile<unknown>(this.policiesPath, null, (v) => v === null || isRecord(v))
    if (!isRecord(raw) || raw['version'] !== 1) return fallback
    const idleTimeoutMs =
      typeof raw['idleTimeoutMs'] === 'number' &&
      Number.isInteger(raw['idleTimeoutMs']) &&
      raw['idleTimeoutMs'] >= CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES * 60_000 &&
      raw['idleTimeoutMs'] <= CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES * 60_000
        ? raw['idleTimeoutMs']
        : CREDENTIAL_VAULT_DEFAULT_IDLE_TIMEOUT_MS
    return {
      version: 1,
      idleTimeoutMs,
      bitwardenScopes: parseScopeOverlayMap(raw['bitwardenScopes'], 'bitwarden:'),
      bitwardenEntryCount:
        typeof raw['bitwardenEntryCount'] === 'number' && raw['bitwardenEntryCount'] >= 0
          ? Math.floor(raw['bitwardenEntryCount'])
          : 0,
      kdbxScopes: parseScopeOverlayMap(raw['kdbxScopes'], 'kdbx:'),
      kdbxEntryCount:
        typeof raw['kdbxEntryCount'] === 'number' && raw['kdbxEntryCount'] >= 0
          ? Math.floor(raw['kdbxEntryCount'])
          : 0
    }
  }

  private savePolicies(): void {
    writeJsonAtomic(this.policiesPath, this.policies, 0o600)
  }

  private requireMutable(): void {
    if (this.disposed || this.activePurges > 0) {
      throw new CredentialVaultError('operation_superseded', 'Credential vault is disposed or purging secrets.')
    }
  }

  private advanceEpoch(): number {
    this.requireMutable()
    this.operationEpoch += 1
    return this.operationEpoch
  }

  private requireEpoch(epoch: number): void {
    if (this.disposed || this.activePurges > 0 || this.operationEpoch !== epoch) {
      throw new CredentialVaultError(
        'operation_superseded',
        'Credential operation was canceled because the vault was locked, reset, or reconfigured.'
      )
    }
  }

  private clearSessionSecrets(session: UnlockedSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.dek?.fill(0)
    session.dek = undefined
    zeroizeEntries(session.entries.values())
    session.entries.clear()
  }

  private expireIfNeeded(): void {
    if (this.session?.expiresAtMs !== undefined && this.now() >= this.session.expiresAtMs) {
      this.lock('idle_timeout')
    }
  }

  private touchIdleTimer(): void {
    const session = this.session
    if (!session) return
    if (session.idleTimer) clearTimeout(session.idleTimer)
    const expiresAtMs = this.now() + this.policies.idleTimeoutMs
    session.expiresAtMs = expiresAtMs
    session.idleTimer = setTimeout(() => {
      if (this.session === session) this.lock('idle_timeout')
    }, this.policies.idleTimeoutMs)
    session.idleTimer.unref?.()
  }

  private requireSession(provider?: CredentialProviderKind): UnlockedSession {
    this.expireIfNeeded()
    if (!this.session) {
      throw new CredentialVaultError('vault_locked', 'Unlock the credential vault first.')
    }
    if (provider && this.session.provider !== provider) {
      throw new CredentialVaultError('vault_locked', `The ${provider} vault is not the active unlocked provider.`)
    }
    return this.session
  }

  private activateSession(provider: CredentialProviderKind, entries: DecryptedCredentialEntry[], dek?: Buffer): void {
    if (this.session) this.clearSessionSecrets(this.session)
    const map = new Map<string, DecryptedCredentialEntry>()
    for (const entry of entries) {
      if (provider === 'bitwarden' || provider === 'kdbx') {
        const overlays = provider === 'bitwarden' ? this.policies.bitwardenScopes : this.policies.kdbxScopes
        const overlay = overlays[entry.id]
        if (overlay) {
          entry.scope = sanitizeScope(overlay.scope)
          if (overlay.domains?.length) entry.domains = [...overlay.domains]
          if (overlay.matchMode) entry.matchMode = overlay.matchMode
        }
      }
      map.set(entry.id, entry)
    }
    this.session = {
      provider,
      ...(dek ? { dek } : {}),
      entries: map,
      unlockedAtMs: this.now()
    }
    this.touchIdleTimer()
  }

  lock(reason: 'manual' | 'idle_timeout' | 'provider_switch' | 'quit' = 'manual'): void {
    this.operationEpoch += 1
    const previous = this.session
    if (previous) {
      this.clearSessionSecrets(previous)
      this.session = undefined
    }
    this.approvals.cancelAll()
    if (previous && reason !== 'quit') {
      try {
        this.audit.record({
          action: 'lock',
          provider: previous.provider,
          decision: reason === 'idle_timeout' ? 'timeout' : 'ok',
          ...(reason !== 'manual' ? { errorCode: reason } : {})
        })
      } catch {
        /* auditing must never block locking */
      }
    }
    if (previous) this.onStateChanged?.()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lock('quit')
  }

  async getStateView(): Promise<CredentialVaultStateView> {
    this.expireIfNeeded()
    const localConfigured = this.localProvider.isConfigured()
    const [keychainAvailable, keychainUnlockEnabled, hasBwSecret] = await Promise.all([
      this.keychain.isAvailable().catch(() => false),
      this.localProvider.hasKeychainUnlock().catch(() => false),
      this.bitwardenProvider.hasClientSecret().catch(() => false)
    ])
    const session = this.session
    const entries = session ? [...session.entries.values()].map(toEntryView) : []
    const bitwarden = this.bitwardenProvider.getConnectionView(hasBwSecret)
    const kdbx = this.kdbxProvider.getConnectionView()
    return {
      lockState: session ? 'unlocked' : localConfigured || hasBwSecret || kdbx.configured ? 'locked' : 'unconfigured',
      ...(session ? { activeProvider: session.provider } : {}),
      keychainAvailable,
      keychainUnlockEnabled,
      idleTimeoutMs: this.policies.idleTimeoutMs,
      ...(session ? { unlockedAtMs: session.unlockedAtMs } : {}),
      ...(session?.expiresAtMs !== undefined ? { expiresAtMs: session.expiresAtMs } : {}),
      localConfigured,
      localEntryCount: session?.provider === 'local' ? session.entries.size : this.localProvider.entryCount(),
      bitwarden,
      kdbx,
      entries,
      bitwardenEntryCount:
        session?.provider === 'bitwarden' ? session.entries.size : this.policies.bitwardenEntryCount,
      kdbxEntryCount: session?.provider === 'kdbx' ? session.entries.size : this.policies.kdbxEntryCount
    }
  }

  private async withOperation(fn: () => Promise<void>): Promise<CredentialOperationResult> {
    try {
      await fn()
      this.onStateChanged?.()
      return { ok: true }
    } catch (error) {
      const safe = toCredentialError(error)
      return { ok: false, code: safe.code, message: safe.message }
    }
  }

  async setupLocal(
    masterPassword: string,
    opts: { idleTimeoutMinutes?: number; enableKeychainUnlock?: boolean } = {}
  ): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      const epoch = this.advanceEpoch()
      const idleTimeoutMs =
        opts.idleTimeoutMinutes !== undefined ? idleTimeoutMinutesToMs(opts.idleTimeoutMinutes) : this.policies.idleTimeoutMs
      let unlocked: UnlockedLocalVault | undefined
      let committed = false
      try {
        unlocked = await this.localProvider.setup(masterPassword, {
          enableKeychainUnlock: opts.enableKeychainUnlock,
          guard: () => this.requireEpoch(epoch)
        })
        this.requireEpoch(epoch)
        if (this.session) this.lock('provider_switch')
        this.policies = { ...this.policies, idleTimeoutMs }
        this.savePolicies()
        this.activateSession('local', unlocked.entries, unlocked.dek)
        committed = true
        this.audit.record({ action: 'unlock', provider: 'local', decision: 'ok' })
      } finally {
        if (!committed && unlocked) {
          unlocked.dek.fill(0)
          zeroizeEntries(unlocked.entries)
        }
      }
    })
  }

  async unlockLocal(input: { masterPassword?: string; useKeychain?: boolean }): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      const epoch = this.advanceEpoch()
      let unlocked: UnlockedLocalVault | undefined
      let committed = false
      try {
        unlocked = input.useKeychain
          ? await this.localProvider.unlockWithKeychain()
          : await this.localProvider.unlockWithPassword(input.masterPassword ?? '')
        this.requireEpoch(epoch)
        if (this.session) this.lock('provider_switch')
        this.activateSession('local', unlocked.entries, unlocked.dek)
        committed = true
        this.audit.record({ action: 'unlock', provider: 'local', decision: 'ok' })
      } finally {
        if (!committed && unlocked) {
          unlocked.dek.fill(0)
          zeroizeEntries(unlocked.entries)
        }
      }
    })
  }

  async configureBitwarden(input: {
    serverUrl: string
    email: string
    clientId: string
    clientSecret: string
  }): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      const epoch = this.advanceEpoch()
      await this.bitwardenProvider.configure(input, () => this.requireEpoch(epoch))
      this.requireEpoch(epoch)
      this.audit.record({ action: 'provider_configure', provider: 'bitwarden', decision: 'ok' })
    })
  }

  async clearBitwarden(): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      if (this.session?.provider === 'bitwarden') this.lock('provider_switch')
      const epoch = this.advanceEpoch()
      await this.bitwardenProvider.clear()
      this.requireEpoch(epoch)
      this.policies = { ...this.policies, bitwardenScopes: {}, bitwardenEntryCount: 0 }
      this.savePolicies()
      this.audit.record({ action: 'provider_configure', provider: 'bitwarden', decision: 'ok' })
    })
  }

  async unlockBitwarden(masterPassword: string): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      const epoch = this.advanceEpoch()
      let entries: DecryptedCredentialEntry[] | undefined
      let committed = false
      try {
        const result = await this.bitwardenProvider.unlockAndSync(masterPassword, () => this.requireEpoch(epoch))
        entries = result.entries
        this.requireEpoch(epoch)
        if (this.session) this.lock('provider_switch')
        this.policies = { ...this.policies, bitwardenEntryCount: entries.length }
        this.savePolicies()
        this.activateSession('bitwarden', entries)
        committed = true
        this.audit.record({ action: 'unlock', provider: 'bitwarden', decision: 'ok' })
      } finally {
        if (!committed) zeroizeEntries(entries ?? [])
      }
    })
  }

  async configureKdbx(input: { databasePath: string; keyFilePath?: string }): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      const existing = this.kdbxProvider.getConfigForMainProcess()
      const databasePath = typeof input.databasePath === 'string' ? input.databasePath.trim() : ''
      const keyFilePath =
        typeof input.keyFilePath === 'string' && input.keyFilePath.trim() ? input.keyFilePath.trim() : undefined
      const sameDatabase = existing !== undefined && existing.databasePath === databasePath
      const sameKeyFile = existing?.keyFilePath === keyFilePath
      if (!sameDatabase && this.session?.provider === 'kdbx') this.lock('provider_switch')
      const epoch = sameDatabase && sameKeyFile ? this.operationEpoch : this.advanceEpoch()
      await this.kdbxProvider.configure(input)
      this.requireEpoch(epoch)
      if (
        !sameDatabase &&
        (this.policies.kdbxEntryCount > 0 || Object.keys(this.policies.kdbxScopes).length > 0)
      ) {
        this.policies = { ...this.policies, kdbxScopes: {}, kdbxEntryCount: 0 }
        this.savePolicies()
      }
      this.audit.record({ action: 'provider_configure', provider: 'kdbx', decision: 'ok' })
    })
  }

  async selectKdbxDatabase(databasePath: string): Promise<CredentialOperationResult> {
    const existing = this.kdbxProvider.getConfigForMainProcess()
    const sameDatabase = existing !== undefined && existing.databasePath === databasePath?.trim()
    return this.configureKdbx({
      databasePath,
      ...(sameDatabase && existing?.keyFilePath ? { keyFilePath: existing.keyFilePath } : {})
    })
  }

  async attachKdbxKeyFile(keyFilePath: string): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      const epoch = this.advanceEpoch()
      const existing = this.kdbxProvider.getConfigForMainProcess()
      if (!existing) {
        throw new CredentialVaultError('kdbx_not_configured', 'Choose a KeePass .kdbx database first.')
      }
      await this.kdbxProvider.configure({ databasePath: existing.databasePath, keyFilePath })
      this.requireEpoch(epoch)
      this.audit.record({ action: 'provider_configure', provider: 'kdbx', decision: 'ok' })
    })
  }

  async clearKdbx(): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      if (this.session?.provider === 'kdbx') this.lock('provider_switch')
      const epoch = this.advanceEpoch()
      await this.kdbxProvider.clear()
      this.requireEpoch(epoch)
      this.policies = { ...this.policies, kdbxScopes: {}, kdbxEntryCount: 0 }
      this.savePolicies()
      this.audit.record({ action: 'provider_configure', provider: 'kdbx', decision: 'ok' })
    })
  }

  async unlockKdbx(input: { masterPassword?: string }): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      const epoch = this.advanceEpoch()
      let entries: DecryptedCredentialEntry[] | undefined
      let committed = false
      try {
        entries = await this.kdbxProvider.unlock(
          input.masterPassword !== undefined ? { masterPassword: input.masterPassword } : {},
          this.now(),
          () => this.requireEpoch(epoch)
        )
        this.requireEpoch(epoch)
        if (this.session) this.lock('provider_switch')
        this.policies = { ...this.policies, kdbxEntryCount: entries.length }
        this.savePolicies()
        this.activateSession('kdbx', entries)
        committed = true
        this.audit.record({ action: 'unlock', provider: 'kdbx', decision: 'ok' })
      } finally {
        if (!committed) zeroizeEntries(entries ?? [])
      }
    })
  }

  async setIdleTimeout(idleTimeoutMinutes: number): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      const idleTimeoutMs = idleTimeoutMinutesToMs(idleTimeoutMinutes)
      this.policies = { ...this.policies, idleTimeoutMs }
      this.savePolicies()
      if (this.session) this.touchIdleTimer()
    })
  }

  async setKeychainUnlock(enabled: boolean): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      const session = this.requireSession('local')
      if (!session.dek) throw new CredentialVaultError('vault_locked', 'Unlock the local vault first.')
      const epoch = this.operationEpoch
      await this.localProvider.setKeychainUnlock(enabled, session.dek, () => this.requireEpoch(epoch))
      this.requireEpoch(epoch)
      this.touchIdleTimer()
    })
  }

  async upsertLocalEntry(input: CredentialEntryInput): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      const session = this.requireSession('local')
      if (!session.dek) throw new CredentialVaultError('vault_locked', 'Unlock the local vault first.')
      const epoch = this.operationEpoch
      const existing = [...session.entries.values()]
      const { entry, entries } = await this.localProvider.upsertEntry(session.dek, input, existing)
      try {
        this.requireEpoch(epoch)
      } catch (error) {
        zeroizeEntry(entry)
        throw error
      }
      const replaced = session.entries.get(entry.id)
      session.entries = new Map(entries.map((item) => [item.id, item]))
      if (replaced && replaced !== entry) zeroizeEntry(replaced)
      this.touchIdleTimer()
      this.audit.record({
        action: 'entry_upsert',
        provider: 'local',
        entryId: entry.id,
        entryName: entry.name,
        decision: 'ok'
      })
    })
  }

  async deleteLocalEntry(entryId: string): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      const session = this.requireSession('local')
      if (!session.dek) throw new CredentialVaultError('vault_locked', 'Unlock the local vault first.')
      const epoch = this.operationEpoch
      await this.localProvider.deleteEntry(session.dek, entryId, [...session.entries.values()])
      this.requireEpoch(epoch)
      const removed = session.entries.get(entryId)
      session.entries.delete(entryId)
      zeroizeEntry(removed)
      this.touchIdleTimer()
      this.audit.record({
        action: 'entry_delete',
        provider: 'local',
        entryId,
        ...(removed ? { entryName: removed.name } : {}),
        decision: 'ok'
      })
    })
  }

  async updateEntryScope(update: CredentialScopeUpdateInput): Promise<CredentialOperationResult> {
    return this.withOperation(async () => {
      this.requireMutable()
      const scope = sanitizeScope(update.scope)
      if (update.provider === 'bitwarden' || update.provider === 'kdbx') {
        const domains = update.domains?.length ? normalizeDomainList(update.domains) : undefined
        const matchMode = sanitizeMatchMode(update.matchMode)
        const key = update.provider === 'bitwarden' ? 'bitwardenScopes' : 'kdbxScopes'
        this.policies = {
          ...this.policies,
          [key]: {
            ...this.policies[key],
            [update.entryId]: {
              scope,
              ...(domains ? { domains } : {}),
              matchMode
            }
          }
        }
        this.savePolicies()
        const live = this.session?.provider === update.provider ? this.session.entries.get(update.entryId) : undefined
        if (live) {
          live.scope = scope
          if (domains) live.domains = domains
          live.matchMode = matchMode
          this.touchIdleTimer()
        }
        this.audit.record({
          action: 'scope_update',
          provider: update.provider,
          entryId: update.entryId,
          decision: 'ok'
        })
        return
      }
      const session = this.requireSession('local')
      if (!session.dek) throw new CredentialVaultError('vault_locked', 'Unlock the local vault first.')
      const existing = session.entries.get(update.entryId)
      if (!existing) throw new CredentialVaultError('entry_not_found', 'Credential entry not found.')
      const epoch = this.operationEpoch
      const { entry, entries } = await this.localProvider.upsertEntry(
        session.dek,
        {
          entryId: existing.id,
          name: existing.name,
          username: existing.username,
          domains: update.domains?.length ? update.domains : existing.domains,
          matchMode: update.matchMode ?? existing.matchMode,
          ...(existing.loginUrl ? { loginUrl: existing.loginUrl } : {}),
          scope
        },
        [...session.entries.values()]
      )
      try {
        this.requireEpoch(epoch)
      } catch (error) {
        zeroizeEntry(entry)
        throw error
      }
      session.entries = new Map(entries.map((item) => [item.id, item]))
      zeroizeEntry(existing)
      this.touchIdleTimer()
      this.audit.record({
        action: 'scope_update',
        provider: 'local',
        entryId: entry.id,
        entryName: entry.name,
        decision: 'ok'
      })
    })
  }

  hasConfiguredEntries(): boolean {
    if (this.session && this.session.entries.size > 0) return true
    return (
      this.localProvider.entryCount() > 0 ||
      this.policies.bitwardenEntryCount > 0 ||
      this.policies.kdbxEntryCount > 0
    )
  }

  listPendingDecisions(): CredentialApprovalDecisionView[] {
    return this.approvals.list()
  }

  decideApproval(decisionId: string, optionId: string): Promise<CredentialDecideResult> {
    return this.approvals.decide(decisionId, optionId)
  }

  listAuditLog(limit = 50): CredentialAuditEntry[] {
    return this.audit.list(limit)
  }

  clearAuditLog(): void {
    this.audit.clear()
  }

  listScopedEntriesForCaller(caller: { botId?: string; accountId?: string; roomId?: string }): {
    locked: boolean
    entries: CredentialEntryView[]
  } {
    this.expireIfNeeded()
    if (!this.session) return { locked: true, entries: [] }
    const out: CredentialEntryView[] = []
    for (const entry of this.session.entries.values()) {
      const matchesBot = caller.botId ? entry.scope.botIds.includes(caller.botId) : entry.scope.botIds.length > 0
      if (!matchesBot) continue
      if (entry.scope.accountIds.length > 0 && (!caller.accountId || !entry.scope.accountIds.includes(caller.accountId))) {
        continue
      }
      if (entry.scope.roomIds.length > 0 && (!caller.roomId || !entry.scope.roomIds.includes(caller.roomId))) {
        continue
      }
      out.push(toEntryView(entry))
    }
    return { locked: false, entries: out }
  }

  /**
   * Destructive factory-reset / credential cleanup: locks and zeroizes all in-memory
   * secrets, cancels pending approvals, deletes local vault + Bitwarden keychain
   * secrets, removes Bitwarden/KeePass config files (never the user's `.kdbx` file),
   * and resets policies and the audit log.
   */
  async purge(): Promise<CredentialOperationResult> {
    this.activePurges += 1
    try {
      this.lock('quit')
      this.approvals.cancelAll()
      await Promise.all([this.localProvider.clearAll(), this.bitwardenProvider.clear(), this.kdbxProvider.clear()])
      this.policies = {
        version: 1,
        idleTimeoutMs: CREDENTIAL_VAULT_DEFAULT_IDLE_TIMEOUT_MS,
        bitwardenScopes: {},
        bitwardenEntryCount: 0,
        kdbxScopes: {},
        kdbxEntryCount: 0
      }
      this.savePolicies()
      this.audit.clear()
      this.onStateChanged?.()
      return { ok: true }
    } catch (error) {
      const safe = toCredentialError(error)
      this.onStateChanged?.()
      return { ok: false, code: safe.code, message: safe.message }
    } finally {
      this.activePurges -= 1
    }
  }

  async requestAutofill(request: CredentialAutofillRequest): Promise<CredentialAutofillResult> {
    const auditBase = {
      action: 'autofill' as const,
      botId: request.botId,
      accountId: request.accountId,
      ...(request.roomId ? { roomId: request.roomId } : {}),
      ...(request.callerLabel ? { callerLabel: request.callerLabel } : {})
    }
    const fail = (
      code: CredentialVaultErrorCode,
      message: string,
      decision: 'denied' | 'timeout' | 'locked' | 'out_of_scope' | 'domain_mismatch' | 'failed',
      meta: { provider?: CredentialProviderKind; entryId?: string; entryName?: string; targetOrigin?: string } = {}
    ): CredentialAutofillResult => {
      try {
        this.audit.record({ ...auditBase, ...meta, decision, errorCode: code })
      } catch {
        /* auditing must never crash autofill */
      }
      return { ok: false, code, message }
    }

    let entry: DecryptedCredentialEntry
    let target: ReturnType<typeof parseCredentialTargetUrl>
    try {
      const session = this.requireSession()
      const found = session.entries.get(request.entryId?.trim())
      if (!found) {
        return fail('entry_not_found', 'Credential entry not found in the unlocked vault.', 'denied', {
          provider: session.provider,
          entryId: request.entryId
        })
      }
      entry = found
    } catch (error) {
      const safe = toCredentialError(error)
      return fail(safe.code, safe.message, 'locked')
    }

    const entryMeta = { provider: entry.provider, entryId: entry.id, entryName: entry.name }
    try {
      target = parseCredentialTargetUrl(request.url)
    } catch (error) {
      const safe = toCredentialError(error)
      return fail(safe.code, safe.message, 'domain_mismatch', entryMeta)
    }

    const withOrigin = { ...entryMeta, targetOrigin: target.origin }
    if (!isDomainAllowed(target.hostname, entry.domains, entry.matchMode)) {
      return fail(
        'domain_not_allowed',
        `Domain "${target.hostname}" is not in this entry's allowed domains.`,
        'domain_mismatch',
        withOrigin
      )
    }
    if (!isEntryScopeAllowed(entry.scope, request)) {
      return fail(
        'scope_denied',
        'This bot, account, or room is not authorized to use the requested credential entry.',
        'out_of_scope',
        withOrigin
      )
    }

    const submit = request.submit === true
    const resolution = await this.approvals.requestApproval({
      callerLabel: request.callerLabel?.trim() || 'BotArk Agent',
      botId: request.botId,
      accountId: request.accountId,
      ...(request.roomId ? { roomId: request.roomId } : {}),
      entryId: entry.id,
      entryName: entry.name,
      username: entry.username,
      targetOrigin: target.origin,
      targetDomain: target.hostname,
      submit
    })
    if (resolution === 'timeout') {
      return fail('approval_timeout', 'Credential approval timed out and was automatically denied.', 'timeout', withOrigin)
    }
    if (resolution !== 'approved') {
      return fail('approval_denied', 'The user denied or revoked this credential request.', 'denied', withOrigin)
    }

    // Re-validate session, entry, scope, and domain AFTER approval resolves (fail closed on mid-approval lock/change).
    let liveEntry: DecryptedCredentialEntry
    try {
      const session = this.requireSession(entry.provider)
      const current = session.entries.get(entry.id)
      if (!current) {
        return fail('entry_not_found', 'Credential entry was removed before autofill.', 'denied', withOrigin)
      }
      if (
        !isEntryScopeAllowed(current.scope, request) ||
        !isDomainAllowed(target.hostname, current.domains, current.matchMode)
      ) {
        return fail('scope_denied', 'Entry scope changed before autofill could run.', 'out_of_scope', withOrigin)
      }
      liveEntry = current
    } catch (error) {
      const safe = toCredentialError(error)
      return fail(safe.code, safe.message, 'locked', withOrigin)
    }

    try {
      const contents = await this.resolveTarget({
        botId: request.botId,
        accountId: request.accountId,
        url: target.url.toString()
      })
      // Check once more after any navigation wait in case the vault locked while loading.
      this.requireSession(liveEntry.provider)
      const result = await autofillIntoWebContents(contents, {
        username: liveEntry.username,
        password: liveEntry.password,
        allowedDomains: liveEntry.domains,
        matchMode: liveEntry.matchMode,
        submit
      })
      this.touchIdleTimer()
      this.audit.record({ ...auditBase, ...entryMeta, targetOrigin: result.origin, decision: 'approved' })
      this.onStateChanged?.()
      this.onOpenWebSession?.({ botId: request.botId, url: contents!.getURL() })
      return {
        ok: true,
        entryId: liveEntry.id,
        targetOrigin: result.origin,
        filled: result.filled,
        submitted: result.submitted
      }
    } catch (error) {
      const safe = toCredentialError(error)
      const decision =
        safe.code === 'origin_mismatch'
          ? 'domain_mismatch'
          : safe.code === 'vault_locked'
            ? 'locked'
            : 'failed'
      return fail(safe.code, safe.message, decision, withOrigin)
    }
  }

  /** Test-only introspection hooks (never exposed via IPC). */
  debugUnlockedEntryForTest(entryId: string): DecryptedCredentialEntry | undefined {
    return this.session?.entries.get(entryId)
  }

  debugFirstEntryBufferForTest(): Buffer | undefined {
    return this.session?.entries.values().next().value?.password
  }
}
