/**
 * Profile-scoped PeerSync. Off until the user enables it, and only when the
 * vault can encrypt the identity. Human DMs stay inside this service: local
 * bots never read or answer them.
 */
import { randomBytes } from 'node:crypto'
import {
  PEER_SYNC_PORT,
  PEER_SYNC_UNAVAILABLE,
  type PeerDmView,
  type PeerEnvelope,
  type PeerRoomBotDraft,
  type PeerRoomMessageView,
  type PeerRoomSummary,
  type PeerRoomView,
  type PeerSyncStateView
} from '@shared/peerSync'
import {
  loadOrCreateIdentity,
  normalizeDisplayName,
  type IdentityVault,
  type LocalIdentity
} from './identity'
import { INVITE_TTL_SEC, buildInviteUri, parseInviteUri, tokenHash } from './invite'
import { PeerMailbox } from './mailbox'
import { PeerStore } from './peerStore'
import { PeerSyncError } from './errors'
import { RoomManager, type RoomManagerDeps } from './rooms/roomManager'
import { addressCandidates, backoffMs } from './session'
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
  rekeyEvery?: number
  /** When false, a dropped paired socket stays down until `reconnect`. */
  autoReconnect?: boolean
  onState?: (state: PeerSyncStateView) => void
  onDm?: (peerId: string) => void
  onRoom?: (roomId: string) => void
  runLocalBot?: RoomManagerDeps['runLocalBot']
}

export class PeerSyncService {
  private readonly store: PeerStore
  private readonly vault: IdentityVault
  private readonly explicitHosts: string[] | null
  private readonly preferredPort: number
  private readonly now: () => number
  private readonly handshakeTimeoutMs: number | undefined
  private readonly acceptTimeoutMs: number
  private readonly rekeyEvery: number | undefined
  private readonly autoReconnect: boolean
  private readonly onState: ((state: PeerSyncStateView) => void) | undefined
  private readonly onDm: ((peerId: string) => void) | undefined
  private readonly onRoom: ((roomId: string) => void) | undefined
  private readonly mailbox: PeerMailbox
  private readonly rooms: RoomManager
  private readonly roomFaults: string[] = []
  private identity: LocalIdentity | null = null
  private transport: PeerSyncTransport | null = null
  private advertised: string[] = []
  private inviteUri: string | null = null
  private inviteExpiresAtSec: number | null = null
  private loaded = false
  private encryptionAvailable = false
  private disabledReason: string | null = null
  private closing = false
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly reconnectAttempts = new Map<string, number>()
  private sweepTimer: ReturnType<typeof setInterval> | undefined

  constructor(options: PeerSyncServiceOptions) {
    this.store = new PeerStore(options.dataDir)
    this.vault = options.vault
    this.explicitHosts = options.hosts ?? null
    this.preferredPort = options.port ?? PEER_SYNC_PORT
    this.now = options.now ?? (() => Date.now())
    this.handshakeTimeoutMs = options.handshakeTimeoutMs
    this.acceptTimeoutMs = options.acceptTimeoutMs ?? 5 * 60 * 1000
    this.rekeyEvery = options.rekeyEvery
    this.autoReconnect = options.autoReconnect !== false
    this.onState = options.onState
    this.onDm = options.onDm
    this.onRoom = options.onRoom
    this.rooms = new RoomManager({
      directory: options.dataDir,
      vault: options.vault,
      now: this.now,
      self: () => this.identity,
      readReceipts: () => this.store.readReceipts,
      peer: (peerId) => {
        const peer = this.store.peers.find((item) => item.peerId === peerId)
        if (!peer || peer.status !== 'paired' || this.store.isDenied(peerId)) return null
        return {
          peerId: peer.peerId,
          idPub: peer.idPub,
          staticPub: peer.staticPub,
          displayName: peer.displayName,
          createdAt: peer.createdAt,
          updatedAt: peer.updatedAt
        }
      },
      send: (peerId, envelope) => this.transport?.sendEnvelope(peerId, envelope) ?? Promise.resolve(false),
      isOnline: (peerId) => this.transport?.hasLiveSession(peerId) ?? false,
      featuresOf: (peerId) => this.transport?.featuresOf(peerId) ?? [],
      onRoom: (roomId) => this.onRoom?.(roomId),
      onFault: (_roomId, reason) => {
        this.roomFaults.push(reason)
      },
      runLocalBot: options.runLocalBot
    })
    this.mailbox = new PeerMailbox({
      directory: options.dataDir,
      vault: options.vault,
      now: this.now,
      readReceipts: () => this.store.readReceipts,
      localPeerId: () => this.identity?.peerId ?? null,
      displayName: () => this.identity?.document.displayName ?? this.store.displayName,
      addresses: () => this.selfAddresses(),
      send: (peerId, envelope) => this.transport?.sendEnvelope(peerId, envelope) ?? Promise.resolve(false),
      isOnline: (peerId) => this.transport?.hasLiveSession(peerId) ?? false,
      featuresOf: (peerId) => this.transport?.featuresOf(peerId) ?? [],
      onDm: (peerId) => this.onDm?.(peerId),
      onRoom: (peerId, envelope) => this.rooms.handle(peerId, envelope),
      notePresence: (peerId, addrs, displayName) => {
        this.store.noteContact(peerId, { presenceAddrs: addrs })
        this.store.renamePeer(peerId, displayName)
        this.emit()
      }
    })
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

  get listeningPort(): number {
    return this.transport?.listeningPort ?? 0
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
        sas: peer.status === 'awaiting_sas' ? session?.sas ?? null : null,
        online: peer.status === 'paired' && (this.transport?.hasLiveSession(peer.peerId) ?? false)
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
        : null,
      readReceipts: this.store.readReceipts
    }
  }

