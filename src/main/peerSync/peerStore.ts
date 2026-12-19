/**
 * Peer and invite metadata. Private keys stay in the vault; session keys stay
 * in memory. Files are replaced atomically and mode 0600.
 */
import { join } from 'node:path'
import type { PeerStatus } from '@shared/peerSync'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { safeEqual } from '../crypto/primitives'
import { INVITE_MAX_FAILURES, tokenHash, type StoredInvite } from './invite'

export interface PeerRecord {
  peerId: string
  idPub: string
  staticPub: string
  displayName: string
  status: PeerStatus
  safetyNumber: string
  updatedAt: number
  lastAddr?: string
  presenceAddrs?: string[]
  inviteHosts?: string[]
  createdAt?: number
}

interface PeersFile {
  v: 1
  enabled: boolean
  displayName: string
  deny: string[]
  peers: PeerRecord[]
  readReceipts?: boolean
}

interface InvitesFile {
  v: 1
  invites: StoredInvite[]
}

const NEXT: Record<PeerStatus, readonly PeerStatus[]> = {
  handshaking: ['awaiting_sas', 'revoked'],
  awaiting_sas: ['paired', 'revoked', 'revoked_by_peer'],
  paired: ['revoked', 'revoked_by_peer'],
  revoked: [],
  revoked_by_peer: []
}

const STATUSES = new Set<PeerStatus>(['handshaking', 'awaiting_sas', 'paired', 'revoked', 'revoked_by_peer'])

function isPeer(value: unknown): value is PeerRecord {
  if (!value || typeof value !== 'object') return false
  const rec = value as PeerRecord
  return typeof rec.peerId === 'string'
    && typeof rec.idPub === 'string'
    && typeof rec.staticPub === 'string'
    && typeof rec.displayName === 'string'
    && STATUSES.has(rec.status)
    && typeof rec.safetyNumber === 'string'
    && typeof rec.updatedAt === 'number'
}

function sanitizePeer(peer: PeerRecord): PeerRecord {
  const next: PeerRecord = {
    peerId: peer.peerId,
    idPub: peer.idPub,
    staticPub: peer.staticPub,
    displayName: peer.displayName,
    status: peer.status,
    safetyNumber: peer.safetyNumber,
    updatedAt: peer.updatedAt
  }
  if (typeof peer.lastAddr === 'string' && peer.lastAddr.length > 0 && peer.lastAddr.length <= 200) next.lastAddr = peer.lastAddr
  if (Array.isArray(peer.presenceAddrs)) {
    next.presenceAddrs = peer.presenceAddrs.filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 200).slice(0, 8)
  }
  if (Array.isArray(peer.inviteHosts)) {
    next.inviteHosts = peer.inviteHosts.filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 200).slice(0, 8)
  }
  if (typeof peer.createdAt === 'number' && Number.isFinite(peer.createdAt)) next.createdAt = peer.createdAt
  return next
}

function isInvite(value: unknown): value is StoredInvite {
  if (!value || typeof value !== 'object') return false
  const rec = value as StoredInvite
  return typeof rec.tokenHash === 'string'
    && typeof rec.expiresAtSec === 'number'
    && typeof rec.failures === 'number'
    && typeof rec.createdAtMs === 'number'
}

export class PeerStore {
  readonly peersPath: string
  readonly invitesPath: string
  enabled = false
  displayName = 'BotArk'
  /** Read receipts are off until the owner opts in. */
  readReceipts = false
  deny: string[] = []
  peers: PeerRecord[] = []
  invites: StoredInvite[] = []

  constructor(directory: string) {
    this.peersPath = join(directory, 'peers.json')
    this.invitesPath = join(directory, 'invites.json')
  }

  load(): void {
    const peers = readJsonFile<PeersFile>(this.peersPath, {
      v: 1,
      enabled: false,
      displayName: 'BotArk',
      deny: [],
      peers: []
    }, (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
      const rec = raw as PeersFile
      return rec.v === 1 && typeof rec.enabled === 'boolean' && typeof rec.displayName === 'string'
        && Array.isArray(rec.deny) && Array.isArray(rec.peers)
    })
    const invites = readJsonFile<InvitesFile>(this.invitesPath, { v: 1, invites: [] }, (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
      const rec = raw as InvitesFile
      return rec.v === 1 && Array.isArray(rec.invites)
    })
    this.enabled = peers.enabled
    this.displayName = peers.displayName || 'BotArk'
    this.readReceipts = peers.readReceipts === true
    this.deny = peers.deny.filter((id) => typeof id === 'string')
    const kept = peers.peers.filter(isPeer).filter((peer) => peer.status !== 'handshaking' && peer.status !== 'awaiting_sas').map(sanitizePeer)
    const dropped = kept.length !== peers.peers.filter(isPeer).length
    this.peers = kept
    this.invites = invites.invites.filter(isInvite)
    if (dropped) this.flushPeers()
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    this.flushPeers()
  }

  setDisplayName(name: string): void {
    this.displayName = name
    this.flushPeers()
  }

  setReadReceipts(enabled: boolean): void {
    this.readReceipts = enabled
    this.flushPeers()
  }

