import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { KdbxWriteField, KdbxWriteMode } from '@shared/credentialVault'
import { CredentialVaultError } from './errors'
import {
  decryptKdbx4Document,
  encryptKdbx4Document,
  entryUuidHex,
  extractKdbxEntries,
  formatKdbxUuid,
  getKdbxRecycleBinUuid,
  getKdbxRootGroup,
  MAX_KDBX_ENTRIES,
  type DecryptedKdbx4Document
} from './kdbx4Codec'
import {
  computeKdbxFileIdentity,
  kdbxIdentitiesMatch,
  readKdbxDatabaseFile,
  type KdbxFileIdentity
} from './kdbxProvider'
import { cloneKdbxXmlElement, findIllegalXml10CodePoint, firstChild, type KdbxXmlElement } from './kdbxXml'
import { zeroizeEntries, type DecryptedCredentialEntry } from './localVaultProvider'

export const KDBX_BACKUP_RETENTION = 5
export const MAX_KDBX_WRITE_PASSWORD_BYTES = 16 * 1024
export const MAX_KDBX_GROUP_PATH_CHARS = 512

const BACKUP_SUFFIX_RE = /\.botark-backup-\d{8}-\d{6}-\d{3}(?:-\d+)?\.kdbx$/

/** Thrown when a write failed after replacing the original file and the backup was restored. */
export class KdbxWriteRollbackError extends CredentialVaultError {
  readonly rolledBack: boolean

  constructor(message: string, rolledBack: boolean) {
    super('kdbx_write_failed', message)
    this.name = 'KdbxWriteRollbackError'
    this.rolledBack = rolledBack
  }
}

export interface KdbxEntryMutation {
  mode: KdbxWriteMode
  /** Required for `update`: `kdbx:<uuid>` or bare dashed/hex UUID. */
  entryId?: string
  /** Slash-separated group path relative to the root group; empty/omitted = root group. */
  groupPath?: string
  title?: string
  username?: string
  url?: string
  /** New password bytes (copied, never wiped by the writer). */
  password?: Buffer
  nowMs: number
}

export interface KdbxWritePlan {
  mode: KdbxWriteMode
  groupPath: string
  changedFields: KdbxWriteField[]
  passwordChanged: boolean
}

export interface KdbxWriteHooks {
  /** Test hook invoked after the temp file is written and fsynced, before verification. */
  afterTempWritten?: (tempPath: string) => void
  /** Test hook invoked immediately after the atomic rename over the original file. */
  afterRename?: () => void
}

export interface KdbxWriteOutcome {
  entries: DecryptedCredentialEntry[]
  identity: KdbxFileIdentity
  backupPath: string
  entryId: string
  plan: KdbxWritePlan
}

function el(name: string, text = '', attributes: Record<string, string> = {}): KdbxXmlElement {
  return { name, attributes, children: [], text }
}

function kdbxTimestamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Rejects XML 1.0 illegal code points (C0 controls other than TAB/LF/CR, U+FFFE/U+FFFF,
 * lone surrogates) so BotArk never writes a `.kdbx` that strict KeePassXC / KeePass 2.x
 * XML parsers refuse to open.
 */
