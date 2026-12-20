/**
 * Persistent paired-peer store.
 *
 * Keyed by `peerId` (the fingerprint of the pinned X25519 static key and
 * Ed25519 signing key). Both public keys are immutable. An invite is stored
 * as `pending` until `markVerified`. Only `paired` peers are eligible for
 * DMs. A revoked peer is a tombstone: `revokePeer` keeps it, and `removePeer`
 * erases it only when `confirmEraseTombstone` is set.
 *
 * A new `peerId` whose label or endpoint matches any existing record
 * (pending, paired, or revoked) is `peer-key-changed` unless the caller
 * passes `allowKeyChange: true`.
 *
 * Metadata lives in `peers.json`, written with `writeJsonAtomic` at mode
 * `0600`. A missing file is an empty store. Unparseable JSON and a record
 * that breaks the pin throw `store-corrupt` and leave the file untouched.
 * An unsupported `version` is left untouched and the constructor throws.
 * Before each write the store re-reads the file and throws `store-conflict`
 * when the bytes are no longer the ones this instance loaded or last wrote.
 *
 * `pairFromInvite` always consumes the store's replay guard (or the guard
 * passed in) after the pin and capacity checks, so a full store does not
 * burn the invite.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { normalizePeerEndpoints } from './endpoints'
import { PeerSyncError } from './errors'
import { InviteReplayGuard, decodeInvite, normalizePeerLabel } from './invite'
import {
  assertEd25519PublicKey,
  assertX25519PublicKey,
  bytesToBase64Url,
  decodeBase64Url,
  peerIdFromPublicKeys,
  safeEqualBytes
} from './keys'

export const PEER_STORE_FILE_NAME = 'peers.json'
export const PEER_STORE_MAX = 256
const FILE_VERSION = 1

export type PeerStatus = 'pending' | 'paired' | 'revoked'

export interface PeerRecord {
  peerId: string
  /** Canonical base64url of the pinned 32-byte X25519 static public key. */
  staticPublicKey: string
  /** Canonical base64url of the pinned 32-byte Ed25519 signing public key. */
  signingPublicKey: string
  label: string
  endpoints: readonly string[]
  /** `paired` is verified. `pending` must not be used for DMs. `revoked` is a tombstone. */
  status: PeerStatus
  createdAt: number
  updatedAt: number
  lastSeenAt: number | null
}

export interface AddPeerInput {
  staticPublicKey: Uint8Array
  signingPublicKey: Uint8Array
  label?: string
  endpoints?: readonly string[]
  /** Pair a revoked tombstone again. The pinned keys still cannot change. */
  restoreRevoked?: boolean
  /**
   * Insert a different peerId that reuses an existing label or endpoint.
   * Off by default: the caller must opt in, then re-verify the new keys.
   */
  allowKeyChange?: boolean
  /** `pairFromInvite` sets `pending`. Direct `addPeer` defaults to `paired`. */
  status?: 'pending' | 'paired'
  now?: number
}

export interface PairFromInviteOptions {
  restoreRevoked?: boolean
  allowKeyChange?: boolean
  /** Overrides the guard constructed with the store. Consumption is never skipped. */
  replay?: InviteReplayGuard
  now?: number
}

export interface RemovePeerOptions {
  /**
   * Required to delete a `revoked` tombstone. UI revocation must call
   * `revokePeer` so the tombstone stays and blocks a silent re-pair.
   */
  confirmEraseTombstone?: boolean
}

export interface PeerStoreOptions {
  now?: () => number
  replay?: InviteReplayGuard
}

export class PeerStore {
  private readonly path: string
  private readonly now: () => number
  private readonly replay: InviteReplayGuard
  private peers = new Map<string, PeerRecord>()
  /** Exact file text last loaded or written. Null when the file was absent. */
  private snapshot: string | null = null

  constructor(directory: string, options?: PeerStoreOptions) {
    if (typeof directory !== 'string' || directory.trim() === '') {
      throw new PeerSyncError('store-unreadable', 'PeerStore directory is required')
    }
    this.path = join(directory, PEER_STORE_FILE_NAME)
    this.now = options?.now ?? Date.now
    this.replay = options?.replay ?? new InviteReplayGuard({ directory, now: this.now })
    this.load()
  }

