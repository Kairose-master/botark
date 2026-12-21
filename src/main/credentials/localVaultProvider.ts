import { createCipheriv, createDecipheriv, pbkdf2, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type {
  CredentialDomainMatchMode,
  CredentialEntryInput,
  CredentialEntryScope,
  CredentialProviderKind
} from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import {
  deleteVaultSecret,
  getVaultSecret,
  isVaultEncryptionAvailable,
  setVaultSecret
} from '../securityVault'
import { domainFromLoginUrl, normalizeDomainList } from './domainPolicy'
import { CredentialVaultError } from './errors'

export const LOCAL_VAULT_FILE = 'botark-credential-vault.json'
export const LOCAL_DEK_KEYCHAIN_KEY = 'internal.credentials.local-dek'
export const LOCAL_VAULT_PBKDF2_ITERATIONS = 600_000
export const LOCAL_MIN_MASTER_PASSWORD_CHARS = 8

const DEK_WRAP_AAD = 'botark-local-dek-v1'
const ENTRY_AAD_PREFIX = 'botark-local-entry-v1:'
const MAX_LOCAL_ENTRIES = 500
const MAX_PASSWORD_BYTES = 16 * 1024

export interface KeychainSecretAdapter {
  isAvailable(): Promise<boolean>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface DecryptedCredentialEntry {
  id: string
  provider: CredentialProviderKind
  name: string
  username: string
  domains: string[]
  matchMode: CredentialDomainMatchMode
  loginUrl?: string
  hasTotp: boolean
  scope: CredentialEntryScope
  /** Mutable plaintext buffer owned by the main-process broker; zeroized on lock/expiry/quit. */
  password: Buffer
  totp?: Buffer
  readOnly: boolean
  updatedAtMs: number
}

export interface UnlockedLocalVault {
  dek: Buffer
  entries: DecryptedCredentialEntry[]
}

interface EncryptedBox {
  iv: string
  tag: string
  ciphertext: string
}

interface StoredLocalEntry {
  id: string
  box: EncryptedBox
  updatedAtMs: number
}

interface LocalVaultDiskFormat {
  version: 1
  kdf: {
    algorithm: 'pbkdf2-sha256'
    iterations: number
    salt: string
  }
  wrappedDek: EncryptedBox
  keychainWrapped: boolean
  entries: StoredLocalEntry[]
}

interface LocalEntryPayload {
  name: string
  username: string
  password: string
  totp?: string
  domains: string[]
  matchMode: CredentialDomainMatchMode
  loginUrl?: string
  scope: CredentialEntryScope
}

export const defaultKeychainAdapter: KeychainSecretAdapter = {
  isAvailable: () => isVaultEncryptionAvailable(),
  get: (key) => getVaultSecret(key),
  set: async (key, value) => {
    const res = await setVaultSecret(key, value)
    if (!res.ok || !res.encrypted) {
      throw new CredentialVaultError('keychain_unavailable', 'OS keychain encryption is unavailable.')
    }
  },
  delete: (key) => deleteVaultSecret(key)
}

export function defaultLocalVaultPath(): string {
  return join(app.getPath('userData'), LOCAL_VAULT_FILE)
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function isBox(raw: unknown): raw is EncryptedBox {
  return (
    isRecord(raw) &&
    typeof raw['iv'] === 'string' &&
    typeof raw['tag'] === 'string' &&
    typeof raw['ciphertext'] === 'string'
  )
}

function isDiskFormat(raw: unknown): raw is LocalVaultDiskFormat {
  if (!isRecord(raw) || raw['version'] !== 1) return false
  const kdf = raw['kdf']
  if (
    !isRecord(kdf) ||
    kdf['algorithm'] !== 'pbkdf2-sha256' ||
    typeof kdf['iterations'] !== 'number' ||
    !Number.isInteger(kdf['iterations']) ||
    (kdf['iterations'] as number) < 1_000 ||
    (kdf['iterations'] as number) > 10_000_000 ||
    typeof kdf['salt'] !== 'string'
  ) {
    return false
  }
  if (!isBox(raw['wrappedDek']) || !Array.isArray(raw['entries'])) return false
  return raw['entries'].every(
    (entry: unknown) =>
      isRecord(entry) &&
      typeof entry['id'] === 'string' &&
      typeof entry['updatedAtMs'] === 'number' &&
      isBox(entry['box'])
  )
}

function pbkdf2Async(password: Buffer, salt: Buffer, iterations: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2(password, salt, iterations, 32, 'sha256', (err, derived) => {
      if (err) reject(err)
      else resolve(derived)
    })
  })
}

function encryptBox(plaintext: Buffer, key: Buffer, aad: string): EncryptedBox {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64')
  }
}

