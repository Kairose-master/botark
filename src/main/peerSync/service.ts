/**
 * Profile-scoped PeerSync pairing. Off until the user enables it, and only
 * when the vault can encrypt the identity.
 */
import { randomBytes } from 'node:crypto'
import {
  PEER_SYNC_PORT,
  PEER_SYNC_UNAVAILABLE,
  type PeerSyncStateView
} from '@shared/peerSync'
import {
  loadOrCreateIdentity,
  normalizeDisplayName,
  type IdentityVault,
  type LocalIdentity
} from './identity'
import { INVITE_TTL_SEC, buildInviteUri, parseInviteUri, tokenHash } from './invite'
import { PeerStore } from './peerStore'
import { PeerSyncError } from './errors'
import { PeerSyncTransport, rankPeerHosts } from './transport'

export interface PeerSyncServiceOptions {
  dataDir: string
  vault: IdentityVault
  /** When set, these hosts are both bound and advertised. Tests pass loopback. */
  hosts?: string[]
  port?: number
  now?: () => number
  handshakeTimeoutMs?: number
  acceptTimeoutMs?: number
  onState?: (state: PeerSyncStateView) => void
}

export class PeerSyncService {
  private readonly store: PeerStore
  private readonly vault: IdentityVault
  private readonly explicitHosts: string[] | null
  private readonly preferredPort: number
  private readonly now: () => number
  private readonly handshakeTimeoutMs: number | undefined
  private readonly acceptTimeoutMs: number
  private readonly onState: ((state: PeerSyncStateView) => void) | undefined
  private identity: LocalIdentity | null = null
  private transport: PeerSyncTransport | null = null
  private advertised: string[] = []
  private inviteUri: string | null = null
  private inviteExpiresAtSec: number | null = null
  private loaded = false
  private encryptionAvailable = false
  private disabledReason: string | null = null

  constructor(options: PeerSyncServiceOptions) {
    this.store = new PeerStore(options.dataDir)
    this.vault = options.vault
    this.explicitHosts = options.hosts ?? null
    this.preferredPort = options.port ?? PEER_SYNC_PORT
    this.now = options.now ?? (() => Date.now())
    this.handshakeTimeoutMs = options.handshakeTimeoutMs
    this.acceptTimeoutMs = options.acceptTimeoutMs ?? 5 * 60 * 1000
    this.onState = options.onState
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.store.load()
    this.encryptionAvailable = await this.vault.encryptionAvailable()
    if (!this.encryptionAvailable) {
      this.disabledReason = PEER_SYNC_UNAVAILABLE
      if (this.store.enabled) this.store.setEnabled(false)
    }
    this.loaded = true
    if (this.store.enabled) await this.boot()
  }

  getState(): PeerSyncStateView {
    const now = this.now()
    const inviteCurrent = this.inviteExpiresAtSec !== null && this.inviteExpiresAtSec * 1000 > now
    const live = this.transport?.sessionsView() ?? []
    const peers = this.store.peers.map((peer) => {
      const session = live.find((item) => item.peerId === peer.peerId)
      return {
        peerId: peer.peerId,
        displayName: peer.displayName,
        status: peer.status,
        safetyNumber: peer.safetyNumber || null,
        sas: peer.status === 'awaiting_sas' ? session?.sas ?? null : null
      }
    })
    const pending = peers.find((peer) => peer.status === 'awaiting_sas' && peer.sas)
    const pendingSession = pending ? live.find((item) => item.peerId === pending.peerId) : undefined
    return {
      enabled: this.store.enabled && this.transport !== null,
      experimental: true,
      encryptionAvailable: this.encryptionAvailable,
      disabledReason: this.disabledReason,
      displayName: this.identity?.document.displayName ?? this.store.displayName,
      peerId: this.identity?.peerId ?? null,
      inviteUri: inviteCurrent ? this.inviteUri : null,
      inviteExpiresAtSec: inviteCurrent ? this.inviteExpiresAtSec : null,
      peers,
      pendingSas: pending && pending.sas && pendingSession
        ? {
            peerId: pending.peerId,
            displayName: pending.displayName,
            sas: pending.sas,
            safetyNumber: pending.safetyNumber ?? pendingSession.safetyNumber,
            expiresAtMs: pendingSession.establishedAt + this.acceptTimeoutMs
          }
        : null
    }
  }