export function assertXml10Field(value: string, label: string): void {
  const illegal = findIllegalXml10CodePoint(value)
  if (illegal !== undefined) {
    throw new CredentialVaultError(
      'invalid_request',
      `KeePass ${label} contains a character that is not allowed in XML (U+${illegal.toString(16).toUpperCase().padStart(4, '0')}).`
    )
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function normalizeKdbxGroupPath(raw: string | undefined): string[] {
  if (raw === undefined) return []
  if (typeof raw !== 'string' || raw.length > MAX_KDBX_GROUP_PATH_CHARS || raw.includes('\0')) {
    throw new CredentialVaultError('invalid_request', 'KeePass group path is invalid.')
  }
  const segments = raw
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
  for (const segment of segments) assertXml10Field(segment, 'group path')
  return segments
}

function groupName(group: KdbxXmlElement): string {
  return firstChild(group, 'Name')?.text ?? ''
}

function groupUuid(group: KdbxXmlElement): string | undefined {
  return firstChild(group, 'UUID')?.text?.trim()
}

/**
 * Resolves a slash-separated group path starting at the root group. Accepts paths both with
 * and without the leading root group name. Refuses unknown groups and the Recycle Bin.
 */
export function resolveKdbxGroup(
  doc: DecryptedKdbx4Document,
  groupPath: string | undefined
): { group: KdbxXmlElement; displayPath: string } {
  const rootGroup = getKdbxRootGroup(doc.root)
  if (!rootGroup) {
    throw new CredentialVaultError('kdbx_corrupt', 'KeePass database has no root group.')
  }
  const recycleUuid = getKdbxRecycleBinUuid(doc.root)
  const segments = normalizeKdbxGroupPath(groupPath)
  const rootName = groupName(rootGroup)
  const relative = segments.length > 0 && segments[0] === rootName ? segments.slice(1) : segments
  let current = rootGroup
  const names = [rootName || 'Root']
  for (const segment of relative) {
    const next = current.children.find((child) => child.name === 'Group' && groupName(child) === segment)
    if (!next) {
      throw new CredentialVaultError(
        'kdbx_group_not_found',
        `KeePass group "${segment.slice(0, 120)}" was not found. Choose an existing group.`
      )
    }
    current = next
    names.push(segment)
  }
  if (recycleUuid && groupUuid(current) === recycleUuid) {
    throw new CredentialVaultError('invalid_request', 'Cannot write entries into the KeePass Recycle Bin.')
  }
  return { group: current, displayPath: names.join('/').slice(0, MAX_KDBX_GROUP_PATH_CHARS) }
}

function isRecycleBinGroup(group: KdbxXmlElement, recycleUuid: string | undefined): boolean {
  return Boolean(recycleUuid && groupUuid(group) === recycleUuid)
}

function findEntryByUuidHex(
  group: KdbxXmlElement,
  targetHex: string,
  recycleUuid: string | undefined
): KdbxXmlElement | undefined {
  if (isRecycleBinGroup(group, recycleUuid)) return undefined
  for (const child of group.children) {
    if (child.name === 'Entry') {
      if (entryUuidHex(child) === targetHex) return child
    } else if (child.name === 'Group') {
      const found = findEntryByUuidHex(child, targetHex, recycleUuid)
      if (found) return found
    }
  }
  return undefined
}

export function parseKdbxEntryUuidHex(entryId: string | undefined): string {
  const raw = (entryId ?? '').trim()
  const suffix = raw.startsWith('kdbx:') ? raw.slice('kdbx:'.length) : raw
  const hex = suffix.replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new CredentialVaultError('entry_not_found', 'KeePass entry id is invalid.')
  }
  return hex
}

function findStringValueEl(entryEl: KdbxXmlElement, key: string): { stringEl?: KdbxXmlElement; valueEl?: KdbxXmlElement } {
  const stringEl = entryEl.children.find(
    (child) => child.name === 'String' && firstChild(child, 'Key')?.text === key
  )
  return { stringEl, valueEl: stringEl ? firstChild(stringEl, 'Value') : undefined }
}

function readEntryString(
  entryEl: KdbxXmlElement,
  key: string,
  protectedValues: ReadonlyMap<KdbxXmlElement, Buffer>
): { text: string; buffer?: Buffer } {
  const { valueEl } = findStringValueEl(entryEl, key)
  if (!valueEl) return { text: '' }
  const buf = protectedValues.get(valueEl)
  if (buf) return { text: buf.toString('utf8'), buffer: buf }
  return { text: valueEl.text }
}

function setPlainString(entryEl: KdbxXmlElement, key: string, value: string, doc: DecryptedKdbx4Document): void {
  assertXml10Field(value, key)
  const { stringEl, valueEl } = findStringValueEl(entryEl, key)
  if (stringEl && valueEl) {
    const previous = doc.protectedValues.get(valueEl)
    if (previous) {
      previous.fill(0)
      doc.protectedValues.delete(valueEl)
    }
    delete valueEl.attributes['Protected']
    valueEl.text = value
    return
  }
  if (stringEl) {
    stringEl.children.push(el('Value', value))
    return
  }
  const wrapper = el('String')
  wrapper.children.push(el('Key', key), el('Value', value))
  entryEl.children.push(wrapper)
}

function setProtectedString(entryEl: KdbxXmlElement, key: string, value: Buffer, doc: DecryptedKdbx4Document): void {
  const { stringEl, valueEl } = findStringValueEl(entryEl, key)
  const next = Buffer.from(value)
  if (stringEl && valueEl) {
    const previous = doc.protectedValues.get(valueEl)
    if (previous) previous.fill(0)
    valueEl.attributes['Protected'] = 'True'
    valueEl.text = ''
    doc.protectedValues.set(valueEl, next)
    return
  }
  const nextValueEl = el('Value', '', { Protected: 'True' })
  doc.protectedValues.set(nextValueEl, next)
  if (stringEl) {
    stringEl.children.push(nextValueEl)
    return
  }
  const wrapper = el('String')
  wrapper.children.push(el('Key', key), nextValueEl)
  entryEl.children.push(wrapper)
}

function touchLastModificationTime(entryEl: KdbxXmlElement, nowMs: number): void {
  const stamp = kdbxTimestamp(nowMs)
  const times = firstChild(entryEl, 'Times')
  if (!times) {
    const created = el('Times')
    created.children.push(el('LastModificationTime', stamp))
    entryEl.children.push(created)
    return
  }
  const lastMod = firstChild(times, 'LastModificationTime')
  if (lastMod) lastMod.text = stamp
  else times.children.push(el('LastModificationTime', stamp))
}

function buildTimesElement(nowMs: number): KdbxXmlElement {
  const stamp = kdbxTimestamp(nowMs)
  const times = el('Times')
  times.children.push(
    el('CreationTime', stamp),
    el('LastModificationTime', stamp),
    el('LastAccessTime', stamp),
    el('ExpiryTime', stamp),
    el('Expires', 'False'),
    el('UsageCount', '0'),
    el('LocationChanged', stamp)
  )
  return times
}

function countActiveEntries(doc: DecryptedKdbx4Document): number {
  const recycleUuid = getKdbxRecycleBinUuid(doc.root)
  const rootGroup = getKdbxRootGroup(doc.root)
  let count = 0
  const visit = (group: KdbxXmlElement): void => {
    if (isRecycleBinGroup(group, recycleUuid)) return
    for (const child of group.children) {
      if (child.name === 'Group') visit(child)
      else if (child.name === 'Entry') {
        const times = firstChild(child, 'Times')
        if (firstChild(times ?? child, 'Expires')?.text === 'True') continue
        const pass = readEntryString(child, 'Password', doc.protectedValues)
        const user = readEntryString(child, 'UserName', doc.protectedValues)
        const url = readEntryString(child, 'URL', doc.protectedValues)
        const hasPassword = pass.buffer ? pass.buffer.length > 0 : pass.text.length > 0
        if (hasPassword || user.text || url.text) count += 1
      }
    }
  }
  if (rootGroup) visit(rootGroup)
  return count
}

function snapshotEntryIntoHistory(entryEl: KdbxXmlElement, doc: DecryptedKdbx4Document): void {
  const snapshot = cloneKdbxXmlElement(entryEl, 'History', (original, copy) => {
    const buf = doc.protectedValues.get(original)
    if (buf) doc.protectedValues.set(copy, Buffer.from(buf))
  })
  let history = firstChild(entryEl, 'History')
  if (!history) {
    history = el('History')
    entryEl.children.push(history)
  }
  history.children.push(snapshot)
}

/**
 * Applies a create/update mutation to the in-memory DOM, preserving every untouched group,
 * entry, custom field, attachment, timestamp, history item, custom data, and meta element.
 */
export function applyKdbxEntryMutation(
  doc: DecryptedKdbx4Document,
  mutation: KdbxEntryMutation
): { entryUuidBytes: Buffer; plan: KdbxWritePlan; expectedEntryCount: number; expectedPassword: Buffer } {
  if (doc.hasXmlComments || doc.hasXmlProcessingInstructions) {
    throw new CredentialVaultError(
      'kdbx_unsupported',
      'This KeePass database contains XML comments or processing instructions that BotArk cannot safely preserve; edit it in KeePassXC instead.'
    )
  }
  const beforeCount = countActiveEntries(doc)
  const recycleUuid = getKdbxRecycleBinUuid(doc.root)

  if (mutation.mode === 'create') {
    const title = (mutation.title ?? '').trim()
    if (!title || title.length > 160) {
      throw new CredentialVaultError('invalid_request', 'A KeePass entry title (1-160 characters) is required.')
    }
    if (!mutation.password || mutation.password.length === 0) {
      throw new CredentialVaultError('invalid_request', 'A password is required when creating a KeePass entry.')
    }
    if (beforeCount >= MAX_KDBX_ENTRIES) {
      throw new CredentialVaultError('invalid_request', 'KeePass database entry limit reached.')
    }
    const { group, displayPath } = resolveKdbxGroup(doc, mutation.groupPath)
    const uuidBytes = randomBytes(16)
    uuidBytes[6] = (uuidBytes[6]! & 0x0f) | 0x40
    uuidBytes[8] = (uuidBytes[8]! & 0x3f) | 0x80

    const entry = el('Entry')
    entry.children.push(
      el('UUID', uuidBytes.toString('base64')),
      el('IconID', '0'),
      el('ForegroundColor', ''),
      el('BackgroundColor', ''),
      el('OverrideURL', ''),
      el('Tags', ''),
      buildTimesElement(mutation.nowMs)
    )
    const changedFields: KdbxWriteField[] = ['Title', 'UserName', 'Password', 'URL']
    setPlainString(entry, 'Title', title, doc)
    setPlainString(entry, 'UserName', mutation.username ?? '', doc)
    setProtectedString(entry, 'Password', mutation.password, doc)
    setPlainString(entry, 'URL', mutation.url ?? '', doc)
    setPlainString(entry, 'Notes', '', doc)
    const autoType = el('AutoType')
    autoType.children.push(el('Enabled', 'True'), el('DataTransferObfuscation', '0'))
    entry.children.push(autoType, el('History'))
    group.children.push(entry)

    return {
      entryUuidBytes: uuidBytes,
      plan: { mode: 'create', groupPath: displayPath, changedFields, passwordChanged: true },
      expectedEntryCount: beforeCount + 1,
      expectedPassword: Buffer.from(mutation.password)
    }
  }

  const targetHex = parseKdbxEntryUuidHex(mutation.entryId)
  const rootGroup = getKdbxRootGroup(doc.root)
  const entry = rootGroup ? findEntryByUuidHex(rootGroup, targetHex, recycleUuid) : undefined
  if (!entry) {
    throw new CredentialVaultError('entry_not_found', 'KeePass entry was not found in the database.')
  }
  const changedFields: KdbxWriteField[] = []
  if (mutation.title !== undefined) {
    const title = mutation.title.trim()
    if (!title || title.length > 160) {
      throw new CredentialVaultError('invalid_request', 'A KeePass entry title (1-160 characters) is required.')
    }
    changedFields.push('Title')
  }
  if (mutation.username !== undefined) changedFields.push('UserName')
  if (mutation.password !== undefined) {
    if (mutation.password.length === 0) {
      throw new CredentialVaultError('invalid_request', 'KeePass password cannot be empty; omit it to keep the current password.')
    }
    changedFields.push('Password')
  }
  if (mutation.url !== undefined) changedFields.push('URL')
  if (changedFields.length === 0) {
    throw new CredentialVaultError('invalid_request', 'No KeePass entry fields were provided to update.')
  }

  const currentPassword = readEntryString(entry, 'Password', doc.protectedValues)
  const expectedPassword = mutation.password
    ? Buffer.from(mutation.password)
    : currentPassword.buffer
      ? Buffer.from(currentPassword.buffer)
      : Buffer.from(currentPassword.text, 'utf8')
  const displayPath = findGroupPathOfEntry(doc, targetHex) ?? resolveKdbxGroup(doc, undefined).displayPath

  // Snapshot the pre-edit entry (including its previous password) into <History>, as KeePassXC does.
  snapshotEntryIntoHistory(entry, doc)
  if (mutation.title !== undefined) setPlainString(entry, 'Title', mutation.title.trim(), doc)
  if (mutation.username !== undefined) setPlainString(entry, 'UserName', mutation.username, doc)
  if (mutation.password !== undefined) setProtectedString(entry, 'Password', mutation.password, doc)
  if (mutation.url !== undefined) setPlainString(entry, 'URL', mutation.url, doc)
  touchLastModificationTime(entry, mutation.nowMs)

  return {
    entryUuidBytes: Buffer.from(targetHex, 'hex'),
    plan: {
      mode: 'update',
      groupPath: displayPath,
      changedFields,
      passwordChanged: mutation.password !== undefined
    },
    expectedEntryCount: beforeCount,
    expectedPassword
  }
}

function findGroupPathOfEntry(doc: DecryptedKdbx4Document, targetHex: string): string | undefined {
  const recycleUuid = getKdbxRecycleBinUuid(doc.root)
  const rootGroup = getKdbxRootGroup(doc.root)
  const walk = (group: KdbxXmlElement, trail: string[]): string | undefined => {
    if (isRecycleBinGroup(group, recycleUuid)) return undefined
    for (const child of group.children) {
      if (child.name === 'Entry' && entryUuidHex(child) === targetHex) return trail.join('/')
      if (child.name === 'Group') {
        const found = walk(child, [...trail, groupName(child)])
        if (found) return found
      }
    }
    return undefined
  }
  return rootGroup ? walk(rootGroup, [groupName(rootGroup) || 'Root']) : undefined
}

function formatBackupStamp(nowMs: number): string {
  const iso = new Date(nowMs).toISOString()
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}-${iso.slice(20, 23)}`
}

/**
 * Creates `filePath` exclusively (`wx`, `0600`), writes `data`, and fsyncs it. If writing or
 * fsyncing fails after the file was created (e.g. ENOSPC), the partial file is unlinked so
 * neither orphaned `.botark-tmp-*` files nor truncated `.botark-backup-*.kdbx` files remain.
 */
function writeExclusiveFile(filePath: string, data: Buffer): void {
  const fd = openSync(filePath, 'wx', 0o600)
  let closed = false
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    closed = true
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd)
      } catch {
        /* best effort */
      }
    }
    try {
      unlinkSync(filePath)
    } catch {
      /* best effort */
    }
    throw error
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600)
    } catch {
      /* unsupported fs */
    }
  }
}

/** Lists backup files for `databasePath`, newest first. */
export function listKdbxBackups(databasePath: string): string[] {
  const dir = dirname(databasePath)
  const base = basename(databasePath)
  const exact = new RegExp(`^${escapeRegExp(base)}\\.botark-backup-\\d{8}-\\d{6}-\\d{3}(?:-\\d+)?\\.kdbx$`)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const matched = names.filter((name) => exact.test(name) && BACKUP_SUFFIX_RE.test(name))
  return matched
    .map((name) => {
      const full = join(dir, name)
      let mtimeMs = 0
      try {
        const st = statSync(full)
        if (!st.isFile()) return undefined
        mtimeMs = st.mtimeMs
      } catch {
        return undefined
      }
      return { full, name, mtimeMs }
    })
    .filter((item): item is { full: string; name: string; mtimeMs: number } => Boolean(item))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
    .map((item) => item.full)
}

export function pruneKdbxBackups(databasePath: string, keep = KDBX_BACKUP_RETENTION): void {
  const backups = listKdbxBackups(databasePath)
  for (const stale of backups.slice(Math.max(0, keep))) {
    try {
      unlinkSync(stale)
    } catch {
      /* best effort */
    }
  }
}

/** Copies the original database to `<file>.botark-backup-<timestamp>.kdbx` (0600) and prunes old backups. */
export function createKdbxBackup(databasePath: string, originalBytes: Buffer, nowMs: number): string {
  const stamp = formatBackupStamp(nowMs)
  let backupPath = ''
  for (let attempt = 0; attempt < 1_000; attempt++) {
    const suffix = attempt === 0 ? '' : `-${attempt}`
    const candidate = `${databasePath}.botark-backup-${stamp}${suffix}.kdbx`
    try {
      writeExclusiveFile(candidate, originalBytes)
      backupPath = candidate
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw new CredentialVaultError('kdbx_write_failed', 'Could not create a backup of the KeePass database; write aborted.')
    }
  }
  if (!backupPath) {
    throw new CredentialVaultError('kdbx_write_failed', 'Could not allocate a unique KeePass backup file name.')
  }
  pruneKdbxBackups(databasePath, KDBX_BACKUP_RETENTION)
  return backupPath
}

function restoreOriginalFromBackup(backupPath: string, databasePath: string): void {
  const dir = dirname(databasePath)
  const restoreTmp = join(dir, `.${basename(databasePath)}.botark-restore-${randomUUID()}`)
  const backupBytes = readFileSync(backupPath)
  try {
    writeExclusiveFile(restoreTmp, backupBytes)
    renameSync(restoreTmp, databasePath)
    fsyncDirectory(dir)
  } finally {
    backupBytes.fill(0)
    try {
      unlinkSync(restoreTmp)
    } catch {
      /* already renamed or never created */
    }
  }
}

function fsyncDirectory(dir: string): void {
  if (process.platform === 'win32') return
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    /* best effort */
  }
}

function assertNotSymlink(databasePath: string): void {
  let isLink = false
  try {
    isLink = lstatSync(databasePath).isSymbolicLink()
  } catch {
    throw new CredentialVaultError('kdbx_not_configured', 'The selected KeePass database no longer exists.')
  }
  if (isLink) {
    throw new CredentialVaultError(
      'kdbx_conflict',
      'Refusing to write to a KeePass database path that is a symbolic link. Select the real .kdbx file instead.'
    )
  }
}

function assertUnchangedOnDisk(databasePath: string, expected: KdbxFileIdentity): Buffer {
  // Never rename over a symlink (which would replace the link and leave the real target untouched).
  assertNotSymlink(databasePath)
  const bytes = readKdbxDatabaseFile(databasePath)
  let current: KdbxFileIdentity
  try {
    current = computeKdbxFileIdentity(databasePath, bytes)
  } catch (error) {
    bytes.fill(0)
    throw error
  }
  if (!kdbxIdentitiesMatch(current, expected)) {
    bytes.fill(0)
    throw new CredentialVaultError(
      'kdbx_conflict',
      'The KeePass database changed on disk since it was unlocked. Unlock it again and retry.'
    )
  }
  return bytes
}

function buffersEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Performs an authorized KeePass KDBX4 write with full data-safety guarantees:
 * 1. Re-checks `(mtimeMs, size, sha256)` against `expectedIdentity` (aborts on external edits).
 * 2. Decrypts and mutates the full XML DOM, then re-encrypts with fresh seeds/IV/salt/inner key.
 * 3. Copies the original to a 0600 backup (keeping the 5 newest).
 * 4. Writes a 0600 `wx` temp file in the same directory and fsyncs it.
 * 5. Re-opens, fully decrypts, and verifies the temp file (entry count + exact field values).
 * 6. Re-checks the original identity, then atomically renames over the original.
 * Any failure before rename deletes the temp file and leaves the original untouched; a failure
 * after rename restores the original from the backup and throws `KdbxWriteRollbackError`.
 */
export async function writeKdbx4WithVerification(params: {
  databasePath: string
  expectedIdentity: KdbxFileIdentity
  compositeKey: Buffer
  mutation: KdbxEntryMutation
  guard?: () => void
  hooks?: KdbxWriteHooks
}): Promise<KdbxWriteOutcome> {
  const { databasePath, expectedIdentity, compositeKey, mutation, guard, hooks } = params
  if (expectedIdentity.databasePath !== databasePath) {
    throw new CredentialVaultError('kdbx_conflict', 'The KeePass database path changed; unlock it again and retry.')
  }

  const originalBytes = assertUnchangedOnDisk(databasePath, expectedIdentity)
  let sourceDoc: DecryptedKdbx4Document | undefined
  let newFileBytes: Buffer | undefined
  let applied: ReturnType<typeof applyKdbxEntryMutation> | undefined
  let backupPath: string | undefined
  let tempPath: string | undefined
  let tempExists = false
  let renamed = false
  try {
    sourceDoc = await decryptKdbx4Document(originalBytes, { compositeKey }, guard)
    applied = applyKdbxEntryMutation(sourceDoc, mutation)
    newFileBytes = await encryptKdbx4Document(sourceDoc, guard)
    guard?.()

    backupPath = createKdbxBackup(databasePath, originalBytes, mutation.nowMs)

    const dir = dirname(databasePath)
    tempPath = join(dir, `.${basename(databasePath)}.botark-tmp-${randomUUID()}`)
    writeExclusiveFile(tempPath, newFileBytes)
    tempExists = true
    hooks?.afterTempWritten?.(tempPath)
    guard?.()

    // Post-write verification: fully decrypt the temp file and confirm the mutation landed.
    const verifyBytes = readKdbxDatabaseFile(tempPath)
    let verifyDoc: DecryptedKdbx4Document | undefined
    let verifiedEntries: DecryptedCredentialEntry[] = []
    let keepVerified = false
    try {
      verifyDoc = await decryptKdbx4Document(verifyBytes, { compositeKey }, guard)
      const verifyRoot = getKdbxRootGroup(verifyDoc.root)
      const targetHex = applied.entryUuidBytes.toString('hex')
      const verifyEntry = verifyRoot
        ? findEntryByUuidHex(verifyRoot, targetHex, getKdbxRecycleBinUuid(verifyDoc.root))
        : undefined
      if (!verifyEntry) {
        throw new CredentialVaultError('kdbx_verify_failed', 'Verification failed: written KeePass entry is missing.')
      }
      const actualTitle = readEntryString(verifyEntry, 'Title', verifyDoc.protectedValues).text
      const actualUser = readEntryString(verifyEntry, 'UserName', verifyDoc.protectedValues).text
      const actualUrl = readEntryString(verifyEntry, 'URL', verifyDoc.protectedValues).text
      if (mutation.mode === 'create' || mutation.title !== undefined) {
        if (actualTitle !== (mutation.title ?? '').trim()) {
          throw new CredentialVaultError('kdbx_verify_failed', 'Verification failed: KeePass entry title mismatch.')
        }
      }
      if ((mutation.mode === 'create' || mutation.username !== undefined) && actualUser !== (mutation.username ?? '')) {
        throw new CredentialVaultError('kdbx_verify_failed', 'Verification failed: KeePass entry username mismatch.')
      }
      if ((mutation.mode === 'create' || mutation.url !== undefined) && actualUrl !== (mutation.url ?? '')) {
        throw new CredentialVaultError('kdbx_verify_failed', 'Verification failed: KeePass entry URL mismatch.')
      }

      verifiedEntries = extractKdbxEntries(verifyDoc, mutation.nowMs)
      if (verifiedEntries.length !== applied.expectedEntryCount) {
        throw new CredentialVaultError(
          'kdbx_verify_failed',
          'Verification failed: KeePass entry count did not match expectations.'
        )
      }
      const entryId = `kdbx:${formatKdbxUuid(applied.entryUuidBytes)}`
      const verifiedTarget = verifiedEntries.find((item) => item.id === entryId)
      if (!verifiedTarget || !buffersEqual(verifiedTarget.password, applied.expectedPassword)) {
        throw new CredentialVaultError('kdbx_verify_failed', 'Verification failed: KeePass password did not round-trip.')
      }
      keepVerified = true
    } finally {
      verifyBytes.fill(0)
      verifyDoc?.dispose()
      if (!keepVerified) zeroizeEntries(verifiedEntries)
    }

    // Narrow the TOCTOU window: confirm the original still matches right before replacing it.
    const preRenameCheck = assertUnchangedOnDisk(databasePath, expectedIdentity)
    preRenameCheck.fill(0)
    guard?.()

    try {
      renameSync(tempPath, databasePath)
      tempExists = false
      renamed = true
      fsyncDirectory(dir)
      hooks?.afterRename?.()
      const nextIdentity = computeKdbxFileIdentity(databasePath)
      return {
        entries: verifiedEntries,
        identity: nextIdentity,
        backupPath,
        entryId: `kdbx:${formatKdbxUuid(applied.entryUuidBytes)}`,
        plan: applied.plan
      }
    } catch (error) {
      zeroizeEntries(verifiedEntries)
      if (renamed && backupPath) {
        let restored = false
        try {
          restoreOriginalFromBackup(backupPath, databasePath)
          restored = true
        } catch {
          restored = false
        }
        throw new KdbxWriteRollbackError(
          restored
            ? 'KeePass write failed after replacement; the original database was restored from backup.'
            : 'KeePass write failed and automatic restore did not complete; restore the .botark-backup copy manually.',
          restored
        )
      }
      throw error
    }
  } catch (error) {
    if (error instanceof CredentialVaultError) throw error
    throw new CredentialVaultError('kdbx_write_failed', 'Could not write the KeePass database; the original file was not modified.')
  } finally {
    if (tempExists && tempPath) {
      try {
        unlinkSync(tempPath)
      } catch {
        /* best effort */
      }
    }
    originalBytes.fill(0)
    newFileBytes?.fill(0)
    applied?.expectedPassword.fill(0)
    sourceDoc?.dispose()
  }
}