function decryptBox(box: EncryptedBox, key: Buffer, aad: string): Buffer {
  const iv = Buffer.from(box.iv, 'base64')
  const tag = Buffer.from(box.tag, 'base64')
  const ciphertext = Buffer.from(box.ciphertext, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function validateMasterPassword(masterPassword: unknown): string {
  if (typeof masterPassword !== 'string' || masterPassword.length < LOCAL_MIN_MASTER_PASSWORD_CHARS) {
    throw new CredentialVaultError(
      'weak_master_password',
      `Master password must be at least ${LOCAL_MIN_MASTER_PASSWORD_CHARS} characters.`
    )
  }
  if (masterPassword.length > 512) {
    throw new CredentialVaultError('invalid_master_password', 'Master password is too long.')
  }
  return masterPassword
}

export function sanitizeScope(raw: unknown): CredentialEntryScope {
  const rec = isRecord(raw) ? raw : {}
  const cleanList = (value: unknown, max: number): string[] => {
    if (!Array.isArray(value)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of value) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || trimmed.length > 160 || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
      if (out.length >= max) break
    }
    return out
  }
  return {
    botIds: cleanList(rec['botIds'], 200),
    accountIds: cleanList(rec['accountIds'], 200),
    roomIds: cleanList(rec['roomIds'], 200)
  }
}

export function sanitizeMatchMode(raw: unknown): CredentialDomainMatchMode {
  return raw === 'etld1' ? 'etld1' : 'exact'
}

function cleanDisplayText(raw: unknown, field: string, maxChars: number, required: boolean): string {
  if (typeof raw !== 'string') {
    if (required) throw new CredentialVaultError('invalid_request', `${field} is required.`)
    return ''
  }
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '').trim()
  if (required && !cleaned) throw new CredentialVaultError('invalid_request', `${field} is required.`)
  return cleaned.slice(0, maxChars)
}

export function buildLocalEntryPayload(input: CredentialEntryInput, existing?: LocalEntryPayload): LocalEntryPayload {
  const name = cleanDisplayText(input.name, 'Entry name', 160, true)
  const username = cleanDisplayText(input.username, 'Username', 320, false)
  const loginUrl = input.loginUrl?.trim() ? input.loginUrl.trim().slice(0, 2048) : undefined
  const domains = input.domains.length
    ? normalizeDomainList(input.domains)
    : (() => {
        const inferred = domainFromLoginUrl(loginUrl)
        if (!inferred) throw new CredentialVaultError('invalid_domain', 'At least one allowed website domain is required.')
        return [inferred]
      })()
  const matchMode = sanitizeMatchMode(input.matchMode)
  const scope = sanitizeScope(input.scope)

  let password = input.password
  if (password === undefined && existing) password = existing.password
  if (typeof password !== 'string' || password.length === 0) {
    throw new CredentialVaultError('invalid_request', 'A non-empty password is required.')
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new CredentialVaultError('invalid_request', 'Password exceeds the 16 KiB limit.')
  }

  return {
    name,
    username,
    password,
    ...(existing?.totp ? { totp: existing.totp } : {}),
    domains,
    matchMode,
    ...(loginUrl ? { loginUrl } : {}),
    scope
  }
}

function toDecryptedEntry(id: string, payload: LocalEntryPayload, updatedAtMs: number): DecryptedCredentialEntry {
  return {
    id,
    provider: 'local',
    name: payload.name,
    username: payload.username,
    domains: [...payload.domains],
    matchMode: payload.matchMode,
    ...(payload.loginUrl ? { loginUrl: payload.loginUrl } : {}),
    hasTotp: Boolean(payload.totp),
    scope: sanitizeScope(payload.scope),
    password: Buffer.from(payload.password, 'utf8'),
    ...(payload.totp ? { totp: Buffer.from(payload.totp, 'utf8') } : {}),
    readOnly: false,
    updatedAtMs
  }
}

