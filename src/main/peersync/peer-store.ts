/**
 * Persistent paired-peer store.
 *
 * Keyed by `peerId` (the fingerprint of the pinned 32-byte X25519 static
 * public key). The public key is immutable: a later invite cannot replace it,
 * and a revoked peer is not silently paired again. Metadata lives in
 * `peers.json`, written with `writeJsonAtomic` at mode `0600`.
 *
 * A missing file is an empty store. Unparseable JSON and records that break
 * the key pin are moved aside (the bytes are kept) and the store comes up
 * empty. An unsupported `version` is left untouched and the constructor throws,
 * so a newer file is not rewritten as v1.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import { normalizePeerEndpoints } from './endpoints'
import { PeerSyncError } from './errors'
import { InviteReplayGuard, decodeInvite, normalizePeerLabel } from './invite'
import { assertX25519PublicKey, bytesToBase64Url, decodeBase64Url, peerIdFromPublicKey } from './keys'

export const PEER_STORE_FILE_NAME = 'peers.json'
export const PEER_STORE_MAX = 256
const FILE_VERSION = 1

export type PeerStatus = 'paired' | 'revoked'

export interface PeerRecord {
  peerId: string
  /** Canonical base64url of the pinned 32-byte static public key. */
  staticPublicKey: string
  label: string
  endpoints: readonly string[]
  status: PeerStatus
  createdAt: number
  updatedAt: number
  lastSeenAt: number | null
}

export interface AddPeerInput {
  publicKey: Uint8Array
  label?: string
  endpoints?: readonly string[]
  /** Pair a revoked tombstone again. The pinned key still cannot change. */
  restoreRevoked?: boolean
  now?: number
}

export interface PairFromInviteOptions {
  restoreRevoked?: boolean
  replay?: InviteReplayGuard
  now?: number
}

export interface PeerStoreOptions {
  now?: () => number
}

export class PeerStore {
  private readonly path: string
  private readonly now: () => number
  private peers = new Map<string, PeerRecord>()

  constructor(directory: string, options?: PeerStoreOptions) {
    if (typeof directory !== 'string' || directory.trim() === '') {
      throw new PeerSyncError('store-unreadable', 'PeerStore directory is required')
    }
    this.path = join(directory, PEER_STORE_FILE_NAME)
    this.now = options?.now ?? Date.now
    this.load()
  }

  /**
   * Pair the peer named by an invite.
   * When `replay` is set, the invite nonce is consumed only after the pin and
   * capacity checks succeed, and before the peer record is written.
   */
  pairFromInvite(token: string, options?: PairFromInviteOptions): PeerRecord {
    const now = options?.now ?? this.now()
    const invite = decodeInvite(token, { now })
    const input: AddPeerInput = {
      publicKey: invite.publicKey,
      label: invite.label,
      endpoints: invite.endpoints,
      restoreRevoked: options?.restoreRevoked,
      now
    }
    const planned = this.plan(input)
    if (!this.peers.has(planned.peerId) && this.peers.size >= PEER_STORE_MAX) {
      throw new PeerSyncError('store-full', 'PeerStore peer limit reached')
    }
    options?.replay?.consume(token, now)
    return this.addPeer(input)
  }

  addPeer(input: AddPeerInput): PeerRecord {
    const record = this.plan(input)
    this.commit(record)
    return cloneRecord(record)
  }

  getPeer(peerId: string): PeerRecord | null {
    const record = this.peers.get(peerId)
    return record ? cloneRecord(record) : null
  }

  getPeerByPublicKey(publicKey: Uint8Array): PeerRecord | null {
    const copy = new Uint8Array(publicKey)
    assertX25519PublicKey(copy)
    const record = this.peers.get(peerIdFromPublicKey(copy))
    if (!record) return null
    if (record.staticPublicKey !== bytesToBase64Url(copy)) {
      throw new PeerSyncError('peer-pinned', 'Pinned static public key does not match peerId')
    }
    return cloneRecord(record)
  }