  /**
   * Record the peer named by an invite as `pending`.
   * An already `paired` peer with the same pinned keys is left paired
   * (`peer-exists`); the invite does not downgrade it.
   * The replay guard runs only after the pin and capacity checks succeed.
   */
  pairFromInvite(token: string, options?: PairFromInviteOptions): PeerRecord {
    const now = options?.now ?? this.now()
    const invite = decodeInvite(token, { now })
    const input: AddPeerInput = {
      staticPublicKey: invite.staticPublicKey,
      signingPublicKey: invite.signingPublicKey,
      label: invite.label,
      endpoints: invite.endpoints,
      restoreRevoked: options?.restoreRevoked,
      allowKeyChange: options?.allowKeyChange,
      status: 'pending',
      now
    }
    const planned = this.plan(input)
    if (!this.peers.has(planned.peerId) && this.peers.size >= PEER_STORE_MAX) {
      throw new PeerSyncError('store-full', 'PeerStore peer limit reached')
    }
    ;(options?.replay ?? this.replay).consume(token, now)
    return this.addPeer(input)
  }

  /** Insert a peer the caller already accepts. Defaults to `paired`, not `pending`. */
  addPeer(input: AddPeerInput): PeerRecord {
    const record = this.plan(input)
    this.commit(record)
    return cloneRecord(record)
  }

  getPeer(peerId: string): PeerRecord | null {
    const record = this.peers.get(peerId)
    return record ? cloneRecord(record) : null
  }

  getPeerByPublicKey(staticPublicKey: Uint8Array, signingPublicKey?: Uint8Array): PeerRecord | null {
    const staticKey = new Uint8Array(staticPublicKey)
    assertX25519PublicKey(staticKey)
    const staticEncoded = bytesToBase64Url(staticKey)
    let signingEncoded: string | undefined
    if (signingPublicKey !== undefined) {
      const signingKey = new Uint8Array(signingPublicKey)
      assertEd25519PublicKey(signingKey)
      signingEncoded = bytesToBase64Url(signingKey)
    }
    const matches = [...this.peers.values()].filter((record) => {
      if (record.staticPublicKey !== staticEncoded) return false
      return signingEncoded === undefined || record.signingPublicKey === signingEncoded
    })
    if (matches.length > 1) {
      throw new PeerSyncError('peer-pinned', 'More than one peer is pinned to this static public key')
    }
    const record = matches[0]
    return record ? cloneRecord(record) : null
  }