export function zeroizeEntry(entry: DecryptedCredentialEntry | undefined): void {
  if (!entry) return
  entry.password.fill(0)
  entry.totp?.fill(0)
}

export function zeroizeEntries(entries: Iterable<DecryptedCredentialEntry>): void {
  for (const entry of entries) zeroizeEntry(entry)
}

export class LocalVaultProvider {
  private readonly filePath: string
  private readonly keychain: KeychainSecretAdapter
  private readonly pbkdf2Iterations: number

  constructor(opts: {
    filePath?: string
    keychain?: KeychainSecretAdapter
    pbkdf2Iterations?: number
  } = {}) {
    this.filePath = opts.filePath ?? defaultLocalVaultPath()
    this.keychain = opts.keychain ?? defaultKeychainAdapter
    this.pbkdf2Iterations = Math.max(1_000, opts.pbkdf2Iterations ?? LOCAL_VAULT_PBKDF2_ITERATIONS)
  }

  isConfigured(): boolean {
    if (!existsSync(this.filePath)) return false
    const disk = this.readDisk()
    return disk !== undefined
  }

  entryCount(): number {
    return this.readDisk()?.entries.length ?? 0
  }

  private readDisk(): LocalVaultDiskFormat | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readJsonFile<unknown>(this.filePath, null, (value) => value === null || isRecord(value))
    return isDiskFormat(raw) ? raw : undefined
  }

  private writeDisk(disk: LocalVaultDiskFormat): void {
    writeJsonAtomic(this.filePath, disk, 0o600)
  }

  async hasKeychainUnlock(): Promise<boolean> {
    const disk = this.readDisk()
    if (!disk?.keychainWrapped) return false
    return Boolean(await this.keychain.get(LOCAL_DEK_KEYCHAIN_KEY))
  }

  async setup(
    masterPassword: string,
    opts: { enableKeychainUnlock?: boolean; guard?: () => void } = {}
  ): Promise<UnlockedLocalVault> {
    validateMasterPassword(masterPassword)
    if (this.isConfigured()) {
      throw new CredentialVaultError('invalid_request', 'The local vault is already configured.')
    }
    const enableKeychain = opts.enableKeychainUnlock === true
    if (enableKeychain && !(await this.keychain.isAvailable())) {
      throw new CredentialVaultError(
        'keychain_unavailable',
        'OS keychain encryption is unavailable; refusing to enable keychain unlock.'
      )
    }
    opts.guard?.()

    const dek = randomBytes(32)
    const passwordBuf = Buffer.from(masterPassword, 'utf8')
    let kek: Buffer | undefined
    try {
      const salt = randomBytes(16)
      kek = await pbkdf2Async(passwordBuf, salt, this.pbkdf2Iterations)
      opts.guard?.()
      const wrappedDek = encryptBox(dek, kek, DEK_WRAP_AAD)
      const disk: LocalVaultDiskFormat = {
        version: 1,
        kdf: { algorithm: 'pbkdf2-sha256', iterations: this.pbkdf2Iterations, salt: salt.toString('base64') },
        wrappedDek,
        keychainWrapped: false,
        entries: []
      }
      if (enableKeychain) {
        await this.keychain.set(LOCAL_DEK_KEYCHAIN_KEY, dek.toString('base64'))
        disk.keychainWrapped = true
      }
      opts.guard?.()
      this.writeDisk(disk)
      return { dek: Buffer.from(dek), entries: [] }
    } catch (error) {
      dek.fill(0)
      throw error
    } finally {
      passwordBuf.fill(0)
      kek?.fill(0)
    }
  }

  async unlockWithPassword(masterPassword: string): Promise<UnlockedLocalVault> {
    const disk = this.readDisk()
    if (!disk) throw new CredentialVaultError('vault_unconfigured', 'Set up the local vault first.')
    if (typeof masterPassword !== 'string' || !masterPassword) {
      throw new CredentialVaultError('invalid_master_password', 'Master password is required.')
    }
    const passwordBuf = Buffer.from(masterPassword, 'utf8')
    let kek: Buffer | undefined
    let dek: Buffer | undefined
    try {
      kek = await pbkdf2Async(passwordBuf, Buffer.from(disk.kdf.salt, 'base64'), disk.kdf.iterations)
      dek = decryptBox(disk.wrappedDek, kek, DEK_WRAP_AAD)
    } catch {
      throw new CredentialVaultError('invalid_master_password', 'Incorrect master password.')
    } finally {
      passwordBuf.fill(0)
      kek?.fill(0)
    }
    try {
      const entries = this.decryptEntries(disk, dek)
      return { dek, entries }
    } catch (error) {
      dek.fill(0)
      throw error
    }
  }

  async unlockWithKeychain(): Promise<UnlockedLocalVault> {
    const disk = this.readDisk()
    if (!disk) throw new CredentialVaultError('vault_unconfigured', 'Set up the local vault first.')
    if (!disk.keychainWrapped || !(await this.keychain.isAvailable())) {
      throw new CredentialVaultError('keychain_unavailable', 'OS keychain unlock is unavailable.')
    }
    const encoded = await this.keychain.get(LOCAL_DEK_KEYCHAIN_KEY)
    if (!encoded) {
      throw new CredentialVaultError('keychain_unavailable', 'No keychain-wrapped vault key was found.')
    }
    const dek = Buffer.from(encoded, 'base64')
    if (dek.length !== 32) {
      dek.fill(0)
      throw new CredentialVaultError('keychain_unavailable', 'Stored keychain vault key is invalid.')
    }
    try {
      const entries = this.decryptEntries(disk, dek)
      return { dek, entries }
    } catch (error) {
      dek.fill(0)
      throw error
    }
  }

  private decryptEntries(disk: LocalVaultDiskFormat, dek: Buffer): DecryptedCredentialEntry[] {
    const out: DecryptedCredentialEntry[] = []
    try {
      for (const stored of disk.entries) {
        const plain = decryptBox(stored.box, dek, `${ENTRY_AAD_PREFIX}${stored.id}`)
        let parsed: unknown
        try {
          parsed = JSON.parse(plain.toString('utf8'))
        } finally {
          plain.fill(0)
        }
        if (!isRecord(parsed) || typeof parsed['password'] !== 'string') {
          throw new CredentialVaultError('invalid_master_password', 'Vault entry could not be decrypted.')
        }
        const payload = buildLocalEntryPayload({
          name: typeof parsed['name'] === 'string' ? parsed['name'] : '',
          username: typeof parsed['username'] === 'string' ? parsed['username'] : '',
          password: parsed['password'],
          domains: Array.isArray(parsed['domains']) ? (parsed['domains'] as string[]) : [],
          matchMode: sanitizeMatchMode(parsed['matchMode']),
          loginUrl: typeof parsed['loginUrl'] === 'string' ? parsed['loginUrl'] : undefined,
          scope: sanitizeScope(parsed['scope'])
        })
        if (typeof parsed['totp'] === 'string' && parsed['totp']) payload.totp = parsed['totp']
        out.push(toDecryptedEntry(stored.id, payload, stored.updatedAtMs))
      }
      return out
    } catch (error) {
      zeroizeEntries(out)
      throw error
    }
  }

  private decryptStoredEntry(stored: StoredLocalEntry, dek: Buffer): LocalEntryPayload {
    const plain = decryptBox(stored.box, dek, `${ENTRY_AAD_PREFIX}${stored.id}`)
    try {
      return JSON.parse(plain.toString('utf8')) as LocalEntryPayload
    } finally {
      plain.fill(0)
    }
  }

  async saveEntries(dek: Buffer, entries: readonly DecryptedCredentialEntry[]): Promise<void> {
    const disk = this.readDisk()
    if (!disk) throw new CredentialVaultError('vault_unconfigured', 'Set up the local vault first.')
    if (dek.length !== 32) throw new CredentialVaultError('invalid_request', 'Invalid vault key.')
    if (entries.length > MAX_LOCAL_ENTRIES) {
      throw new CredentialVaultError('invalid_request', `Local vault is limited to ${MAX_LOCAL_ENTRIES} entries.`)
    }
    const storedEntries: StoredLocalEntry[] = entries.map((entry) => {
      const payload: LocalEntryPayload = {
        name: entry.name,
        username: entry.username,
        password: entry.password.toString('utf8'),
        ...(entry.totp ? { totp: entry.totp.toString('utf8') } : {}),
        domains: normalizeDomainList(entry.domains),
        matchMode: sanitizeMatchMode(entry.matchMode),
        ...(entry.loginUrl ? { loginUrl: entry.loginUrl } : {}),
        scope: sanitizeScope(entry.scope)
      }
      const plain = Buffer.from(JSON.stringify(payload), 'utf8')
      try {
        return {
          id: entry.id,
          box: encryptBox(plain, dek, `${ENTRY_AAD_PREFIX}${entry.id}`),
          updatedAtMs: entry.updatedAtMs
        }
      } finally {
        plain.fill(0)
      }
    })
    this.writeDisk({ ...disk, entries: storedEntries })
  }

  async upsertEntry(
    dek: Buffer,
    input: CredentialEntryInput,
    existingEntries: readonly DecryptedCredentialEntry[]
  ): Promise<{ entry: DecryptedCredentialEntry; entries: DecryptedCredentialEntry[] }> {
    const disk = this.readDisk()
    if (!disk) throw new CredentialVaultError('vault_unconfigured', 'Set up the local vault first.')
    const now = Date.now()
    const id = input.entryId?.trim() || `local:${randomUUID()}`
    const currentIndex = existingEntries.findIndex((entry) => entry.id === id)
    const currentStored = disk.entries.find((item) => item.id === id)
    const existingPayload =
      input.password === undefined && currentStored ? this.decryptStoredEntry(currentStored, dek) : undefined
    if (input.password === undefined && currentIndex < 0 && !currentStored) {
      throw new CredentialVaultError('entry_not_found', 'Credential entry not found.')
    }
    const payload = buildLocalEntryPayload(input, existingPayload)
    const nextEntry = toDecryptedEntry(id, payload, now)
    const nextEntries = [...existingEntries]
    if (currentIndex >= 0) nextEntries[currentIndex] = nextEntry
    else nextEntries.push(nextEntry)

    try {
      await this.saveEntries(dek, nextEntries)
    } catch (error) {
      zeroizeEntry(nextEntry)
      throw error
    }
    return { entry: nextEntry, entries: nextEntries }
  }

  async deleteEntry(dek: Buffer, entryId: string, existingEntries: readonly DecryptedCredentialEntry[]): Promise<void> {
    const disk = this.readDisk()
    if (!disk) throw new CredentialVaultError('vault_unconfigured', 'Set up the local vault first.')
    if (dek.length !== 32) throw new CredentialVaultError('invalid_request', 'Invalid vault key.')
    if (!existingEntries.some((entry) => entry.id === entryId)) {
      throw new CredentialVaultError('entry_not_found', 'Credential entry not found.')
    }
    this.writeDisk({ ...disk, entries: disk.entries.filter((item) => item.id !== entryId) })
  }

  async setKeychainUnlock(enabled: boolean, dek: Buffer, guard?: () => void): Promise<void> {
    const disk = this.readDisk()
    if (!disk) throw new CredentialVaultError('vault_unconfigured', 'Set up the local vault first.')
    if (enabled) {
      if (!(await this.keychain.isAvailable())) {
        throw new CredentialVaultError('keychain_unavailable', 'OS keychain encryption is unavailable.')
      }
      guard?.()
      await this.keychain.set(LOCAL_DEK_KEYCHAIN_KEY, dek.toString('base64'))
      guard?.()
      this.writeDisk({ ...disk, keychainWrapped: true })
    } else {
      await this.keychain.delete(LOCAL_DEK_KEYCHAIN_KEY)
      guard?.()
      this.writeDisk({ ...disk, keychainWrapped: false })
    }
  }

  async clearAll(): Promise<void> {
    await this.keychain.delete(LOCAL_DEK_KEYCHAIN_KEY).catch(() => undefined)
    if (existsSync(this.filePath)) rmSync(this.filePath, { force: true })
  }
}