  /** Paired peers and revoked tombstones, oldest first. */
  listPeers(): PeerRecord[] {
    return [...this.peers.values()]
      .map((record) => cloneRecord(record))
      .sort((a, b) => a.createdAt - b.createdAt || compareText(a.peerId, b.peerId))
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

  /** Local tombstone. The pinned key and the rest of the record stay. */
  revokePeer(peerId: string, now = this.now()): PeerRecord {
    const existing = this.peers.get(peerId)
    if (!existing) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    if (existing.status === 'revoked') return cloneRecord(existing)
    const record: PeerRecord = { ...existing, status: 'revoked', updatedAt: clampedUpdatedAt(existing, now) }
    this.commit(record)
    return cloneRecord(record)
  }

  removePeer(peerId: string): void {
    if (!this.peers.has(peerId)) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    const next = new Map(this.peers)
    next.delete(peerId)
    this.persist(next)
    this.peers = next
  }

  private plan(input: AddPeerInput): PeerRecord {
    if (!(input.publicKey instanceof Uint8Array)) {
      throw new PeerSyncError('public-key', 'X25519 public key must be 32 bytes')
    }
    const publicKey = new Uint8Array(input.publicKey)
    assertX25519PublicKey(publicKey)
    const peerId = peerIdFromPublicKey(publicKey)
    const encoded = bytesToBase64Url(publicKey)
    const now = requireTime(input.now ?? this.now())
    const existing = this.peers.get(peerId)
    if (existing && existing.staticPublicKey !== encoded) {
      throw new PeerSyncError('peer-pinned', 'Refusing to replace the pinned static public key')
    }
    if (!existing) {
      return {
        peerId,
        staticPublicKey: encoded,
        label: normalizePeerLabel(input.label) ?? '',
        endpoints: normalizePeerEndpoints(input.endpoints),
        status: 'paired',
        createdAt: now,
        updatedAt: now,
        lastSeenAt: null
      }
    }
    if (existing.status === 'paired') {
      throw new PeerSyncError('peer-exists', 'Peer is already paired')
    }
    if (input.restoreRevoked !== true) {
      throw new PeerSyncError('peer-revoked', 'Refusing to re-pair a revoked peer without an explicit restore')
    }
    return {
      ...existing,
      label: input.label === undefined ? existing.label : (normalizePeerLabel(input.label) ?? existing.label),
      endpoints: input.endpoints === undefined ? [...existing.endpoints] : normalizePeerEndpoints(input.endpoints),
      status: 'paired',
      updatedAt: clampedUpdatedAt(existing, now)
    }
  }

  private requireMutable(peerId: string): PeerRecord {
    const existing = this.peers.get(peerId)
    if (!existing) throw new PeerSyncError('peer-not-found', 'Peer was not found')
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
    const payload = {
      version: FILE_VERSION,
      peers: [...peers.values()]
        .map((record) => cloneRecord(record))
        .sort((a, b) => compareText(a.peerId, b.peerId))
    }
    writeJsonAtomic(this.path, payload, 0o600)
  }

  private load(): void {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new PeerSyncError('store-unreadable', 'Could not read the PeerStore file', { cause: error })
    }
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      this.quarantine()
      return
    }
    if (isFutureVersion(raw)) {
      throw new PeerSyncError('store-version', 'Unsupported PeerStore file version')
    }
    const parsed = parseStore(raw)
    if (!parsed) {
      this.quarantine()
      return
    }
    this.peers = parsed
  }

  private quarantine(): void {
    const dest = `${this.path}.corrupt-${Date.now()}-${randomBytes(3).toString('hex')}`
    try {
      renameSync(this.path, dest)
    } catch (error) {
      throw new PeerSyncError('store-unreadable', 'Could not quarantine a corrupt PeerStore file', { cause: error })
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
  const allowed = ['peerId', 'staticPublicKey', 'label', 'endpoints', 'status', 'createdAt', 'updatedAt', 'lastSeenAt']
  const keys = Object.keys(raw)
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) return null
  if (typeof raw.staticPublicKey !== 'string' || typeof raw.peerId !== 'string' || typeof raw.label !== 'string') return null
  if (raw.status !== 'paired' && raw.status !== 'revoked') return null
  if (!isTime(raw.createdAt) || !isTime(raw.updatedAt) || (raw.updatedAt as number) < (raw.createdAt as number)) return null
  if (raw.lastSeenAt !== null && (!isTime(raw.lastSeenAt) || (raw.lastSeenAt as number) < (raw.createdAt as number))) return null
  const publicKey = decodeBase64Url(raw.staticPublicKey, 32)
  if (!publicKey) return null
  try {
    assertX25519PublicKey(publicKey)
  } catch {
    return null
  }
  if (raw.peerId !== peerIdFromPublicKey(publicKey) || raw.staticPublicKey !== bytesToBase64Url(publicKey)) return null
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

/** A rolled-back clock must not write `updatedAt < createdAt`, or the next load quarantines the store. */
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
