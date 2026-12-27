import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { app } from 'electron'
import type { KdbxConnectionView } from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { CredentialVaultError } from './errors'
import {
  decryptKdbx4Document,
  extractKdbxEntries,
  getKdbxRootGroup,
  isKdbxSignature,
  MAX_KDBX_FILE_BYTES,
  MAX_KDBX_KEY_FILE_BYTES,
  unsupported
} from './kdbx4Codec'
import { firstChild } from './kdbxXml'
import { zeroizeEntries, type DecryptedCredentialEntry } from './localVaultProvider'

export {
  MAX_KDBX_AES_ROUNDS,
  MAX_KDBX_ENTRIES,
  MAX_KDBX_FILE_BYTES,
  MAX_KDBX_KEY_FILE_BYTES,
  MAX_KDBX_PAYLOAD_BYTES
} from './kdbx4Codec'

export const KDBX_CONFIG_FILE = 'botark-credential-kdbx.json'

interface StoredKdbxConfig {
  version: 1
  databasePath: string
  keyFilePath?: string
  lastUnlockedAtMs?: number
  /** Opt-in (default off) scoped to `databasePath`; cleared on path change, disconnect, or purge. */
  allowWrites?: boolean
}

/** On-disk fingerprint used to detect external edits and symlink swaps before writing. */
export interface KdbxFileIdentity {
  databasePath: string
  /** Canonical path (resolves symlinks); a change means the path was swapped. */
  realPath: string
  /** `lstat` device/inode of `databasePath` itself (does not follow symlinks). */
  dev: number
  ino: number
  isSymbolicLink: boolean
  mtimeMs: number
  size: number
  sha256: string
}

export interface UnlockedKdbxVault {
  entries: DecryptedCredentialEntry[]
  /** Main-process-only 32-byte composite key (wiped by the broker on lock/expiry/quit). */
  compositeKey: Buffer
  identity: KdbxFileIdentity
  /** Display name of the database's root group (e.g. `Root` or a custom KeePassXC name). */
  rootGroupName: string
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

export function isKdbxSymbolicLink(databasePath: string): boolean {
  try {
    return lstatSync(databasePath).isSymbolicLink()
  } catch {
    return false
  }
}

export function computeKdbxFileIdentity(databasePath: string, fileBytes?: Buffer): KdbxFileIdentity {
  let lst
  let stats
  let realPath: string
  try {
    lst = lstatSync(databasePath)
    stats = lst.isSymbolicLink() ? statSync(databasePath) : lst
    realPath = realpathSync(databasePath)
  } catch {
    throw new CredentialVaultError('kdbx_not_configured', 'The selected KeePass database no longer exists.')
  }
  if (!stats.isFile()) {
    throw new CredentialVaultError('kdbx_not_configured', 'The selected KeePass database is not a regular file.')
  }
  const base = {
    databasePath,
    realPath,
    dev: lst.dev,
    ino: lst.ino,
    isSymbolicLink: lst.isSymbolicLink(),
    mtimeMs: stats.mtimeMs,
    size: stats.size
  }
  if (fileBytes) {
    return {
      ...base,
      sha256: createHash('sha256').update(fileBytes).digest('hex')
    }
  }
  const bytes = readBoundedFile(databasePath, MAX_KDBX_FILE_BYTES, 'KeePass database')
  try {
    return {
      ...base,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  } finally {
    bytes.fill(0)
  }
}

export function kdbxIdentitiesMatch(a: KdbxFileIdentity | undefined, b: KdbxFileIdentity | undefined): boolean {
  return Boolean(
    a &&
      b &&
      a.databasePath === b.databasePath &&
      a.realPath === b.realPath &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.isSymbolicLink === b.isSymbolicLink &&
      a.mtimeMs === b.mtimeMs &&
      a.size === b.size &&
      a.sha256 === b.sha256
  )
}

/**
 * Parses and authenticates a KDBX4 database buffer without mutating `fileBytes`.
 * Takes ownership of `credentials.keyFileBytes` (wiped before returning).
 */
export async function parseKdbx4Database(
  fileBytes: Buffer,
  credentials: { masterPassword?: string; keyFileBytes?: Buffer },
  nowMs = Date.now(),
  guard?: () => void
): Promise<DecryptedCredentialEntry[]> {
  const doc = await decryptKdbx4Document(fileBytes, credentials, guard)
  try {
    return extractKdbxEntries(doc, nowMs)
  } finally {
    doc.dispose()
  }
}

export function defaultKdbxConfigPath(): string {
  return join(app.getPath('userData'), KDBX_CONFIG_FILE)
}

function validateLocalPath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || raw.includes('\0') || !isAbsolute(raw)) {
    throw new CredentialVaultError('invalid_request', `Select an absolute local path for the ${label}.`)
  }
  return raw.trim()
}

