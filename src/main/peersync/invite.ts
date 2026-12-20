/**
 * Short-lived PeerSync invite tokens.
 *
 * Canonical form: `botark://peer-invite?v=1&pk&nonce&iat&exp[&label][&ep]`
 * This is not `botark://pair`, so mobile-sync `parsePairingUri` cannot redeem it.
 *
 * The token carries the peer's canonical X25519 static public key (`pk`),
 * Ed25519 signing public key (`spk`), an optional label, optional LAN/Tailscale
 * endpoint hints, issued/expiry timestamps, and a 32-byte invite secret (`nonce`).
 * That secret is the `Noise_IKpsk2` PSK for the next transport layer. Lifetime is
 * at most 10 minutes. Nothing in the token is a signature.
 *
 * `InviteReplayGuard` is invitee-side best-effort UX. It remembers `SHA-256` of
 * the secret (not the secret and not the raw token) and, at 256 entries, evicts
 * the oldest consume instead of failing closed for a day. The inviter-side
 * active-invite registry in the next layer is what enforces single-use and the
 * 10-minute TTL. Two guards on one directory re-read the ledger before each
 * write and throw `invite-ledger-conflict` instead of clobbering the other.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonStoreReadError, writeJsonAtomic } from '../jsonFile'
import { normalizePeerEndpoints } from './endpoints'
import { PeerSyncError } from './errors'
import {
  assertEd25519PublicKey,
  assertX25519PublicKey,
  bytesToBase64Url,
  decodeBase64Url,
  inviteIdFromNonce,
  peerIdFromPublicKeys
} from './keys'

export const INVITE_VERSION = 1
export const INVITE_TTL_MS = 10 * 60 * 1000
export const INVITE_MAX_CLOCK_SKEW_MS = 60 * 1000
export const INVITE_TOKEN_MAX_BYTES = 2048
export const LABEL_MAX_CODE_POINTS = 64
export const INVITE_REPLAY_RETENTION_MS = 24 * 60 * 60 * 1000
/** Invitee-side cap. The oldest consume is evicted so a full ledger does not block pairing. */
export const INVITE_LEDGER_MAX = 256
export const INVITE_LEDGER_FILE_NAME = 'invite-ledger.json'
export const INVITE_URI_PREFIX = 'botark://peer-invite?'

const MIN_TTL_MS = 1000
const LEDGER_VERSION = 1
const QUERY_KEYS = new Set(['v', 'pk', 'spk', 'nonce', 'iat', 'exp', 'label', 'ep'])
/** Cc/Cf/Zl/Zp plus U+FFFD, which URLSearchParams substitutes for invalid UTF-8. */
const FORBIDDEN_LABEL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u

export interface PeerInvite {
  version: 1
  /** Canonical 32-byte X25519 static public key. */
  staticPublicKey: Uint8Array
  /** Canonical 32-byte Ed25519 signing public key. */
  signingPublicKey: Uint8Array
  /** Fingerprint of both public keys. */
  peerId: string
  /** 32-byte invite secret. Also the Noise_IKpsk2 PSK. */
  nonce: Uint8Array
  issuedAt: number
  expiresAt: number
  label?: string
  endpoints: readonly string[]
}

export interface CreateInviteOptions {
  staticPublicKey: Uint8Array
  signingPublicKey: Uint8Array
  label?: string
  endpoints?: readonly string[]
  /** Unix milliseconds. Defaults to `Date.now()`. */
  now?: number
  /** Lifetime in milliseconds. Defaults to 10 minutes and cannot exceed it. */
  ttlMs?: number
  /** 32-byte secret. Generated when omitted. */
  nonce?: Uint8Array
}

export interface InviteReplayGuardOptions {
  directory: string
  now?: () => number
}

interface LedgerEntry {
  id: string
  expiresAt: number
  consumedAt: number
}