  async setEnabled(enabled: boolean, displayName?: string): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    if (displayName !== undefined) this.store.setDisplayName(normalizeDisplayName(displayName))
    if (!enabled) {
      this.closing = true
      this.clearReconnects()
      await this.transport?.stop()
      this.transport = null
      this.inviteUri = null
      this.inviteExpiresAtSec = null
      this.store.setEnabled(false)
      this.disabledReason = this.encryptionAvailable ? null : PEER_SYNC_UNAVAILABLE
      this.emit()
      return this.getState()
    }
    this.closing = false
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

  async setReadReceipts(enabled: boolean): Promise<PeerSyncStateView> {
    await this.ensureLoaded()
    this.store.setReadReceipts(enabled)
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
    this.clearReconnect(peerId)
    await this.transport.revoke(peerId)
    this.emit()
    return this.getState()
  }

  sendDm(peerId: string, text: string): Promise<PeerDmView> {
    this.requirePairable(peerId)
    return this.mailbox.sendText(peerId, text)
  }

  listDm(peerId: string): Promise<PeerDmView[]> {
    return this.mailbox.list(peerId)
  }

  retryDm(peerId: string, id: string): Promise<PeerDmView | null> {
    this.requirePairable(peerId)
    return this.mailbox.retry(peerId, id)
  }

  markDmRead(peerId: string): Promise<void> {
    return this.mailbox.markRead(peerId)
  }

  async listRooms(): Promise<PeerRoomSummary[]> {
    await this.ensureLoaded()
    if (!this.identity) return []
    return this.rooms.list()
  }

  async getRoom(roomId: string): Promise<PeerRoomView | null> {
    await this.ensureLoaded()
    if (!this.identity) return null
    return this.rooms.get(roomId)
  }

  async createRoom(name: string, peerIds: readonly string[]): Promise<PeerRoomView> {
    this.requireEnabled()
    for (const peerId of peerIds) this.requirePairable(peerId)
    return this.rooms.create(name, peerIds)
  }

  renameRoom(roomId: string, name: string): Promise<PeerRoomView> {
    this.requireEnabled()
    return this.rooms.rename(roomId, name)
  }

  inviteToRoom(roomId: string, peerId: string): Promise<PeerRoomView> {
    this.requireEnabled()
    this.requirePairable(peerId)
    return this.rooms.invite(roomId, peerId)
  }

  kickFromRoom(roomId: string, peerId: string): Promise<PeerRoomView> {
    this.requireEnabled()
    return this.rooms.kick(roomId, peerId)
  }

  leaveRoom(roomId: string, successor?: string): Promise<PeerRoomView> {
    this.requireEnabled()
    return this.rooms.leave(roomId, successor)
  }

  proposeRoom(roomId: string, peerId: string): Promise<void> {
    this.requireEnabled()
    return this.rooms.propose(roomId, peerId)
  }

  sendRoom(roomId: string, text: string, options?: { replyTo?: string; forwardId?: string }): Promise<PeerRoomMessageView> {
    this.requireEnabled()
    return this.rooms.sendText(roomId, text, options)
  }

  setRoomBots(roomId: string, bots: readonly PeerRoomBotDraft[]): Promise<PeerRoomView> {
    this.requireEnabled()
    return this.rooms.setBots(roomId, bots)
  }

  setRoomMuted(roomId: string, muted: boolean): Promise<PeerRoomView> {
    this.requireEnabled()
    return this.rooms.setMuted(roomId, muted)
  }

  setRoomArchived(roomId: string, archived: boolean): Promise<PeerRoomView> {
    this.requireEnabled()
    return this.rooms.setArchived(roomId, archived)
  }

  markRoomRead(roomId: string): Promise<void> {
    return this.rooms.markRead(roomId)
  }

