import { createDecipheriv, createHash, createHmac, pbkdf2, pbkdf2Sync, randomUUID, timingSafeEqual } from 'node:crypto'
import { rmSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { BitwardenConnectionView } from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { deriveArgon2Key, type Argon2Backend } from './argon2Kdf'
import { domainFromLoginUrl } from './domainPolicy'
import { CredentialVaultError } from './errors'
import {
  defaultKeychainAdapter,
  zeroizeEntries,
  type DecryptedCredentialEntry,
  type KeychainSecretAdapter
} from './localVaultProvider'

export const BITWARDEN_CONFIG_FILE = 'botark-credential-bitwarden.json'
export const BITWARDEN_CLIENT_SECRET_KEY = 'internal.credentials.bitwarden.client-secret'
const BITWARDEN_REQUEST_TIMEOUT_MS = 15_000
const MAX_SYNC_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_CIPHERS = 2_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface StoredBitwardenConfig {
  version: 1
  serverUrl: string
  email: string
  clientId: string
  deviceIdentifier?: string
  lastSyncedAtMs?: number
}

export interface BitwardenUnlockResult {
  entries: DecryptedCredentialEntry[]
  skippedCount: number
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function asString(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

function pickString(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(rec[key])
    if (value) return value
  }
  return undefined
}

function pickNumber(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

export function normalizeBitwardenServerUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1024) {
    throw new CredentialVaultError('invalid_url', 'Enter your Bitwarden or Vaultwarden HTTPS server URL.')
  }
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new CredentialVaultError('invalid_url', 'Enter a valid Bitwarden or Vaultwarden server URL.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CredentialVaultError('invalid_url', 'Server URL must not contain credentials, query parameters, or fragments.')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const isLoopback = host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new CredentialVaultError('invalid_url', 'Bitwarden / Vaultwarden server URL must use HTTPS.')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path === '/' ? '' : path}`
}

function pbkdf2Async(password: Buffer, salt: Buffer, iterations: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2(password, salt, iterations, 32, 'sha256', (err, derived) => {
      if (err) reject(err)
      else resolve(derived)
    })
  })
}

/** Bitwarden `MasterKey::derive`: PBKDF2-HMAC-SHA256(password, lowercase(trim(email)), iterations, 32). */
export async function deriveBitwardenMasterKey(
  masterPassword: string,
  email: string,
  iterations: number
): Promise<Buffer> {
  const passwordBuf = Buffer.from(masterPassword, 'utf8')
  const saltBuf = Buffer.from(email.trim().toLowerCase(), 'utf8')
  try {
    return await pbkdf2Async(passwordBuf, saltBuf, iterations)
  } finally {
    passwordBuf.fill(0)
    saltBuf.fill(0)
  }
}

export interface BitwardenKdfConfig {
  /** 0 = PBKDF2-SHA256, 1 = Argon2id v1.3. */
  kdfType: number
  iterations: number
  /** Argon2id memory cost in MiB (`kdfMemory` in `/api/sync`). */
  memoryMiB?: number
  parallelism?: number
}

/**
 * Derives Bitwarden's 32-byte master key for both PBKDF2 (`kdf=0`) and Argon2id (`kdf=1`).
 * Matches `bitwarden/sdk-internal` `KdfDerivedKeyMaterial::derive_kdf_key`: for Argon2id,
 * the salt is `SHA-256(lowercase(trim(email)))` and memory is converted from MiB to KiB.
 */