  async setEnabled(enabled: boolean, displayName?: string): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (displayName !== undefined) this.store.setDisplayName(normalizeDisplayName(displayName))
    if (!enabled) {
      await this.transport?.stop()
      this.transport = null
      this.inviteUri = null
      this.inviteExpiresAtSec = null
      this.store.setEnabled(false)
      this.disabledReason = this.encryptionAvailable ? null : PEER_SYNC_UNAVAILABLE
      this.emit()
      return this.getState()
    }
    this.encryptionAvailable = await this.vault.encryptionAvailable()
    if (!this.encryptionAvailable) {
      this.disabledReason = PEER_SYNC_UNAVAILABLE
      this.store.setEnabled(false)
      this.emit()
      return this.getState()
    }
    this.disabledReason = null
    this.store.setEnabled(true)
    await this.boot()
    this.emit()
    return this.getState()
  }

  async createInvite(): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (!this.transport || !this.identity) throw new PeerSyncError('PeerSync is off', 'disabled')
    if (this.advertised.length === 0) {
      throw new PeerSyncError('No reachable LAN or Tailscale address', 'unavailable')
    }
    const token = new Uint8Array(randomBytes(INVITE_TOKEN_BYTES_SAFE))
    const expiresAtSec = Math.floor(this.now() / 1000) + INVITE_TTL_SEC
    this.store.putInvite({
      tokenHash: tokenHash(token),
      expiresAtSec,
      failures: 0,
      createdAtMs: this.now()
    })
    this.inviteUri = buildInviteUri({
      idPub: this.identity.idPub,
      staticPub: this.identity.staticPub,
      token,
      hosts: this.advertised.map((host) => ({ host, port: this.transport!.listeningPort })),
      expiresAtSec,
      displayName: this.identity.document.displayName
    })
    this.inviteExpiresAtSec = expiresAtSec
    this.emit()
    return this.getState()
  }

  async acceptInvite(uri: string): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (!this.transport || !this.identity) throw new PeerSyncError('PeerSync is off', 'disabled')
    const invite = parseInviteUri(uri)
    if (invite.expiresAtSec * 1000 <= this.now()) throw new PeerSyncError('Invite has expired', 'invite')
    await this.transport.connect(invite)
    this.emit()
    return this.getState()
  }

  async confirmSas(peerId: string): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (!this.transport) throw new PeerSyncError('PeerSync is off', 'disabled')
    await this.transport.confirm(peerId)
    this.emit()
    return this.getState()
  }

  async rejectSas(peerId: string): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (!this.transport) throw new PeerSyncError('PeerSync is off', 'disabled')
    this.transport.reject(peerId)
    this.emit()
    return this.getState()
  }

  async revoke(peerId: string): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (!this.transport) throw new PeerSyncError('PeerSync is off', 'disabled')
    await this.transport.revoke(peerId)
    this.emit()
    return this.getState()
  }

  hasLiveSession(peerId: string): boolean {
    return this.transport?.hasLiveSession(peerId) ?? false
  }

  async stop(): Promise<void> {
    await this.transport?.stop()
    this.transport = null
  }

  private async boot(): Promise<void> {
    const identity = await loadOrCreateIdentity(this.vault, this.store.displayName)
    if (!identity) {
      this.encryptionAvailable = false
      this.disabledReason = PEER_SYNC_UNAVAILABLE
      this.store.setEnabled(false)
      return
    }
    this.identity = identity
    this.store.setDisplayName(identity.document.displayName)
    if (this.transport) {
      this.transport.setIdentity(identity)
      return
    }
    const discovered = this.explicitHosts ?? rankPeerHosts()
    this.advertised = discovered.filter((host) => host !== '0.0.0.0')
    const bindHosts = this.explicitHosts ?? [...new Set(['127.0.0.1', ...this.advertised])]
    const transport = new PeerSyncTransport({
      identity,
      store: this.store,
      bindHosts,
      port: this.preferredPort,
      now: this.now,
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      acceptTimeoutMs: this.acceptTimeoutMs,
      onChange: () => this.emit()
    })
    this.transport = transport
    try {
      await transport.start()
    } catch (error) {
      this.transport = null
      throw error
    }
  }

  private emit(): void {
    this.onState?.(this.getState())
  }
}

const INVITE_TOKEN_BYTES_SAFE = 16