  noteContact(peerId: string, patch: { lastAddr?: string; presenceAddrs?: string[]; inviteHosts?: string[] }): void {
    const peer = this.peers.find((item) => item.peerId === peerId)
    if (!peer) return
    if (patch.lastAddr) peer.lastAddr = patch.lastAddr
    if (patch.presenceAddrs) peer.presenceAddrs = patch.presenceAddrs.slice(0, 8)
    if (patch.inviteHosts) peer.inviteHosts = patch.inviteHosts.slice(0, 8)
    this.flushPeers()
  }

  noteIdentity(peerId: string, createdAt: number): void {
    const peer = this.peers.find((item) => item.peerId === peerId)
    if (!peer || peer.createdAt || !Number.isFinite(createdAt)) return
    peer.createdAt = createdAt
    this.flushPeers()
  }

  renamePeer(peerId: string, displayName: string): void {
    const peer = this.peers.find((item) => item.peerId === peerId)
    if (!peer || peer.displayName === displayName) return
    peer.displayName = displayName
    peer.updatedAt = Date.now()
    this.flushPeers()
  }

  isDenied(peerId: string): boolean {
    return this.deny.includes(peerId)
  }

  statusOf(peerId: string): PeerStatus | null {
    return this.peers.find((peer) => peer.peerId === peerId)?.status ?? null
  }

  beginPeer(record: Omit<PeerRecord, 'status' | 'updatedAt'> & { status?: PeerStatus }): PeerRecord {
    const existing = this.peers.find((peer) => peer.peerId === record.peerId)
    if (existing) throw new Error(`Peer ${record.peerId} already exists`)
    const next: PeerRecord = {
      ...record,
      status: 'handshaking',
      updatedAt: Date.now()
    }
    this.peers.push(next)
    this.flushPeers()
    return next
  }

  transition(peerId: string, status: PeerStatus): PeerRecord {
    const peer = this.peers.find((item) => item.peerId === peerId)
    if (!peer) throw new Error(`Unknown peer ${peerId}`)
    if (!NEXT[peer.status].includes(status)) {
      throw new Error(`Cannot move peer from ${peer.status} to ${status}`)
    }
    peer.status = status
    peer.updatedAt = Date.now()
    this.flushPeers()
    return peer
  }

  removePeer(peerId: string): void {
    const before = this.peers.length
    this.peers = this.peers.filter((peer) => peer.peerId !== peerId)
    if (this.peers.length !== before) this.flushPeers()
  }

  revoke(peerId: string, status: 'revoked' | 'revoked_by_peer', details?: Partial<PeerRecord>): void {
    if (!this.deny.includes(peerId)) this.deny.push(peerId)
    const peer = this.peers.find((item) => item.peerId === peerId)
    if (!peer) {
      this.peers.push({
        peerId,
        idPub: details?.idPub ?? '',
        staticPub: details?.staticPub ?? '',
        displayName: details?.displayName ?? peerId,
        status,
        safetyNumber: details?.safetyNumber ?? '',
        updatedAt: Date.now()
      })
    } else if (NEXT[peer.status].includes(status)) {
      peer.status = status
      peer.updatedAt = Date.now()
    }
    this.flushPeers()
  }

  /** Creating an invite replaces any previous one. Only the hash is stored. */
  putInvite(invite: StoredInvite): void {
    this.invites = [invite]
    this.flushInvites()
  }

  private activeInvites(nowSec: number): void {
    const before = this.invites.length
    this.invites = this.invites.filter((invite) => invite.expiresAtSec > nowSec)
    if (this.invites.length !== before) this.flushInvites()
  }

  tokenMatches(token: Uint8Array, nowSec: number): boolean {
    this.activeInvites(nowSec)
    const hash = tokenHash(token)
    return this.invites.some((invite) => safeEqual(invite.tokenHash, hash))
  }

  consumeToken(token: Uint8Array, nowSec: number): boolean {
    this.activeInvites(nowSec)
    const hash = tokenHash(token)
    const index = this.invites.findIndex((invite) => safeEqual(invite.tokenHash, hash))
    if (index < 0) return false
    this.invites.splice(index, 1)
    this.flushInvites()
    return true
  }

  noteFailure(token: Uint8Array | null, nowSec: number): void {
    this.activeInvites(nowSec)
    const hash = token ? tokenHash(token) : ''
    const matched = token ? this.invites.find((invite) => safeEqual(invite.tokenHash, hash)) : undefined
    const target = matched ?? this.invites[this.invites.length - 1]
    if (!target) return
    target.failures += 1
    if (target.failures >= INVITE_MAX_FAILURES) {
      this.invites = this.invites.filter((invite) => invite !== target)
    }
    this.flushInvites()
  }

  private flushPeers(): void {
    const payload: PeersFile = {
      v: 1,
      enabled: this.enabled,
      displayName: this.displayName,
      readReceipts: this.readReceipts,
      deny: this.deny,
      peers: this.peers
    }
    writeJsonAtomic(this.peersPath, payload, 0o600)
  }

  private flushInvites(): void {
    const payload: InvitesFile = { v: 1, invites: this.invites }
    writeJsonAtomic(this.invitesPath, payload, 0o600)
  }
}