export async function deriveBitwardenMasterKeyWithKdf(
  masterPassword: string,
  email: string,
  kdf: BitwardenKdfConfig,
  opts: { backend?: Argon2Backend } = {}
): Promise<Buffer> {
  if (kdf.kdfType === 0) {
    if (!Number.isInteger(kdf.iterations) || kdf.iterations < 5_000 || kdf.iterations > 10_000_000) {
      throw new CredentialVaultError('kdf_out_of_range', 'Bitwarden KDF iteration count is out of range.')
    }
    return deriveBitwardenMasterKey(masterPassword, email, kdf.iterations)
  }
  if (kdf.kdfType !== 1) {
    throw new CredentialVaultError('bitwarden_sync_failed', `Unsupported Bitwarden KDF type (${String(kdf.kdfType)}).`)
  }
  const passwordBuf = Buffer.from(masterPassword, 'utf8')
  const emailBuf = Buffer.from(email.trim().toLowerCase(), 'utf8')
  const saltSha = createHash('sha256').update(emailBuf).digest()
  try {
    return await deriveArgon2Key({
      variant: 'argon2id',
      password: passwordBuf,
      salt: saltSha,
      iterations: kdf.iterations,
      memoryKiB: typeof kdf.memoryMiB === 'number' && Number.isInteger(kdf.memoryMiB) ? kdf.memoryMiB * 1024 : NaN,
      parallelism: kdf.parallelism ?? NaN,
      tagLength: 32,
      ...(opts.backend ? { backend: opts.backend } : {})
    })
  } finally {
    passwordBuf.fill(0)
    emailBuf.fill(0)
    saltSha.fill(0)
  }
}

/** Bitwarden `MasterKey::derive_master_key_hash(ServerAuthorization)`: base64(PBKDF2-SHA256(masterKey, password, 1, 32)). */
export function deriveBitwardenMasterPasswordHash(masterKey: Buffer, masterPassword: string): string {
  const passwordBuf = Buffer.from(masterPassword, 'utf8')
  let hash: Buffer | undefined
  try {
    hash = pbkdf2Sync(masterKey, passwordBuf, 1, 32, 'sha256')
    return hash.toString('base64')
  } finally {
    passwordBuf.fill(0)
    hash?.fill(0)
  }
}

/**
 * RFC 5869 HKDF-Expand ONLY (no HKDF-Extract), matching `bitwarden/sdk-internal`
 * `crates/bitwarden-crypto/src/util.rs::hkdf_expand`: the 32-byte KDF master key is
 * passed directly as the HMAC-SHA256 PRK.
 */
export function hkdfExpandSha256(prk: Buffer, info: string, length: number): Buffer {
  if (prk.length < 32) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'HKDF PRK must be at least 32 bytes.')
  }
  if (!Number.isInteger(length) || length <= 0 || length > 255 * 32) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Invalid HKDF output length.')
  }
  const infoBytes = Buffer.from(info, 'utf8')
  const blocks = Math.ceil(length / 32)
  const out = Buffer.allocUnsafe(blocks * 32)
  let previous: Buffer | undefined
  try {
    for (let i = 1; i <= blocks; i++) {
      const hmac = createHmac('sha256', prk)
      if (previous) hmac.update(previous)
      hmac.update(infoBytes)
      hmac.update(Buffer.from([i]))
      const block = hmac.digest()
      block.copy(out, (i - 1) * 32)
      previous?.fill(0)
      previous = block
    }
    return Buffer.from(out.subarray(0, length))
  } finally {
    previous?.fill(0)
    out.fill(0)
    infoBytes.fill(0)
  }
}

/** Bitwarden `stretch_key`: HKDF-Expand(masterKey, "enc", 32) and HKDF-Expand(masterKey, "mac", 32). */
export function stretchBitwardenMasterKey(masterKey: Buffer): { encKey: Buffer; macKey: Buffer } {
  return {
    encKey: hkdfExpandSha256(masterKey, 'enc', 32),
    macKey: hkdfExpandSha256(masterKey, 'mac', 32)
  }
}

/**
 * Decrypts a Bitwarden `2.<iv>|<ct>|<mac>` (AES-256-CBC + HMAC-SHA256) CipherString.
 * Verifies the HMAC in constant time BEFORE attempting decryption.
 */