  /** Pending, paired, and revoked records, oldest first. */
  listPeers(): PeerRecord[] {
    return [...this.peers.values()]
      .map((record) => cloneRecord(record))
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.peerId, b.peerId))
  }

  /** Verified peers only. Pending and revoked records are excluded. */
  listVerifiedPeers(): PeerRecord[] {
    return this.listPeers().filter((record) => record.status === 'paired')
  }

  /**
   * Move `pending` to `paired` when both presented keys match the pin.
   * The signing key is required. Both pins are decoded once, both inputs are
   * validated, and both comparisons run before the results are combined.
   * Rejects `revoked` and a key that does not match. Already `paired` is idempotent.
   */
  markVerified(
    peerId: string,
    expectedStaticPublicKey: Uint8Array,
    expectedSigningPublicKey: Uint8Array,
    now = this.now()
  ): PeerRecord {
    const existing = this.peers.get(peerId)
    if (!existing) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    if (existing.status === 'revoked') {
      throw new PeerSyncError('peer-revoked', 'Refusing to verify a revoked peer')
    }
    const storedStatic = decodeBase64Url(existing.staticPublicKey, 32)
    const storedSigning = decodeBase64Url(existing.signingPublicKey, 32)
    if (!storedStatic || !storedSigning) {
      throw new PeerSyncError('store-corrupt', 'Stored peer public key is not canonical')
    }
    const staticIsKey = expectedStaticPublicKey instanceof Uint8Array
    const signingIsKey = expectedSigningPublicKey instanceof Uint8Array
    if (!staticIsKey) {
      throw new PeerSyncError('public-key', 'X25519 public key must be 32 bytes')
    }
    if (!signingIsKey) {
      throw new PeerSyncError('public-key', 'Ed25519 public key must be 32 bytes')
    }
    const staticKey = new Uint8Array(expectedStaticPublicKey)
    const signingKey = new Uint8Array(expectedSigningPublicKey)
    assertX25519PublicKey(staticKey)
    assertEd25519PublicKey(signingKey)
    const staticMatch = safeEqualBytes(storedStatic, staticKey)
    const signingMatch = safeEqualBytes(storedSigning, signingKey)
    // Both comparisons have already run. `&&` only joins the two booleans.
    const keysMatch = staticMatch && signingMatch
    if (!keysMatch) {
      throw new PeerSyncError('peer-pinned', 'Presented public keys do not match the pin')
    }
    if (existing.status === 'paired') return cloneRecord(existing)
    const record: PeerRecord = { ...existing, status: 'paired', updatedAt: clampedUpdatedAt(existing, now) }
    this.commit(record)
    return cloneRecord(record)
  }

  updateEndpoints(peerId: string, endpoints: readonly string[], now = this.now()): PeerRecord {
    const existing = this.requireMutable(peerId)
    const normalized = normalizePeerEndpoints(endpoints)
    const record: PeerRecord = { ...existing, endpoints: normalized, updatedAt: clampedUpdatedAt(existing, now) }
    this.commit(record)
    return cloneRecord(record)
  }

  touchLastSeen(peerId: string, at = this.now()): PeerRecord {
    const existing = this.requireMutable(peerId)
    const seenAt = requireTime(at)
    if (seenAt < existing.createdAt) {
      throw new PeerSyncError('peer-invalid', 'lastSeenAt cannot precede createdAt')
    }
    if (existing.lastSeenAt !== null && seenAt < existing.lastSeenAt) {
      throw new PeerSyncError('peer-invalid', 'lastSeenAt cannot move backwards')
    }
    if (existing.lastSeenAt === seenAt) return cloneRecord(existing)
    const record: PeerRecord = {
      ...existing,
      lastSeenAt: seenAt,
      updatedAt: clampedUpdatedAt(existing, seenAt)
    }
    this.commit(record)
    return cloneRecord(record)
  }

  /** Local tombstone. The pinned keys and the rest of the record stay. */
  revokePeer(peerId: string, now = this.now()): PeerRecord {
    const existing = this.peers.get(peerId)
    if (!existing) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    if (existing.status === 'revoked') return cloneRecord(existing)
    const record: PeerRecord = { ...existing, status: 'revoked', updatedAt: clampedUpdatedAt(existing, now) }
    this.commit(record)
    return cloneRecord(record)
  }

  /**
   * Delete a record. A `revoked` tombstone is kept unless
   * `confirmEraseTombstone` is set. Call `revokePeer` to revoke.
   */
  removePeer(peerId: string, options?: RemovePeerOptions): void {
    const existing = this.peers.get(peerId)
    if (!existing) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    if (existing.status === 'revoked' && options?.confirmEraseTombstone !== true) {
      throw new PeerSyncError('peer-revoked', 'Refusing to erase a revocation tombstone without confirmEraseTombstone')
    }
    const next = new Map(this.peers)
    next.delete(peerId)
    this.persist(next)
    this.peers = next
  }

  private plan(input: AddPeerInput): PeerRecord {
    if (!(input.staticPublicKey instanceof Uint8Array)) {
      throw new PeerSyncError('public-key', 'X25519 public key must be 32 bytes')
    }
    if (!(input.signingPublicKey instanceof Uint8Array)) {
      throw new PeerSyncError('public-key', 'Ed25519 public key must be 32 bytes')
    }
    const staticPublicKey = new Uint8Array(input.staticPublicKey)
    const signingPublicKey = new Uint8Array(input.signingPublicKey)
    assertX25519PublicKey(staticPublicKey)
    assertEd25519PublicKey(signingPublicKey)
    const peerId = peerIdFromPublicKeys(staticPublicKey, signingPublicKey)
    const staticEncoded = bytesToBase64Url(staticPublicKey)
    const signingEncoded = bytesToBase64Url(signingPublicKey)
    const now = requireTime(input.now ?? this.now())
    const label = normalizePeerLabel(input.label) ?? ''
    const endpoints = normalizePeerEndpoints(input.endpoints)
    const status: PeerStatus = input.status === 'pending' ? 'pending' : 'paired'
    const existing = this.peers.get(peerId)
    if (existing && (existing.staticPublicKey !== staticEncoded || existing.signingPublicKey !== signingEncoded)) {
      throw new PeerSyncError('peer-pinned', 'Refusing to replace the pinned public keys')
    }
    if (!existing) {
      this.assertNoKeyChange(peerId, label, endpoints, input.allowKeyChange === true)
      return {
        peerId,
        staticPublicKey: staticEncoded,
        signingPublicKey: signingEncoded,
        label,
        endpoints,
        status,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: null
      }
    }
    if (existing.status === 'paired' || existing.status === 'pending') {
      throw new PeerSyncError('peer-exists', 'Peer is already recorded')
    }
    if (input.restoreRevoked !== true) {
      throw new PeerSyncError('peer-revoked', 'Refusing to re-pair a revoked peer without an explicit restore')
    }
    const nextLabel = input.label === undefined ? existing.label : label
    const nextEndpoints = input.endpoints === undefined ? [...existing.endpoints] : endpoints
    this.assertNoKeyChange(peerId, nextLabel, nextEndpoints, input.allowKeyChange === true)
    return {
      ...existing,
      label: nextLabel,
      endpoints: nextEndpoints,
      status,
      updatedAt: clampedUpdatedAt(existing, now)
    }
  }

  private assertNoKeyChange(peerId: string, label: string, endpoints: readonly string[], allow: boolean): void {
    if (allow) return
    const collisions = [...this.peers.values()].filter((record) => {
      if (record.peerId === peerId) return false
      if (label !== '' && record.label === label) return true
      return endpoints.some((endpoint) => record.endpoints.includes(endpoint))
    })
    if (collisions.length > 0) {
      throw new PeerSyncError(
        'peer-key-changed',
        'Label or endpoint matches a different pinned identity; pass allowKeyChange to record it'
      )
    }
  }

  private requireMutable(peerId: string): PeerRecord {
    const existing = this.peers.get(peerId)
    if (!existing) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    if (existing.status === 'pending') {
      throw new PeerSyncError('peer-invalid', 'Pending peers are not verified')
    }
    if (existing.status !== 'paired') {
      throw new PeerSyncError('peer-revoked', 'Revoked peers cannot be updated')
    }
    return existing
  }

  private commit(record: PeerRecord): void {
    const next = new Map(this.peers)
    if (!next.has(record.peerId) && next.size >= PEER_STORE_MAX) {
      throw new PeerSyncError('store-full', 'PeerStore peer limit reached')
    }
    next.set(record.peerId, cloneRecord(record))
    this.persist(next)
    this.peers = next
  }

  private persist(peers: Map<string, PeerRecord>): void {
    if (this.readSnapshot() !== this.snapshot) {
      throw new PeerSyncError('store-conflict', 'PeerStore file changed on disk; refusing to overwrite it')
    }
    const payload = {
      version: FILE_VERSION,
      peers: [...peers.values()]
        .map((record) => cloneRecord(record))
        .sort((a, b) => compareText(a.peerId, b.peerId))
    }
    writeJsonAtomic(this.path, payload, 0o600)
    this.snapshot = JSON.stringify(payload, null, 2)
  }

  private load(): void {
    const text = this.readSnapshot()
    this.snapshot = text
    if (text === null) return
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      throw new PeerSyncError('store-corrupt', 'PeerStore file is not valid JSON')
    }
    if (isFutureVersion(raw)) {
      throw new PeerSyncError('store-version', 'Unsupported PeerStore file version')
    }
    const parsed = parseStore(raw)
    if (!parsed) {
      throw new PeerSyncError('store-corrupt', 'PeerStore file has an invalid record')
    }
    this.peers = parsed
  }

  /** Bytes currently on disk, or null when peers.json is absent. */
  private readSnapshot(): string | null {
    try {
      return readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new PeerSyncError('store-unreadable', 'Could not read the PeerStore file', { cause: error })
    }
  }
}