/** Trim a display label. Empty becomes "no label". Controls, format, and line-separator characters are rejected. */
export function normalizePeerLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined
  if (typeof label !== 'string') {
    throw new PeerSyncError('invite-malformed', 'Invite label must be a string')
  }
  if (FORBIDDEN_LABEL.test(label) || hasLoneSurrogate(label)) {
    throw new PeerSyncError('invite-malformed', 'Invite label contains forbidden characters')
  }
  const trimmed = label.trim()
  if (trimmed === '') return undefined
  if ([...trimmed].length > LABEL_MAX_CODE_POINTS || Buffer.byteLength(trimmed, 'utf8') > 256) {
    throw new PeerSyncError('invite-oversized', 'Invite label is too long')
  }
  return trimmed
}

export function createInvite(options: CreateInviteOptions): { invite: PeerInvite; token: string } {
  const staticPublicKey = copyStaticKey(options.staticPublicKey)
  const signingPublicKey = copySigningKey(options.signingPublicKey)
  const nonce = options.nonce === undefined ? new Uint8Array(randomBytes(32)) : copyNonce(options.nonce)
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? INVITE_TTL_MS
  if (!Number.isSafeInteger(now) || now < 1) {
    throw new PeerSyncError('invite-malformed', 'Invite timestamp is invalid')
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > INVITE_TTL_MS) {
    throw new PeerSyncError('invite-malformed', 'Invite lifetime must be from 1 second through 10 minutes')
  }
  const invite: PeerInvite = {
    version: INVITE_VERSION,
    staticPublicKey,
    signingPublicKey,
    peerId: peerIdFromPublicKeys(staticPublicKey, signingPublicKey),
    nonce,
    issuedAt: now,
    expiresAt: now + ttlMs,
    endpoints: normalizePeerEndpoints(options.endpoints)
  }
  const label = normalizePeerLabel(options.label)
  if (label) invite.label = label
  return { invite, token: encodeInvite(invite) }
}

export function encodeInvite(invite: PeerInvite): string {
  if (invite.version !== INVITE_VERSION) {
    throw new PeerSyncError('invite-version', 'Unsupported invite version')
  }
  assertX25519PublicKey(invite.staticPublicKey)
  assertEd25519PublicKey(invite.signingPublicKey)
  if (invite.peerId !== peerIdFromPublicKeys(invite.staticPublicKey, invite.signingPublicKey)) {
    throw new PeerSyncError('invite-malformed', 'Invite peerId does not match the public keys')
  }
  if (!(invite.nonce instanceof Uint8Array) || invite.nonce.byteLength !== 32) {
    throw new PeerSyncError('invite-malformed', 'Invite nonce must be 32 bytes')
  }
  if (!Number.isSafeInteger(invite.issuedAt) || !Number.isSafeInteger(invite.expiresAt) || invite.issuedAt < 1) {
    throw new PeerSyncError('invite-malformed', 'Invite timestamp is invalid')
  }
  const ttlMs = invite.expiresAt - invite.issuedAt
  if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > INVITE_TTL_MS) {
    throw new PeerSyncError('invite-malformed', 'Invite lifetime must be from 1 second through 10 minutes')
  }
  if (invite.label !== undefined && normalizePeerLabel(invite.label) !== invite.label) {
    throw new PeerSyncError('invite-malformed', 'Invite label is not canonical')
  }
  const endpoints = normalizePeerEndpoints(invite.endpoints)
  if (endpoints.length !== invite.endpoints.length || endpoints.some((endpoint, index) => endpoint !== invite.endpoints[index])) {
    throw new PeerSyncError('invite-endpoint', 'Invite endpoints are not canonical')
  }
  const params = new URLSearchParams()
  params.set('v', String(INVITE_VERSION))
  params.set('pk', bytesToBase64Url(invite.staticPublicKey))
  params.set('spk', bytesToBase64Url(invite.signingPublicKey))
  params.set('nonce', bytesToBase64Url(invite.nonce))
  params.set('iat', String(invite.issuedAt))
  params.set('exp', String(invite.expiresAt))
  if (invite.label) params.set('label', invite.label)
  for (const endpoint of endpoints) params.append('ep', endpoint)
  const token = `${INVITE_URI_PREFIX}${params.toString()}`
  if (Buffer.byteLength(token, 'utf8') > INVITE_TOKEN_MAX_BYTES) {
    throw new PeerSyncError('invite-oversized', 'Invite token is too long')
  }
  return token
}