export function decryptBitwardenCipherString(raw: unknown, encKey: Buffer, macKey: Buffer): Buffer {
  if (typeof raw !== 'string' || !raw.startsWith('2.')) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Unsupported or unauthenticated Bitwarden cipher format.')
  }
  const parts = raw.slice(2).split('|')
  if (parts.length !== 3) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Malformed Bitwarden cipher string.')
  }
  const iv = Buffer.from(parts[0]!, 'base64')
  const ciphertext = Buffer.from(parts[1]!, 'base64')
  const suppliedMac = Buffer.from(parts[2]!, 'base64')
  if (iv.length !== 16 || suppliedMac.length !== 32 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new CredentialVaultError('bitwarden_sync_failed', 'Malformed Bitwarden cipher payload.')
  }
  const expectedMac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest()
  if (!timingSafeEqual(suppliedMac, expectedMac)) {
    throw new CredentialVaultError('invalid_master_password', 'Cipher authentication failed.')
  }
  const decipher = createDecipheriv('aes-256-cbc', encKey, iv)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function decryptUtf8(raw: unknown, encKey: Buffer, macKey: Buffer): string {
  if (raw === undefined || raw === null || raw === '') return ''
  const plain = decryptBitwardenCipherString(raw, encKey, macKey)
  try {
    return plain.toString('utf8')
  } finally {
    plain.fill(0)
  }
}

/**
 * Decrypts one personal Login cipher. Every plaintext buffer allocated for a cipher is
 * zeroized in `finally` unless ownership is transferred into the returned entry.
 */
export function decryptBitwardenLoginCipher(
  rawCipher: Record<string, unknown>,
  userEnc: Buffer,
  userMac: Buffer,
  nowMs: number
): DecryptedCredentialEntry {
  const id = pickString(rawCipher, 'id', 'Id')
  if (!id) throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden cipher ID is missing.')
  let passwordBufOut: Buffer | undefined
  let totp: Buffer | undefined
  let transferred = false
  try {
    const name = decryptUtf8(rawCipher['name'] ?? rawCipher['Name'], userEnc, userMac).slice(0, 160)
    const loginRaw = rawCipher['login'] ?? rawCipher['Login']
    const login = isRecord(loginRaw) ? loginRaw : {}
    const username = decryptUtf8(login['username'] ?? login['Username'], userEnc, userMac).slice(0, 320)
    passwordBufOut = decryptBitwardenCipherString(login['password'] ?? login['Password'], userEnc, userMac)
    const totpRaw = login['totp'] ?? login['Totp']
    totp = totpRaw ? decryptBitwardenCipherString(totpRaw, userEnc, userMac) : undefined

    const urisRaw = login['uris'] ?? login['Uris']
    const domains: string[] = []
    let loginUrl: string | undefined
    if (Array.isArray(urisRaw)) {
      for (const rawUri of urisRaw.slice(0, 16)) {
        if (!isRecord(rawUri)) continue
        const decryptedUri = decryptUtf8(rawUri['uri'] ?? rawUri['Uri'], userEnc, userMac).trim()
        const domain = domainFromLoginUrl(decryptedUri)
        if (!domain) continue
        if (!domains.includes(domain)) domains.push(domain)
        if (!loginUrl && /^https?:\/\//i.test(decryptedUri)) loginUrl = decryptedUri.slice(0, 2048)
      }
    }
    const entry: DecryptedCredentialEntry = {
      id: `bitwarden:${id}`,
      provider: 'bitwarden',
      name: name || domains[0] || 'Bitwarden Login',
      username,
      domains,
      matchMode: 'exact',
      ...(loginUrl ? { loginUrl } : {}),
      hasTotp: Boolean(totp),
      scope: { botIds: [], accountIds: [], roomIds: [] },
      password: passwordBufOut,
      ...(totp ? { totp } : {}),
      readOnly: true,
      updatedAtMs: nowMs
    }
    transferred = true
    return entry
  } finally {
    if (!transferred) {
      passwordBufOut?.fill(0)
      totp?.fill(0)
    }
  }
}

export function defaultBitwardenConfigPath(): string {
  return join(app.getPath('userData'), BITWARDEN_CONFIG_FILE)
}

function isStoredConfig(raw: unknown): raw is StoredBitwardenConfig {
  return (
    isRecord(raw) &&
    raw['version'] === 1 &&
    typeof raw['serverUrl'] === 'string' &&
    typeof raw['email'] === 'string' &&
    typeof raw['clientId'] === 'string'
  )
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new CredentialVaultError('bitwarden_sync_failed', 'Vault sync response is too large.')
  }
  if (!response.body) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Vault sync response is too large.')
    }
    return text
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const chunks: string[] = []
  let totalBytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new CredentialVaultError('bitwarden_sync_failed', 'Vault sync response is too large.')
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join('')
  } catch (error) {
    if (error instanceof CredentialVaultError) throw error
    await reader.cancel().catch(() => undefined)
    throw new CredentialVaultError('bitwarden_sync_failed', 'Failed reading Bitwarden response body.')
  } finally {
    reader.releaseLock()
  }
}