function readBoundedFile(filePath: string, maxBytes: number, label: string): Buffer {
  let stats
  try {
    stats = statSync(filePath)
  } catch {
    throw new CredentialVaultError('kdbx_not_configured', `The selected ${label} no longer exists.`)
  }
  if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes) {
    throw new CredentialVaultError('kdbx_unsupported', `The selected ${label} is empty or exceeds the size limit.`)
  }
  try {
    return readFileSync(filePath)
  } catch {
    throw new CredentialVaultError('kdbx_not_configured', `Could not read the selected ${label}.`)
  }
}

export function readKdbxDatabaseFile(databasePath: string): Buffer {
  return readBoundedFile(databasePath, MAX_KDBX_FILE_BYTES, 'KeePass database')
}

/**
 * KeePass `.kdbx` (KDBX4) provider.
 * Persists only local file paths plus the per-database write opt-in in a 0600 config file;
 * unlocks and authenticates the database in the main process. Read-only unless the user
 * explicitly enables approved writes for the configured database file.
 */
export class KdbxVaultProvider {
  private readonly filePath: string

  constructor(opts: { filePath?: string } = {}) {
    this.filePath = opts.filePath ?? defaultKdbxConfigPath()
  }

  private readConfig(): StoredKdbxConfig | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readJsonFile<unknown>(this.filePath, null, (v) => v === null || isRecord(v))
    if (!isRecord(raw) || raw['version'] !== 1 || typeof raw['databasePath'] !== 'string') return undefined
    try {
      const databasePath = validateLocalPath(raw['databasePath'], 'KeePass database')
      const keyFilePath =
        typeof raw['keyFilePath'] === 'string' && raw['keyFilePath']
          ? validateLocalPath(raw['keyFilePath'], 'KeePass key file')
          : undefined
      return {
        version: 1,
        databasePath,
        ...(keyFilePath ? { keyFilePath } : {}),
        ...(typeof raw['lastUnlockedAtMs'] === 'number' ? { lastUnlockedAtMs: raw['lastUnlockedAtMs'] } : {}),
        ...(raw['allowWrites'] === true ? { allowWrites: true } : {})
      }
    } catch {
      return undefined
    }
  }

  private writeConfig(cfg: StoredKdbxConfig): void {
    writeJsonAtomic(this.filePath, cfg, 0o600)
  }

  /** Main-process-only accessor used by the broker; never crosses IPC. */
  getConfigForMainProcess(): { databasePath: string; keyFilePath?: string; allowWrites: boolean } | undefined {
    const cfg = this.readConfig()
    if (!cfg) return undefined
    return {
      databasePath: cfg.databasePath,
      ...(cfg.keyFilePath ? { keyFilePath: cfg.keyFilePath } : {}),
      allowWrites: cfg.allowWrites === true
    }
  }

  areWritesEnabled(): boolean {
    return this.readConfig()?.allowWrites === true
  }

  setWritesEnabled(enabled: boolean): void {
    const cfg = this.readConfig()
    if (!cfg) {
      throw new CredentialVaultError('kdbx_not_configured', 'Choose a KeePass .kdbx database first.')
    }
    const { allowWrites: _previous, ...rest } = cfg
    this.writeConfig(enabled ? { ...rest, allowWrites: true } : rest)
  }

  getConnectionView(): KdbxConnectionView {
    const cfg = this.readConfig()
    if (!cfg) return { configured: false, hasKeyFile: false, writesEnabled: false }
    return {
      configured: true,
      fileName: basename(cfg.databasePath),
      hasKeyFile: Boolean(cfg.keyFilePath),
      ...(cfg.keyFilePath ? { keyFileName: basename(cfg.keyFilePath) } : {}),
      ...(cfg.lastUnlockedAtMs !== undefined ? { lastUnlockedAtMs: cfg.lastUnlockedAtMs } : {}),
      writesEnabled: cfg.allowWrites === true
    }
  }

  async configure(input: { databasePath: string; keyFilePath?: string }): Promise<void> {
    const databasePath = validateLocalPath(input.databasePath, 'KeePass database')
    const keyFilePath = input.keyFilePath ? validateLocalPath(input.keyFilePath, 'KeePass key file') : undefined
    const probe = readBoundedFile(databasePath, MAX_KDBX_FILE_BYTES, 'KeePass database')
    try {
      if (!isKdbxSignature(probe)) {
        unsupported('Selected file is not a KeePass .kdbx database.')
      }
    } finally {
      probe.fill(0)
    }
    if (keyFilePath) {
      const keyProbe = readBoundedFile(keyFilePath, MAX_KDBX_KEY_FILE_BYTES, 'KeePass key file')
      keyProbe.fill(0)
    }
    const previous = this.readConfig()
    const sameDb = previous?.databasePath === databasePath
    const sameKeyFile = previous?.keyFilePath === keyFilePath
    this.writeConfig({
      version: 1,
      databasePath,
      ...(keyFilePath ? { keyFilePath } : {}),
      ...(sameDb && previous?.lastUnlockedAtMs ? { lastUnlockedAtMs: previous.lastUnlockedAtMs } : {}),
      // Write opt-in is bound to this exact database path AND key file; changing either resets it to off.
      ...(sameDb && sameKeyFile && previous?.allowWrites === true ? { allowWrites: true } : {})
    })
  }

  /**
   * Unlocks the configured database and returns entries plus the main-process-only composite key
   * and on-disk identity needed for authorized writes. Caller owns and must wipe `compositeKey`.
   */
  async unlockWithWriteContext(
    input: { masterPassword?: string },
    nowMs = Date.now(),
    guard?: () => void
  ): Promise<UnlockedKdbxVault> {
    const cfg = this.readConfig()
    if (!cfg) {
      throw new CredentialVaultError('kdbx_not_configured', 'Choose a KeePass .kdbx database first.')
    }
    const fileBytes = readBoundedFile(cfg.databasePath, MAX_KDBX_FILE_BYTES, 'KeePass database')
    const keyFileBytes = cfg.keyFilePath
      ? readBoundedFile(cfg.keyFilePath, MAX_KDBX_KEY_FILE_BYTES, 'KeePass key file')
      : undefined
    let doc: Awaited<ReturnType<typeof decryptKdbx4Document>> | undefined
    let entries: DecryptedCredentialEntry[] | undefined
    let compositeKey: Buffer | undefined
    let committed = false
    try {
      doc = await decryptKdbx4Document(
        fileBytes,
        {
          ...(input.masterPassword !== undefined ? { masterPassword: input.masterPassword } : {}),
          ...(keyFileBytes ? { keyFileBytes } : {})
        },
        guard
      )
      entries = extractKdbxEntries(doc, nowMs)
      const identity = computeKdbxFileIdentity(cfg.databasePath, fileBytes)
      // Hand the caller its own copy; `doc.dispose()` below wipes the document's copy.
      compositeKey = Buffer.from(doc.compositeKey)
      guard?.()
      this.writeConfig({ ...cfg, lastUnlockedAtMs: nowMs })
      const rootGroup = getKdbxRootGroup(doc.root)
      const rootGroupName = (rootGroup ? firstChild(rootGroup, 'Name')?.text.trim() : '') || 'Root'
      committed = true
      return { entries, compositeKey, identity, rootGroupName }
    } catch (error) {
      zeroizeEntries(entries ?? [])
      throw error
    } finally {
      if (!committed) compositeKey?.fill(0)
      doc?.dispose()
      fileBytes.fill(0)
      keyFileBytes?.fill(0)
    }
  }

  async unlock(
    input: { masterPassword?: string },
    nowMs = Date.now(),
    guard?: () => void
  ): Promise<DecryptedCredentialEntry[]> {
    const unlocked = await this.unlockWithWriteContext(input, nowMs, guard)
    unlocked.compositeKey.fill(0)
    return unlocked.entries
  }

  async clear(): Promise<void> {
    if (existsSync(this.filePath)) rmSync(this.filePath, { force: true })
  }
}