/** Validate a token. Throws on an unsupported version, a bad key, expiry, or a suspicious endpoint. */
export function decodeInvite(token: string, options?: { now?: number }): PeerInvite {
  if (typeof token !== 'string' || token.length === 0 || token !== token.trim()) {
    throw new PeerSyncError('invite-malformed', 'Invite token is malformed')
  }
  if (Buffer.byteLength(token, 'utf8') > INVITE_TOKEN_MAX_BYTES) {
    throw new PeerSyncError('invite-oversized', 'Invite token is too long')
  }
  let url: URL
  try {
    url = new URL(token)
  } catch {
    throw new PeerSyncError('invite-malformed', 'Invite token is malformed')
  }
  if (url.protocol !== 'botark:' || url.hostname !== 'peer-invite' || url.username || url.password || url.port || url.hash) {
    throw new PeerSyncError('invite-malformed', 'Invite token is malformed')
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw new PeerSyncError('invite-malformed', 'Invite token is malformed')
  }
  assertDecodableQuery(url.search)
  for (const key of url.searchParams.keys()) {
    if (!QUERY_KEYS.has(key)) {
      throw new PeerSyncError('invite-malformed', 'Invite token contains an unknown field')
    }
  }
  const versionValues = url.searchParams.getAll('v')
  if (versionValues.length !== 1) {
    throw new PeerSyncError('invite-malformed', 'Invite version is missing')
  }
  if (versionValues[0] !== String(INVITE_VERSION)) {
    if (/^[0-9]+$/.test(versionValues[0]!)) {
      throw new PeerSyncError('invite-version', 'Unsupported invite version')
    }
    throw new PeerSyncError('invite-malformed', 'Invite version is malformed')
  }
  const staticPublicKey = requireBytes(url.searchParams.getAll('pk'), 32, 'public key')
  assertX25519PublicKey(staticPublicKey)
  const signingPublicKey = requireBytes(url.searchParams.getAll('spk'), 32, 'signing public key')
  assertEd25519PublicKey(signingPublicKey)
  const nonce = requireBytes(url.searchParams.getAll('nonce'), 32, 'nonce')
  const issuedAt = requireMillis(url.searchParams.getAll('iat'))
  const expiresAt = requireMillis(url.searchParams.getAll('exp'))
  if (expiresAt <= issuedAt || expiresAt - issuedAt > INVITE_TTL_MS || expiresAt - issuedAt < MIN_TTL_MS) {
    throw new PeerSyncError('invite-malformed', 'Invite lifetime must be from 1 second through 10 minutes')
  }
  const now = options?.now ?? Date.now()
  if (!Number.isSafeInteger(now) || now < 1) {
    throw new PeerSyncError('invite-malformed', 'Invite timestamp is invalid')
  }
  if (issuedAt > now + INVITE_MAX_CLOCK_SKEW_MS) {
    throw new PeerSyncError('invite-malformed', 'Invite was issued too far in the future')
  }
  if (expiresAt <= now) {
    throw new PeerSyncError('invite-expired', 'Invite has expired')
  }
  const labelValues = url.searchParams.getAll('label')
  if (labelValues.length > 1) {
    throw new PeerSyncError('invite-malformed', 'Invite label is duplicated')
  }
  let label: string | undefined
  if (labelValues.length === 1) {
    label = normalizePeerLabel(labelValues[0])
    if (!label) {
      throw new PeerSyncError('invite-malformed', 'Invite label is empty')
    }
  }
  const endpoints = normalizePeerEndpoints(url.searchParams.getAll('ep'))
  const invite: PeerInvite = {
    version: INVITE_VERSION,
    staticPublicKey,
    signingPublicKey,
    peerId: peerIdFromPublicKeys(staticPublicKey, signingPublicKey),
    nonce,
    issuedAt,
    expiresAt,
    endpoints
  }
  if (label) invite.label = label
  return invite
}