export class BitwardenVaultProvider {
  private readonly filePath: string
  private readonly keychain: KeychainSecretAdapter
  private readonly fetchImpl: typeof fetch

  constructor(opts: {
    filePath?: string
    keychain?: KeychainSecretAdapter
    fetchImpl?: typeof fetch
  } = {}) {
    this.filePath = opts.filePath ?? defaultBitwardenConfigPath()
    this.keychain = opts.keychain ?? defaultKeychainAdapter
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  /**
   * Reads and revalidates persisted connection config on every load. A tampered
   * `serverUrl` (cleartext HTTP, userinfo, query/hash, non-HTTP scheme) fails closed
   * BEFORE any keychain read or network request can occur.
   */
  private readConfig(): StoredBitwardenConfig | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readJsonFile<unknown>(this.filePath, null, (v) => v === null || isRecord(v))
    if (!isStoredConfig(raw)) return undefined
    const serverUrl = normalizeBitwardenServerUrl(raw['serverUrl'])
    return { ...raw, serverUrl }
  }

  private readConfigSafe(): StoredBitwardenConfig | undefined {
    try {
      return this.readConfig()
    } catch {
      return undefined
    }
  }

  private writeConfig(cfg: StoredBitwardenConfig): void {
    writeJsonAtomic(this.filePath, cfg, 0o600)
  }

  getConnectionView(hasClientSecret: boolean): BitwardenConnectionView {
    const cfg = this.readConfigSafe()
    if (!cfg) {
      return { configured: false, serverUrl: 'https://vault.bitwarden.com', email: '' }
    }
    const suffix = cfg.clientId.length > 6 ? cfg.clientId.slice(-6) : ''
    return {
      configured: hasClientSecret,
      serverUrl: cfg.serverUrl,
      email: cfg.email,
      ...(suffix ? { clientIdMasked: `…${suffix}` } : {}),
      ...(cfg.lastSyncedAtMs !== undefined ? { lastSyncedAtMs: cfg.lastSyncedAtMs } : {})
    }
  }

  async configure(
    input: {
      serverUrl: string
      email: string
      clientId: string
      clientSecret: string
    },
    guard?: () => void
  ): Promise<void> {
    const serverUrl = normalizeBitwardenServerUrl(input.serverUrl)
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
    const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : ''
    if (!email || email.length > 320 || !email.includes('@')) {
      throw new CredentialVaultError('invalid_request', 'Enter the email address for your Bitwarden account.')
    }
    if (!clientId || clientId.length > 160 || !clientSecret || clientSecret.length > 256) {
      throw new CredentialVaultError('invalid_request', 'Personal API key client_id and client_secret are required.')
    }
    const previous = this.readConfigSafe()
    const sameConnection = previous?.serverUrl === serverUrl && previous.email === email && previous.clientId === clientId
    const deviceIdentifier =
      previous?.deviceIdentifier && UUID_RE.test(previous.deviceIdentifier) ? previous.deviceIdentifier : randomUUID()
    await this.keychain.set(BITWARDEN_CLIENT_SECRET_KEY, clientSecret)
    guard?.()
    this.writeConfig({
      version: 1,
      serverUrl,
      email,
      clientId,
      deviceIdentifier,
      ...(sameConnection && previous?.lastSyncedAtMs ? { lastSyncedAtMs: previous.lastSyncedAtMs } : {})
    })
  }