  /** Test seam. Sends an already-built envelope on a paired Noise session. */
  sendRaw(peerId: string, envelope: PeerEnvelope): Promise<boolean> {
    return this.transport?.sendEnvelope(peerId, envelope) ?? Promise.resolve(false)
  }

  drainRoomFaults(): string[] {
    return this.roomFaults.splice(0)
  }

  hasLiveSession(peerId: string): boolean {
    return this.transport?.hasLiveSession(peerId) ?? false
  }

  connectionInitiator(peerId: string): string | null {
    return this.transport?.initiatorOf(peerId) ?? null
  }

  dialTargets(peerId: string): string[] {
    const peer = this.store.peers.find((item) => item.peerId === peerId)
    if (!peer) return []
    return addressCandidates({ last: peer.lastAddr, presence: peer.presenceAddrs, invite: peer.inviteHosts })
  }

  /** Drop the live socket and leave the peer paired. */
  sever(peerId: string): void {
    this.transport?.sever(peerId)
  }

  reconnect(peerId: string): Promise<boolean> {
    return this.tryReconnect(peerId)
  }

  async stop(): Promise<void> {
    this.closing = true
    this.clearReconnects()
    this.clearSweep()
    await this.transport?.stop()
    this.transport = null
  }

  private requireEnabled(): void {
    if (!this.transport || !this.store.enabled || !this.identity) throw new PeerSyncError('PeerSync is off', 'disabled')
  }

  private requirePairable(peerId: string): void {
    if (!this.transport || !this.store.enabled) throw new PeerSyncError('PeerSync is off', 'disabled')
    if (this.store.statusOf(peerId) !== 'paired' || this.store.isDenied(peerId)) {
      throw new PeerSyncError('That peer is not paired', 'denied')
    }
  }

  private selfAddresses(): string[] {
    const port = this.transport?.listeningPort ?? 0
    if (!port) return []
    return this.advertised.map((host) => `${host}:${port}`)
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
      rekeyEvery: this.rekeyEvery,
      onChange: () => this.emit(),
      onPlain: (peerId, plain) => {
        void this.mailbox.handle(peerId, plain).catch(() => undefined)
      },
      onLive: (peerId) => {
        this.reconnectAttempts.delete(peerId)
        this.clearReconnect(peerId)
        void this.mailbox.onLive(peerId).catch(() => undefined)
        void this.rooms.onPeerLive(peerId).catch(() => undefined)
        this.emit()
      },
      onOffline: (peerId) => {
        this.emit()
        if (!this.autoReconnect || this.closing || !this.store.enabled) return
        if (this.store.statusOf(peerId) !== 'paired' || this.store.isDenied(peerId)) return
        this.scheduleReconnect(peerId)
      }
    })
    this.transport = transport
    try {
      await transport.start()
    } catch (error) {
      this.transport = null
      throw error
    }
    this.armSweep()
    if (this.autoReconnect) {
      for (const peer of this.store.peers) {
        if (peer.status === 'paired' && !this.store.isDenied(peer.peerId)) this.scheduleReconnect(peer.peerId)
      }
    }
  }

  private scheduleReconnect(peerId: string): void {
    if (this.closing || this.reconnectTimers.has(peerId)) return
    if (this.transport?.hasLiveSession(peerId)) return
    const attempt = this.reconnectAttempts.get(peerId) ?? 0
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(peerId)
      void this.tryReconnect(peerId)
    }, backoffMs(attempt))
    timer.unref?.()
    this.reconnectTimers.set(peerId, timer)
  }

  private async tryReconnect(peerId: string): Promise<boolean> {
    if (this.closing || !this.transport || this.store.statusOf(peerId) !== 'paired' || this.store.isDenied(peerId)) {
      return false
    }
    if (this.transport.hasLiveSession(peerId)) {
      this.reconnectAttempts.delete(peerId)
      return true
    }
    const ok = await this.transport.resume(peerId)
    if (ok) {
      this.reconnectAttempts.delete(peerId)
      return true
    }
    const attempt = (this.reconnectAttempts.get(peerId) ?? 0) + 1
    this.reconnectAttempts.set(peerId, attempt)
    if (this.autoReconnect) this.scheduleReconnect(peerId)
    return false
  }

  private clearReconnect(peerId: string): void {
    const timer = this.reconnectTimers.get(peerId)
    if (timer) clearTimeout(timer)
    this.reconnectTimers.delete(peerId)
  }

  private clearReconnects(): void {
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer)
    this.reconnectTimers.clear()
  }

  private armSweep(): void {
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => {
      void this.mailbox.sweep().catch(() => undefined)
    }, 5_000)
    this.sweepTimer.unref?.()
  }

  private clearSweep(): void {
    if (!this.sweepTimer) return
    clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
  }

  private emit(): void {
    this.onState?.(this.getState())
  }
}

const INVITE_TOKEN_BYTES_SAFE = 16