/**
 * Invitee-side replay ledger. Best-effort UX only: at `INVITE_LEDGER_MAX` the
 * oldest consume is dropped, so a busy ledger cannot block pairing for 24 hours.
 * The inviter-side active-invite registry (next layer) enforces single-use and
 * the 10-minute TTL. A corrupt ledger fails closed and is left in place.
 * A ledger that changed since this guard loaded or last wrote is left in place.
 */
export class InviteReplayGuard {
  private readonly path: string
  private readonly now: () => number
  private readonly entries = new Map<string, LedgerEntry>()
  /** Exact file text last loaded or written. Null when the file was absent. */
  private snapshot: string | null = null

  constructor(options: InviteReplayGuardOptions) {
    if (typeof options.directory !== 'string' || options.directory.trim() === '') {
      throw new PeerSyncError('store-unreadable', 'Invite ledger directory is required')
    }
    this.path = join(options.directory, INVITE_LEDGER_FILE_NAME)
    this.now = options.now ?? Date.now
    this.read()
  }

  /** Validate `token` and remember its nonce. A second consume of that nonce throws. */
  consume(token: string, now = this.now()): PeerInvite {
    if (!Number.isSafeInteger(now) || now < 1) {
      throw new PeerSyncError('invite-malformed', 'Invite timestamp is invalid')
    }
    const invite = decodeInvite(token, { now })
    const id = inviteIdFromNonce(invite.nonce)
    this.prune(now)
    const previous = this.entries.get(id)
    if (previous && !this.isStale(previous, now)) {
      throw new PeerSyncError('invite-replay', 'Invite nonce has already been consumed')
    }
    let evicted: LedgerEntry | undefined
    if (!previous && this.entries.size >= INVITE_LEDGER_MAX) {
      evicted = this.evictOldest()
    }
    this.entries.set(id, { id, expiresAt: invite.expiresAt, consumedAt: now })
    try {
      this.write()
    } catch (error) {
      if (previous) this.entries.set(id, previous)
      else this.entries.delete(id)
      if (evicted) this.entries.set(evicted.id, evicted)
      throw error
    }
    return invite
  }

  wasConsumed(nonce: Uint8Array, now = this.now()): boolean {
    const id = inviteIdFromNonce(nonce)
    this.prune(now)
    const entry = this.entries.get(id)
    return entry !== undefined && !this.isStale(entry, now)
  }

  private evictOldest(): LedgerEntry {
    let oldest: LedgerEntry | undefined
    for (const entry of this.entries.values()) {
      if (
        !oldest
        || entry.consumedAt < oldest.consumedAt
        || (entry.consumedAt === oldest.consumedAt && entry.id < oldest.id)
      ) {
        oldest = entry
      }
    }
    if (!oldest) {
      throw new PeerSyncError('invite-ledger-full', 'Invite replay ledger is full')
    }
    this.entries.delete(oldest.id)
    return oldest
  }

  private isStale(entry: LedgerEntry, now: number): boolean {
    return now >= Math.max(entry.expiresAt, entry.consumedAt + INVITE_REPLAY_RETENTION_MS)
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (this.isStale(entry, now)) this.entries.delete(id)
    }
  }

  private read(): void {
    const text = this.readSnapshot()
    this.snapshot = text
    if (text === null) return
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      throw new PeerSyncError('invite-ledger-corrupt', 'Invite replay ledger is not valid JSON')
    }
    if (isRecord(raw) && typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > LEDGER_VERSION) {
      throw new PeerSyncError('invite-ledger-version', 'Unsupported invite replay ledger version')
    }
    if (!isRecord(raw) || raw.version !== LEDGER_VERSION || !Array.isArray(raw.consumed) || Object.keys(raw).length !== 2) {
      throw new PeerSyncError('invite-ledger-corrupt', 'Invite replay ledger has an invalid shape')
    }
    if (raw.consumed.length > INVITE_LEDGER_MAX) {
      throw new PeerSyncError('invite-ledger-corrupt', 'Invite replay ledger is too large')
    }
    for (const entry of raw.consumed) {
      if (!isLedgerEntry(entry) || this.entries.has(entry.id)) {
        throw new PeerSyncError('invite-ledger-corrupt', 'Invite replay ledger has an invalid entry')
      }
      this.entries.set(entry.id, entry)
    }
  }

  private write(): void {
    if (this.readSnapshot() !== this.snapshot) {
      throw new PeerSyncError('invite-ledger-conflict', 'Invite replay ledger changed on disk; refusing to overwrite it')
    }
    const consumed = [...this.entries.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const payload = { version: LEDGER_VERSION, consumed }
    writeJsonAtomic(this.path, payload, 0o600)
    this.snapshot = JSON.stringify(payload, null, 2)
  }

  /** Bytes currently on disk, or null when the ledger file is absent. */
  private readSnapshot(): string | null {
    try {
      return readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new JsonStoreReadError(this.path, error)
    }
  }
}