function parseStore(raw: unknown): Map<string, PeerRecord> | null {
  if (!isRecord(raw) || Object.keys(raw).length !== 2 || raw.version !== FILE_VERSION || !Array.isArray(raw.peers)) {
    return null
  }
  if (raw.peers.length > PEER_STORE_MAX) return null
  const peers = new Map<string, PeerRecord>()
  for (const entry of raw.peers) {
    const record = parseRecord(entry)
    if (!record || peers.has(record.peerId)) return null
    peers.set(record.peerId, record)
  }
  return peers
}

function parseRecord(raw: unknown): PeerRecord | null {
  if (!isRecord(raw)) return null
  const allowed = [
    'peerId',
    'staticPublicKey',
    'signingPublicKey',
    'label',
    'endpoints',
    'status',
    'createdAt',
    'updatedAt',
    'lastSeenAt'
  ]
  const keys = Object.keys(raw)
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) return null
  if (
    typeof raw.staticPublicKey !== 'string'
    || typeof raw.signingPublicKey !== 'string'
    || typeof raw.peerId !== 'string'
    || typeof raw.label !== 'string'
  ) return null
  if (raw.status !== 'pending' && raw.status !== 'paired' && raw.status !== 'revoked') return null
  if (!isTime(raw.createdAt) || !isTime(raw.updatedAt) || (raw.updatedAt as number) < (raw.createdAt as number)) return null
  if (raw.lastSeenAt !== null && (!isTime(raw.lastSeenAt) || (raw.lastSeenAt as number) < (raw.createdAt as number))) return null
  const staticPublicKey = decodeBase64Url(raw.staticPublicKey, 32)
  const signingPublicKey = decodeBase64Url(raw.signingPublicKey, 32)
  if (!staticPublicKey || !signingPublicKey) return null
  try {
    assertX25519PublicKey(staticPublicKey)
    assertEd25519PublicKey(signingPublicKey)
  } catch {
    return null
  }
  if (
    raw.peerId !== peerIdFromPublicKeys(staticPublicKey, signingPublicKey)
    || raw.staticPublicKey !== bytesToBase64Url(staticPublicKey)
    || raw.signingPublicKey !== bytesToBase64Url(signingPublicKey)
  ) return null
  if (raw.label !== '') {
    try {
      if (normalizePeerLabel(raw.label) !== raw.label) return null
    } catch {
      return null
    }
  }
  const endpointField: unknown = raw.endpoints
  if (!Array.isArray(endpointField) || endpointField.length > 8) return null
  const storedEndpoints: readonly unknown[] = endpointField
  let endpoints: string[]
  try {
    if (!storedEndpoints.every((item) => typeof item === 'string')) return null
    endpoints = normalizePeerEndpoints(storedEndpoints as string[])
  } catch {
    return null
  }
  if (endpoints.length !== storedEndpoints.length || endpoints.some((endpoint, index) => endpoint !== storedEndpoints[index])) {
    return null
  }
  return {
    peerId: raw.peerId,
    staticPublicKey: raw.staticPublicKey,
    signingPublicKey: raw.signingPublicKey,
    label: raw.label,
    endpoints,
    status: raw.status,
    createdAt: raw.createdAt as number,
    updatedAt: raw.updatedAt as number,
    lastSeenAt: raw.lastSeenAt as number | null
  }
}

function isFutureVersion(raw: unknown): boolean {
  if (!isRecord(raw) || !Object.hasOwn(raw, 'version')) return false
  return typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > FILE_VERSION
}

function cloneRecord(record: PeerRecord): PeerRecord {
  return { ...record, endpoints: [...record.endpoints] }
}

/** A rolled-back clock must not write `updatedAt < createdAt`, or the next load refuses the file. */
function clampedUpdatedAt(existing: PeerRecord, now: number): number {
  return Math.max(existing.createdAt, existing.updatedAt, requireTime(now))
}

function requireTime(value: number): number {
  if (!isTime(value)) throw new PeerSyncError('peer-invalid', 'Timestamp is invalid')
  return value
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