  async hasClientSecret(): Promise<boolean> {
    return Boolean(await this.keychain.get(BITWARDEN_CLIENT_SECRET_KEY))
  }

  async clear(): Promise<void> {
    await this.keychain.delete(BITWARDEN_CLIENT_SECRET_KEY).catch(() => undefined)
    if (existsSync(this.filePath)) rmSync(this.filePath, { force: true })
  }

  private async requestJson(url: string, init: RequestInit): Promise<unknown> {
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(BITWARDEN_REQUEST_TIMEOUT_MS)
      })
    } catch {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Could not reach the Bitwarden / Vaultwarden server.')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new CredentialVaultError(
        init.method === 'POST' ? 'bitwarden_auth_failed' : 'bitwarden_sync_failed',
        response.status === 400 || response.status === 401 || response.status === 403
          ? 'Bitwarden rejected the API credentials or session.'
          : `Bitwarden server returned HTTP ${response.status}.`
      )
    }
    const text = await readResponseTextBounded(response, MAX_SYNC_RESPONSE_BYTES)
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden server returned invalid JSON.')
    }
  }

  async unlockAndSync(masterPassword: string, guard?: () => void): Promise<BitwardenUnlockResult> {
    const loaded = this.readConfig()
    if (!loaded?.clientId || !loaded.email) {
      throw new CredentialVaultError('bitwarden_not_configured', 'Connect a Bitwarden or Vaultwarden account first.')
    }
    let cfg = loaded
    const deviceIdentifier =
      cfg.deviceIdentifier && UUID_RE.test(cfg.deviceIdentifier) ? cfg.deviceIdentifier : randomUUID()
    if (cfg.deviceIdentifier !== deviceIdentifier) {
      cfg = { ...cfg, deviceIdentifier }
      this.writeConfig(cfg)
    }
    if (typeof masterPassword !== 'string' || !masterPassword) {
      throw new CredentialVaultError('invalid_master_password', 'Bitwarden master password is required.')
    }
    const clientSecret = await this.keychain.get(BITWARDEN_CLIENT_SECRET_KEY)
    guard?.()
    if (!clientSecret) {
      throw new CredentialVaultError('bitwarden_not_configured', 'Saved Bitwarden API secret is unavailable.')
    }

    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'api',
      client_id: cfg.clientId,
      client_secret: clientSecret,
      device_identifier: deviceIdentifier,
      device_type: process.platform === 'darwin' ? '8' : process.platform === 'win32' ? '7' : '9',
      device_name: 'BotArk'
    })
    let syncRaw: unknown
    try {
      const tokenRaw = await this.requestJson(`${cfg.serverUrl}/identity/connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString()
      })
      guard?.()
      if (!isRecord(tokenRaw)) {
        throw new CredentialVaultError('bitwarden_auth_failed', 'Unexpected Bitwarden token response.')
      }
      const accessToken = pickString(tokenRaw, 'access_token', 'accessToken')
      if (!accessToken) {
        throw new CredentialVaultError('bitwarden_auth_failed', 'Bitwarden did not return an access token.')
      }

      syncRaw = await this.requestJson(`${cfg.serverUrl}/api/sync`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
      })
      guard?.()
    } finally {
      form.set('client_secret', '0')
    }
    if (!isRecord(syncRaw)) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Unexpected Bitwarden sync response.')
    }
    const profileRaw = syncRaw['profile'] ?? syncRaw['Profile']
    if (!isRecord(profileRaw)) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden profile is missing from sync response.')
    }
    const rawKdfType = pickNumber(profileRaw, 'kdfType', 'kdf', 'Kdf', 'KdfType') ?? 0
    const kdfType = Number.isInteger(rawKdfType) ? rawKdfType : -1
    const rawIterations = pickNumber(profileRaw, 'kdfIterations', 'KdfIterations') ?? (kdfType === 1 ? NaN : 600_000)
    const iterations = Number.isInteger(rawIterations) ? rawIterations : NaN
    if (kdfType === 0 && (iterations < 5_000 || iterations > 10_000_000)) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden KDF iteration count is out of range.')
    }
    const memoryMiB = pickNumber(profileRaw, 'kdfMemory', 'KdfMemory')
    const parallelism = pickNumber(profileRaw, 'kdfParallelism', 'KdfParallelism')
    const encryptedUserKey = pickString(profileRaw, 'key', 'Key')
    const profileEmail = (pickString(profileRaw, 'email', 'Email') ?? cfg.email).trim().toLowerCase()
    if (!encryptedUserKey) {
      throw new CredentialVaultError('bitwarden_sync_failed', 'Bitwarden profile key is missing.')
    }

    let masterKey: Buffer | undefined
    let stretchedEnc: Buffer | undefined
    let stretchedMac: Buffer | undefined
    let userKey: Buffer | undefined
    const entries: DecryptedCredentialEntry[] = []
    let skippedCount = 0
    try {
      masterKey = await deriveBitwardenMasterKeyWithKdf(masterPassword, profileEmail, {
        kdfType,
        iterations,
        ...(memoryMiB !== undefined ? { memoryMiB } : {}),
        ...(parallelism !== undefined ? { parallelism } : {})
      })
      guard?.()
      const stretched = stretchBitwardenMasterKey(masterKey)
      stretchedEnc = stretched.encKey
      stretchedMac = stretched.macKey
      masterKey.fill(0)
      masterKey = undefined

      try {
        userKey = decryptBitwardenCipherString(encryptedUserKey, stretchedEnc, stretchedMac)
      } catch {
        throw new CredentialVaultError('invalid_master_password', 'Incorrect Bitwarden master password.')
      }
      if (userKey.length !== 64) {
        throw new CredentialVaultError('bitwarden_sync_failed', 'Unsupported Bitwarden symmetric key length.')
      }

      const userEnc = userKey.subarray(0, 32)
      const userMac = userKey.subarray(32, 64)
      const ciphersRaw = syncRaw['ciphers'] ?? syncRaw['Ciphers']
      const ciphers = Array.isArray(ciphersRaw) ? ciphersRaw.slice(0, MAX_CIPHERS) : []
      for (const rawCipher of ciphers) {
        if (!isRecord(rawCipher)) continue
        const type = pickNumber(rawCipher, 'type', 'Type')
        const id = pickString(rawCipher, 'id', 'Id')
        const orgId = pickString(rawCipher, 'organizationId', 'OrganizationId')
        const deleted = pickString(rawCipher, 'deletedDate', 'DeletedDate')
        if (type !== 1 || !id || orgId || deleted) continue
        try {
          entries.push(decryptBitwardenLoginCipher(rawCipher, userEnc, userMac, Date.now()))
        } catch {
          skippedCount += 1
        }
      }
      guard?.()
      this.writeConfig({ ...cfg, lastSyncedAtMs: Date.now() })
      return { entries, skippedCount }
    } catch (error) {
      zeroizeEntries(entries)
      throw error
    } finally {
      masterKey?.fill(0)
      stretchedEnc?.fill(0)
      stretchedMac?.fill(0)
      userKey?.fill(0)
    }
  }
}