/** Reject `%FF` and other invalid UTF-8 before URLSearchParams turns them into U+FFFD. */
function assertDecodableQuery(search: string): void {
  const query = search.startsWith('?') ? search.slice(1) : search
  if (query === '') return
  for (const part of query.split('&')) {
    const eq = part.indexOf('=')
    const rawKey = eq < 0 ? part : part.slice(0, eq)
    const rawValue = eq < 0 ? '' : part.slice(eq + 1)
    decodeQueryComponent(rawKey)
    decodeQueryComponent(rawValue)
  }
}

function decodeQueryComponent(text: string): void {
  let decoded: string
  try {
    decoded = decodeURIComponent(text.replace(/\+/g, '%20'))
  } catch {
    throw new PeerSyncError('invite-malformed', 'Invite token contains malformed percent-encoding')
  }
  if (decoded.includes('\uFFFD')) {
    throw new PeerSyncError('invite-malformed', 'Invite token contains malformed percent-encoding')
  }
}

function requireBytes(values: string[], size: number, label: string): Uint8Array {
  if (values.length !== 1) {
    throw new PeerSyncError('invite-malformed', `Invite ${label} is missing`)
  }
  const decoded = decodeBase64Url(values[0]!, size)
  if (!decoded) {
    throw new PeerSyncError('invite-malformed', `Invite ${label} encoding is invalid`)
  }
  return decoded
}

function requireMillis(values: string[]): number {
  if (values.length !== 1 || !/^[1-9]\d{0,15}$/.test(values[0]!)) {
    throw new PeerSyncError('invite-malformed', 'Invite timestamp is invalid')
  }
  const value = Number(values[0])
  if (!Number.isSafeInteger(value)) {
    throw new PeerSyncError('invite-malformed', 'Invite timestamp is invalid')
  }
  return value
}

function copyStaticKey(publicKey: Uint8Array): Uint8Array {
  if (!(publicKey instanceof Uint8Array)) {
    throw new PeerSyncError('public-key', 'X25519 public key must be 32 bytes')
  }
  const copy = new Uint8Array(publicKey)
  assertX25519PublicKey(copy)
  return copy
}

function copySigningKey(publicKey: Uint8Array): Uint8Array {
  if (!(publicKey instanceof Uint8Array)) {
    throw new PeerSyncError('public-key', 'Ed25519 public key must be 32 bytes')
  }
  const copy = new Uint8Array(publicKey)
  assertEd25519PublicKey(copy)
  return copy
}

function copyNonce(nonce: Uint8Array): Uint8Array {
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 32) {
    throw new PeerSyncError('invite-malformed', 'Invite nonce must be 32 bytes')
  }
  return new Uint8Array(nonce)
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function isLedgerEntry(raw: unknown): raw is LedgerEntry {
  if (!isRecord(raw) || Object.keys(raw).length !== 3) return false
  return typeof raw.id === 'string'
    && /^[A-Za-z0-9_-]{43}$/.test(raw.id)
    && Number.isSafeInteger(raw.expiresAt)
    && Number.isSafeInteger(raw.consumedAt)
    && (raw.expiresAt as number) >= 1
    && (raw.consumedAt as number) >= 1
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
