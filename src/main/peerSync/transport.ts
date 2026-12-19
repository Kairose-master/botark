/**
 * PeerSync transport. Noise IK on `/peer/v1`.
 * Pairing carries `pair.accept` / `pair.revoke`. After both owners accept,
 * the same socket carries human envelopes. Paired peers resume with Noise IK;
 * revoked and denied peers are rejected. Bind addresses are never wildcards.
 */
import { createServer, type Agent, type Server } from 'node:http'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { PEER_SYNC_PATH } from '@shared/peerSync'
import { decodeBase64Url, encodeBase64Url, safeEqual } from '../crypto/primitives'
import { CipherState, HandshakeState, peerSyncPrologue } from '../crypto/noise'
import { PeerSyncError } from './errors'
import {
  canonicalIdentityBytes,
  canonicalJson,
  peerIdFromPublicKey,
  readIdentityDocument,
  safetyNumber,
  verifyIdentityDocument,
  verifySigned,
  type IdentityDocument,
  type LocalIdentity
} from './identity'
import { INVITE_TOKEN_BYTES, type ParsedInvite } from './invite'
import type { PeerStore } from './peerStore'
import { deriveSas } from './sas'
import { decodePeerUtf8 } from './taint'
import {
  ADVERTISED_CAPS,
  HANDSHAKE_TIMEOUT_MS,
  HEARTBEAT_MS,
  MAX_ENVELOPE_BYTES,
  MAX_FRAME_BYTES,
  MAX_PEER_BUFFERED_BYTES,
  NONCE_LIMIT,
  REKEY_AGE_MS,
  REKEY_EVERY,
  PreAuthLimiter,
  addressCandidates,
  ambientProxyUrl,
  negotiateFeatures,
  normalizeIp,
  parseDialTarget,
  peerSendCongested,
  peerWsAgentFor,
  tieBreak
} from './session'

export { HANDSHAKE_TIMEOUT_MS, MAX_FRAME_BYTES }
export const ACCEPT_TIMEOUT_MS = 5 * 60 * 1000
const EMPTY = new Uint8Array(0)

export interface LiveSessionView {
  peerId: string
  displayName: string
  sas: string
  safetyNumber: string
  establishedAt: number
  paired: boolean
}

interface LiveSession extends LiveSessionView {
  ws: WebSocket
  idPub: Uint8Array
  staticPub: Uint8Array
  handshakeHash: Uint8Array
  send: CipherState | null
  recv: CipherState | null
  localAccepted: boolean
  remoteAccepted: boolean
  paired: boolean
  done: boolean
  acceptTimer?: ReturnType<typeof setTimeout>
  heartbeat?: ReturnType<typeof setInterval>
  initiatedBy: string
  features: string[]
  sendCount: number
  recvCount: number
  timeRekeyed: boolean
  awaitingPong: boolean
}

interface OpenFields {
  peerId: string
  displayName: string
  idPub: Uint8Array
  staticPub: Uint8Array
  send: CipherState
  recv: CipherState
  handshakeHash: Uint8Array
  resume: boolean
  initiatedBy: string
  features: string[]
  lastAddr?: string
  createdAt?: number
}

interface HelloMessage {
  kind: 'pair.hello' | 'resume.hello'
  doc: IdentityDocument
  sig: Uint8Array
  token: Uint8Array | null
  features: string[]
}

export interface TransportOptions {
  identity: LocalIdentity
  store: PeerStore
  bindHosts: string[]
  port: number
  now: () => number
  handshakeTimeoutMs?: number
  acceptTimeoutMs?: number
  heartbeatMs?: number
  rekeyEvery?: number
  rekeyAgeMs?: number
  nonceLimit?: number
  /** `null` forces a direct socket. `undefined` uses HTTPS_PROXY / HTTP_PROXY. */
  proxyUrl?: string | null
  onChange?: () => void
  onPlain?: (peerId: string, plain: Uint8Array) => void
  onLive?: (peerId: string) => void
  onOffline?: (peerId: string) => void
}

export function assertBindableHost(host: string): void {
  if (!host || host === '0.0.0.0' || host === '::' || host === '::0') {
    throw new PeerSyncError('Refusing to bind a wildcard address', 'unavailable')
  }
}

/** LAN, then Tailscale CGNAT. Loopback, link-local, and wildcards are omitted. */
export function rankPeerHosts(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string[] {
  const scored: Array<{ ip: string; score: number }> = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      const family = entry.family as string | number
      if (family !== 'IPv4' && family !== 4) continue
      if (entry.internal) continue
      const ip = entry.address
      if (!ip || seen.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.') || ip === '0.0.0.0') continue
      seen.add(ip)
      let score = 50
      if (name === 'en0' || name === 'Wi-Fi' || name === 'wlan0') score = 10
      else if (ip.startsWith('192.168.')) score = 20
      else if (ip.startsWith('10.')) score = 25
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) score = 30
      else if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(ip)) score = 35
      scored.push({ ip, score })
    }
  }
  scored.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip))
  return scored.map((item) => item.ip)
}

function asFrame(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (Buffer.isBuffer(data)) return new Uint8Array(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(Buffer.from(data))
}

function portOf(server: Server): number {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Listener has no port')
  return address.port
}

function withinAcceptWindow(at: number, establishedAt: number, now: number, windowMs: number): boolean {
  if (!Number.isFinite(at) || !Number.isFinite(establishedAt)) return false
  if (Math.abs(now - at) > windowMs) return false
  if (now - establishedAt > windowMs) return false
  if (at + 60_000 < establishedAt) return false
  return true
}

function encodeHello(identity: LocalIdentity, token?: Uint8Array, kind: HelloMessage['kind'] = 'pair.hello'): Uint8Array {
  const body: Record<string, unknown> = {
    v: 1,
    type: kind,
    identity: identity.document,
    sig: encodeBase64Url(identity.sign(canonicalIdentityBytes(identity.document))),
    caps: ADVERTISED_CAPS
  }
  if (token && kind === 'pair.hello') body.token = encodeBase64Url(token)
  return new TextEncoder().encode(JSON.stringify(body))
}

function readFeatures(value: unknown): string[] {
  if (!value || typeof value !== 'object') return []
  const rec = value as Record<string, unknown>
  if (rec.proto !== 1 || !Array.isArray(rec.features)) return []
  return negotiateFeatures(rec.features.filter((item): item is string => typeof item === 'string'))
}

function parseHello(bytes: Uint8Array, requireToken: boolean): HelloMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(decodePeerUtf8(bytes)) as unknown
  } catch {
    throw new PeerSyncError('Handshake payload was not JSON', 'handshake')
  }
  if (!parsed || typeof parsed !== 'object') throw new PeerSyncError('Handshake payload was not JSON', 'handshake')
  const rec = parsed as Record<string, unknown>
  if (rec.v !== 1 || (rec.type !== 'pair.hello' && rec.type !== 'resume.hello')) {
    throw new PeerSyncError('Unexpected handshake payload', 'handshake')
  }
  const doc = readIdentityDocument(rec.identity)
  if (!doc || typeof rec.sig !== 'string') throw new PeerSyncError('Identity document was rejected', 'handshake')
  const sig = decodeBase64Url(rec.sig)
  let token: Uint8Array | null = null
  if (rec.type === 'pair.hello' && (requireToken || typeof rec.token === 'string')) {
    if (typeof rec.token !== 'string') throw new PeerSyncError('Invite token missing', 'invite')
    token = decodeBase64Url(rec.token)
    if (token.length !== INVITE_TOKEN_BYTES) throw new PeerSyncError('Invite token is invalid', 'invite')
  }
  return { kind: rec.type, doc, sig, token, features: readFeatures(rec.caps) }
}

function noted(error: PeerSyncError): PeerSyncError {
  error.noted = true
  return error
}

export class PeerSyncTransport {
  readonly port: number
  private boundPort = 0
  private readonly servers: Server[] = []
  private readonly sessions = new Map<string, LiveSession>()
  private readonly holds = new Map<WebSocket, string>()
  private readonly preAuth: PreAuthLimiter
  private identity: LocalIdentity
  private readonly store: PeerStore
  private readonly bindHosts: string[]
  private readonly now: () => number
  private readonly handshakeTimeoutMs: number
  private readonly acceptTimeoutMs: number
  private readonly heartbeatMs: number
  private readonly rekeyEvery: number
  private readonly rekeyAgeMs: number
  private readonly nonceLimit: number
  private readonly proxyUrl: string | null | undefined
  private readonly onChange: () => void
  private readonly onPlain?: (peerId: string, plain: Uint8Array) => void
  private readonly onLive?: (peerId: string) => void
  private readonly onOffline?: (peerId: string) => void

  constructor(options: TransportOptions) {
    this.identity = options.identity
    this.store = options.store
    this.bindHosts = [...new Set(options.bindHosts)]
    this.port = options.port
    this.now = options.now
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    this.acceptTimeoutMs = options.acceptTimeoutMs ?? ACCEPT_TIMEOUT_MS
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
    this.rekeyEvery = options.rekeyEvery ?? REKEY_EVERY
    this.rekeyAgeMs = options.rekeyAgeMs ?? REKEY_AGE_MS
    this.nonceLimit = options.nonceLimit ?? NONCE_LIMIT
    this.proxyUrl = options.proxyUrl
    this.onChange = options.onChange ?? (() => undefined)
    this.onPlain = options.onPlain
    this.onLive = options.onLive
    this.onOffline = options.onOffline
    this.preAuth = new PreAuthLimiter(this.now)
  }

  get listeningPort(): number {
    return this.boundPort
  }

  addresses(): string[] {
    return this.servers.map((server) => {
      const address = server.address()
      return address && typeof address !== 'string' ? address.address : ''
    })
  }

  sessionsView(): LiveSessionView[] {
    return [...this.sessions.values()].map((session) => ({
      peerId: session.peerId,
      displayName: session.displayName,
      sas: session.sas,
      safetyNumber: session.safetyNumber,
      establishedAt: session.establishedAt,
      paired: session.paired
    }))
  }

  hasLiveSession(peerId: string): boolean {
    const session = this.sessions.get(peerId)
    return Boolean(session && !session.done && session.send && session.recv)
  }

  initiatorOf(peerId: string): string | null {
    const session = this.sessions.get(peerId)
    if (!session || session.done) return null
    return session.initiatedBy
  }

  featuresOf(peerId: string): string[] {
    const session = this.sessions.get(peerId)
    if (!session || session.done || !session.paired) return []
    return [...session.features]
  }

  setIdentity(identity: LocalIdentity): void {
    if (identity.peerId !== this.identity.peerId) throw new Error('PeerSync identity changed')
    this.identity = identity
  }

  async start(): Promise<number> {
    if (this.bindHosts.length === 0) throw new PeerSyncError('No bind address', 'unavailable')
    for (const host of this.bindHosts) assertBindableHost(host)
    if (this.port === 0) {
      const first = await this.listen(this.bindHosts[0]!, 0)
      this.servers.push(first)
      this.boundPort = portOf(first)
      for (const host of this.bindHosts.slice(1)) this.servers.push(await this.listen(host, this.boundPort))
      return this.boundPort
    }
    let lastError: unknown
    for (let port = this.port; port < this.port + 20; port += 1) {
      const opened: Server[] = []
      try {
        for (const host of this.bindHosts) opened.push(await this.listen(host, port))
        this.servers.push(...opened)
        this.boundPort = port
        return port
      } catch (error) {
        lastError = error
        await Promise.all(opened.map((server) => closeServer(server)))
      }
    }
    throw lastError instanceof Error ? lastError : new PeerSyncError('No free PeerSync port', 'unavailable')
  }

  async stop(): Promise<void> {
    for (const session of [...this.sessions.values()]) this.dropSession(session)
    const servers = this.servers.splice(0)
    await Promise.all(servers.map((server) => closeServer(server)))
    this.boundPort = 0
  }

  /** Close the live socket without revoking the peer. */
  sever(peerId: string): void {
    const session = this.sessions.get(peerId)
    if (session) this.dropSession(session)
  }

  async connect(invite: ParsedInvite): Promise<void> {
    const hinted = peerIdFromPublicKey(invite.idPub)
    if (hinted === this.identity.peerId || this.pairingBlocked(hinted)) {
      throw new PeerSyncError('This peer is not allowed to pair', 'denied')
    }
    let last: unknown
    for (const endpoint of invite.hosts) {
      let ws: WebSocket
      try {
        ws = await openSocket(endpoint.host, endpoint.port, Math.min(this.handshakeTimeoutMs, 3_000), this.agentFor(endpoint.host))
      } catch (error) {
        last = error
        continue
      }
      try {
        await this.runInitiator(ws, invite, dialKey(endpoint.host, endpoint.port))
        return
      } catch (error) {
        try { ws.terminate() } catch { /* ignore */ }
        throw error
      }
    }
    throw last instanceof PeerSyncError ? last : new PeerSyncError('Could not reach the invite host', 'handshake')
  }

  /** Resume a paired peer. Revoked and denied peers are refused. */
  async resume(peerId: string): Promise<boolean> {
    if (this.pairingBlocked(peerId) && this.store.statusOf(peerId) !== 'paired') return false
    if (this.store.isDenied(peerId) || this.store.statusOf(peerId) !== 'paired') return false
    if (this.hasLiveSession(peerId)) return true
    const peer = this.store.peers.find((item) => item.peerId === peerId)
    if (!peer) return false
    let staticPub: Uint8Array
    try {
      staticPub = decodeBase64Url(peer.staticPub)
    } catch {
      return false
    }
    const targets = addressCandidates({
      last: peer.lastAddr,
      presence: peer.presenceAddrs,
      invite: peer.inviteHosts
    })
    for (const target of targets) {
      if (this.hasLiveSession(peerId)) return true
      const dial = parseDialTarget(target)
      if (!dial) continue
      let ws: WebSocket
      try {
        ws = await openSocket(dial.host, dial.port, Math.min(this.handshakeTimeoutMs, 3_000), this.agentFor(dial.host))
      } catch {
        continue
      }
      try {
        await this.runResume(ws, staticPub, dialKey(dial.host, dial.port))
        return true
      } catch {
        try { ws.terminate() } catch { /* ignore */ }
        if (this.hasLiveSession(peerId)) return true
      }
    }
    return false
  }

  async sendEnvelope(peerId: string, envelope: object): Promise<boolean> {
    const session = this.sessions.get(peerId)
    if (!session || session.done || !session.paired || !session.send) return false
    try {
      await this.sendPayload(session, envelope)
      return !session.done
    } catch {
      return false
    }
  }

  async confirm(peerId: string): Promise<void> {
    const session = this.requireSession(peerId)
    if (session.paired) return
    const now = this.now()
    if (!withinAcceptWindow(now, session.establishedAt, now, this.acceptTimeoutMs)) {
      this.failSession(session)
      throw new PeerSyncError('Pairing confirmation timed out', 'timeout')
    }
    const h = encodeBase64Url(session.handshakeHash)
    const sig = encodeBase64Url(this.identity.sign(canonicalJson({ at: now, h, type: 'pair.accept' })))
    await this.sendPayload(session, { type: 'pair.accept', h, at: now, sig })
    session.localAccepted = true
    if (session.remoteAccepted) this.markPaired(session)
    else this.onChange()
  }

  reject(peerId: string): void {
    this.failSession(this.requireSession(peerId))
  }

  async revoke(peerId: string): Promise<void> {
    const session = this.sessions.get(peerId)
    if (session?.send && !session.done) {
      try {
        const at = this.now()
        const sig = encodeBase64Url(this.identity.sign(canonicalJson({ at, type: 'pair.revoke' })))
        await this.sendPayload(session, { type: 'pair.revoke', at, sig })
      } catch {
        /* The peer is already offline. Local revoke still proceeds. */
      }
    }
    const details = session
      ? {
          idPub: encodeBase64Url(session.idPub),
          staticPub: encodeBase64Url(session.staticPub),
          displayName: session.displayName,
          safetyNumber: session.safetyNumber
        }
      : undefined
    if (session) this.dropSession(session)
    this.store.revoke(peerId, 'revoked', details)
    this.onChange()
  }

  private agentFor(host: string): Agent | undefined {
    const proxy = this.proxyUrl === null ? undefined : (this.proxyUrl ?? ambientProxyUrl())
    return peerWsAgentFor(host, proxy)
  }

  private async listen(host: string, port: number): Promise<Server> {
    assertBindableHost(host)
    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })
    server.on('upgrade', (req, socket, head) => {
      let pathname = ''
      try {
        pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        socket.destroy()
        return
      }
      if (pathname !== PEER_SYNC_PATH) {
        socket.destroy()
        return
      }
      const ip = normalizeIp(req.socket.remoteAddress) || 'unknown'
      if (!this.preAuth.tryAcquire(ip)) {
        try {
          socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        } catch {
          /* ignore */
        }
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.holds.set(ws, ip)
        this.onConnection(ws)
      })
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('error', onError)
        reject(error)
      }
      server.once('error', onError)
      server.listen(port, host, () => {
        server.off('error', onError)
        resolve()
      })
    })
    return server
  }

  private onConnection(ws: WebSocket): void {
    let session: LiveSession | undefined
    let greeted = false
    const timer = setTimeout(() => {
      if (!session) try { ws.close() } catch { /* ignore */ }
    }, this.handshakeTimeoutMs)
    timer.unref?.()
    ws.on('message', (data, isBinary) => {
      try {
        const frame = this.readFrame(data, isBinary)
        if (!greeted) {
          greeted = true
          try {
            session = this.acceptHello(ws, frame) ?? undefined
          } finally {
            this.releaseHold(ws)
          }
          clearTimeout(timer)
          if (!session) {
            try { ws.close() } catch { /* ignore */ }
          }
          return
        }
        if (!session) return
        this.onTransport(session, frame)
      } catch (error) {
        this.releaseHold(ws)
        if (!(error instanceof PeerSyncError) || !error.noted) {
          try { this.store.noteFailure(null, this.nowSec()) } catch { /* ignore */ }
        }
        try { ws.close() } catch { /* ignore */ }
      }
    })
    ws.on('error', () => {
      try { ws.close() } catch { /* ignore */ }
    })
    ws.on('close', () => {
      clearTimeout(timer)
      this.releaseHold(ws)
      if (!session || session.done) return
      if (this.sessions.get(session.peerId) !== session) {
        session.done = true
        return
      }
      if (session.paired) this.lose(session)
      else this.failSession(session)
    })
  }

  private acceptHello(ws: WebSocket, frame: Uint8Array): LiveSession | null {
    const hs = new HandshakeState({
      pattern: 'IK',
      role: 'responder',
      prologue: peerSyncPrologue(),
      staticKey: this.identity.staticKey
    })
    let payload: Uint8Array
    try {
      payload = hs.readMessage(frame)
    } catch {
      throw new PeerSyncError('Handshake failed', 'handshake')
    }
    const hello = parseHello(payload, true)
    if (hello.kind === 'resume.hello') return this.acceptResume(ws, hs, hello)
    return this.acceptPair(ws, hs, hello)
  }

  private acceptPair(ws: WebSocket, hs: HandshakeState, hello: HelloMessage): LiveSession | null {
    const token = hello.token
    if (!token) throw new PeerSyncError('Invite token missing', 'invite')
    const remoteStatic = hs.remoteStatic()
    if (!remoteStatic || !verifyIdentityDocument(hello.doc, hello.sig, remoteStatic)) {
      this.store.noteFailure(token, this.nowSec())
      throw noted(new PeerSyncError('Identity was rejected', 'handshake'))
    }
    const idPub = decodeBase64Url(hello.doc.idPub)
    const peerId = peerIdFromPublicKey(idPub)
    if (peerId === this.identity.peerId || this.pairingBlocked(peerId)) {
      this.store.noteFailure(token, this.nowSec())
      throw noted(new PeerSyncError('This peer is not allowed to pair', 'denied'))
    }
    if (!this.store.consumeToken(token, this.nowSec())) {
      this.store.noteFailure(token, this.nowSec())
      throw noted(new PeerSyncError('Invite token was rejected', 'invite'))
    }
    const reply = hs.writeMessage(encodeHello(this.identity))
    ws.send(Buffer.from(reply), { binary: true })
    const [incoming, outgoing] = hs.split()
    return this.openSession(ws, {
      peerId,
      displayName: hello.doc.displayName,
      idPub,
      staticPub: new Uint8Array(remoteStatic),
      send: outgoing,
      recv: incoming,
      handshakeHash: hs.handshakeHash(),
      resume: false,
      initiatedBy: peerId,
      features: hello.features,
      createdAt: hello.doc.createdAt
    })
  }

  private acceptResume(ws: WebSocket, hs: HandshakeState, hello: HelloMessage): LiveSession | null {
    const remoteStatic = hs.remoteStatic()
    const idPub = decodeBase64Url(hello.doc.idPub)
    const peerId = peerIdFromPublicKey(idPub)
    const peer = this.store.peers.find((item) => item.peerId === peerId)
    const storedStatic = peer ? safeDecode(peer.staticPub) : null
    const storedId = peer ? safeDecode(peer.idPub) : null
    if (
      !peer
      || peer.status !== 'paired'
      || this.store.isDenied(peerId)
      || !remoteStatic
      || !storedStatic
      || !storedId
      || !safeEqual(remoteStatic, storedStatic)
      || !safeEqual(idPub, storedId)
      || !verifyIdentityDocument(hello.doc, hello.sig, remoteStatic)
    ) {
      throw noted(new PeerSyncError('This peer is not allowed to resume', 'denied'))
    }
    const existing = this.sessions.get(peerId)
    if (existing && !existing.done) {
      if (tieBreak(existing.initiatedBy, peerId) === 'existing') {
        try { ws.close() } catch { /* ignore */ }
        return null
      }
      this.dropSession(existing)
    }
    const reply = hs.writeMessage(encodeHello(this.identity, undefined, 'resume.hello'))
    ws.send(Buffer.from(reply), { binary: true })
    const [incoming, outgoing] = hs.split()
    this.store.renamePeer(peerId, hello.doc.displayName)
    return this.openSession(ws, {
      peerId,
      displayName: hello.doc.displayName,
      idPub,
      staticPub: new Uint8Array(remoteStatic),
      send: outgoing,
      recv: incoming,
      handshakeHash: hs.handshakeHash(),
      resume: true,
      initiatedBy: peerId,
      features: hello.features,
      createdAt: hello.doc.createdAt
    })
  }

  private async runInitiator(ws: WebSocket, invite: ParsedInvite, lastAddr: string): Promise<void> {
    const hs = new HandshakeState({
      pattern: 'IK',
      role: 'initiator',
      prologue: peerSyncPrologue(),
      staticKey: this.identity.staticKey,
      remoteStatic: invite.staticPub
    })
    ws.send(Buffer.from(hs.writeMessage(encodeHello(this.identity, invite.token))), { binary: true })
    const reply = await nextFrame(ws, this.handshakeTimeoutMs)
    let payload: Uint8Array
    try {
      payload = hs.readMessage(reply)
    } catch {
      throw new PeerSyncError('Handshake failed', 'handshake')
    }
    const hello = parseHello(payload, false)
    if (hello.kind !== 'pair.hello') throw new PeerSyncError('Unexpected handshake payload', 'handshake')
    const remoteStatic = hs.remoteStatic()
    const idPub = decodeBase64Url(hello.doc.idPub)
    if (!remoteStatic || !safeEqual(remoteStatic, invite.staticPub) || !safeEqual(idPub, invite.idPub)) {
      throw new PeerSyncError('Identity key mismatch', 'handshake')
    }
    if (!verifyIdentityDocument(hello.doc, hello.sig, remoteStatic)) {
      throw new PeerSyncError('Identity was rejected', 'handshake')
    }
    const peerId = peerIdFromPublicKey(idPub)
    if (this.pairingBlocked(peerId)) throw new PeerSyncError('This peer is not allowed to pair', 'denied')
    const [outgoing, incoming] = hs.split()
    const session = this.openSession(ws, {
      peerId,
      displayName: hello.doc.displayName,
      idPub,
      staticPub: new Uint8Array(remoteStatic),
      send: outgoing,
      recv: incoming,
      handshakeHash: hs.handshakeHash(),
      resume: false,
      initiatedBy: this.identity.peerId,
      features: hello.features,
      lastAddr,
      createdAt: hello.doc.createdAt
    })
    if (!session) throw new PeerSyncError('Duplicate session closed', 'handshake')
    this.store.noteContact(peerId, {
      lastAddr,
      inviteHosts: invite.hosts.map((endpoint) => dialKey(endpoint.host, endpoint.port))
    })
    this.attach(ws, session)
  }

  private async runResume(ws: WebSocket, staticPub: Uint8Array, lastAddr: string): Promise<void> {
    const hs = new HandshakeState({
      pattern: 'IK',
      role: 'initiator',
      prologue: peerSyncPrologue(),
      staticKey: this.identity.staticKey,
      remoteStatic: staticPub
    })
    ws.send(Buffer.from(hs.writeMessage(encodeHello(this.identity, undefined, 'resume.hello'))), { binary: true })
    const reply = await nextFrame(ws, Math.min(this.handshakeTimeoutMs, 3_000))
    let payload: Uint8Array
    try {
      payload = hs.readMessage(reply)
    } catch {
      throw new PeerSyncError('Handshake failed', 'handshake')
    }
    const hello = parseHello(payload, false)
    if (hello.kind !== 'resume.hello') throw noted(new PeerSyncError('Unexpected handshake payload', 'handshake'))
    const remoteStatic = hs.remoteStatic()
    const idPub = decodeBase64Url(hello.doc.idPub)
    if (!remoteStatic || !safeEqual(remoteStatic, staticPub)) {
      throw noted(new PeerSyncError('Identity key mismatch', 'handshake'))
    }
    if (!verifyIdentityDocument(hello.doc, hello.sig, remoteStatic)) {
      throw noted(new PeerSyncError('Identity was rejected', 'handshake'))
    }
    const peerId = peerIdFromPublicKey(idPub)
    if (this.store.isDenied(peerId) || this.store.statusOf(peerId) !== 'paired') {
      throw noted(new PeerSyncError('This peer is not allowed to resume', 'denied'))
    }
    const [outgoing, incoming] = hs.split()
    const session = this.openSession(ws, {
      peerId,
      displayName: hello.doc.displayName,
      idPub,
      staticPub: new Uint8Array(remoteStatic),
      send: outgoing,
      recv: incoming,
      handshakeHash: hs.handshakeHash(),
      resume: true,
      initiatedBy: this.identity.peerId,
      features: hello.features,
      lastAddr,
      createdAt: hello.doc.createdAt
    })
    if (!session) {
      try { ws.close() } catch { /* ignore */ }
      if (this.hasLiveSession(peerId)) return
      throw noted(new PeerSyncError('Duplicate session closed', 'handshake'))
    }
    this.store.noteContact(peerId, { lastAddr })
    this.attach(ws, session)
  }

  private attach(ws: WebSocket, session: LiveSession): void {
    ws.on('message', (data, isBinary) => {
      try {
        this.onTransport(session, this.readFrame(data, isBinary))
      } catch {
        if (session.done) return
        if (this.sessions.get(session.peerId) !== session) return
        if (session.paired) this.lose(session)
        else this.failSession(session)
      }
    })
    ws.on('error', () => {
      try { ws.close() } catch { /* ignore */ }
    })
    ws.on('close', () => {
      if (session.done) return
      if (this.sessions.get(session.peerId) !== session) {
        session.done = true
        return
      }
      if (session.paired) this.lose(session)
      else this.failSession(session)
    })
  }

  private openSession(ws: WebSocket, fields: OpenFields): LiveSession | null {
    const previous = this.sessions.get(fields.peerId)
    if (previous && !previous.done) {
      if (!previous.paired || !fields.resume) {
        if (previous.paired) this.dropSession(previous)
        else this.failSession(previous)
      } else if (tieBreak(previous.initiatedBy, fields.initiatedBy) === 'existing') {
        try { ws.close() } catch { /* ignore */ }
        return null
      } else {
        this.dropSession(previous)
      }
    }
    const safety = safetyNumber(this.identity.idPub, fields.idPub)
    if (!fields.resume) {
      this.store.beginPeer({
        peerId: fields.peerId,
        idPub: encodeBase64Url(fields.idPub),
        staticPub: encodeBase64Url(fields.staticPub),
        displayName: fields.displayName,
        safetyNumber: safety,
        createdAt: fields.createdAt
      })
      this.store.transition(fields.peerId, 'awaiting_sas')
    } else if (fields.createdAt) {
      this.store.noteIdentity(fields.peerId, fields.createdAt)
    }
    if (fields.resume && (this.store.statusOf(fields.peerId) !== 'paired' || this.store.isDenied(fields.peerId))) {
      try { ws.close() } catch { /* ignore */ }
      return null
    }
    const session: LiveSession = {
      ws,
      peerId: fields.peerId,
      displayName: fields.displayName,
      idPub: fields.idPub,
      staticPub: fields.staticPub,
      sas: deriveSas(fields.handshakeHash),
      safetyNumber: safety,
      handshakeHash: fields.handshakeHash,
      send: fields.send,
      recv: fields.recv,
      localAccepted: fields.resume,
      remoteAccepted: fields.resume,
      paired: fields.resume,
      done: false,
      establishedAt: this.now(),
      initiatedBy: fields.initiatedBy,
      features: fields.features,
      sendCount: 0,
      recvCount: 0,
      timeRekeyed: false,
      awaitingPong: false
    }
    if (!fields.resume) {
      session.acceptTimer = setTimeout(() => {
        if (!session.paired && !session.done) this.failSession(session)
      }, this.acceptTimeoutMs)
      session.acceptTimer.unref?.()
    }
    this.sessions.set(session.peerId, session)
    if (fields.lastAddr) this.store.noteContact(session.peerId, { lastAddr: fields.lastAddr })
    if (fields.resume) this.armHeartbeat(session)
    this.onChange()
    if (fields.resume) this.emitLive(session)
    return session
  }

  private onTransport(session: LiveSession, frame: Uint8Array): void {
    const opened = this.openFrame(session, frame)
    if (!opened || session.done) return
    const { plain, json } = opened
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      if (session.paired) this.deliver(session, plain)
      return
    }
    const rec = json as Record<string, unknown>
    if (rec.type === 'pair.accept') {
      this.onAccept(session, rec)
      return
    }
    if (rec.type === 'pair.revoke') {
      this.onRevoke(session, rec)
      return
    }
    if (rec.type === 'session.rekey') {
      session.send?.rekey()
      session.recv?.rekey()
      session.timeRekeyed = true
      session.establishedAt = this.now()
      return
    }
    if (!session.paired) return
    this.deliver(session, plain)
  }

  private deliver(session: LiveSession, plain: Uint8Array): void {
    try {
      this.onPlain?.(session.peerId, plain)
    } catch {
      /* A bad envelope must not take down the socket. */
    }
  }

  private onAccept(session: LiveSession, rec: Record<string, unknown>): void {
    if (session.done || typeof rec.h !== 'string' || typeof rec.at !== 'number' || typeof rec.sig !== 'string') return
    const signature = decodeBase64Url(rec.sig)
    if (!verifySigned(session.idPub, { at: rec.at, h: rec.h, type: 'pair.accept' }, signature)) return
    let presented: Uint8Array
    try {
      presented = decodeBase64Url(rec.h)
    } catch {
      this.failSession(session)
      return
    }
    if (!safeEqual(presented, session.handshakeHash)) {
      this.failSession(session)
      return
    }
    if (!withinAcceptWindow(rec.at, session.establishedAt, this.now(), this.acceptTimeoutMs)) {
      this.failSession(session)
      return
    }
    session.remoteAccepted = true
    if (session.localAccepted) this.markPaired(session)
    else this.onChange()
  }

  private onRevoke(session: LiveSession, rec: Record<string, unknown>): void {
    if (session.done || typeof rec.at !== 'number' || typeof rec.sig !== 'string') return
    if (!verifySigned(session.idPub, { at: rec.at, type: 'pair.revoke' }, decodeBase64Url(rec.sig))) return
    const peerId = session.peerId
    this.dropSession(session)
    this.store.revoke(peerId, 'revoked_by_peer')
    this.onChange()
  }

  private async sendPayload(session: LiveSession, payload: object): Promise<void> {
    await this.maybeTimeRekey(session)
    if (!session.send || session.done) throw new PeerSyncError('Pairing session is gone', 'handshake')
    if (session.sendCount >= this.nonceLimit || session.recvCount >= this.nonceLimit) {
      this.lose(session)
      throw new PeerSyncError('Session needs a new handshake', 'handshake')
    }
    const frame = this.encrypt(session, payload)
    await this.transmit(session, frame)
  }

  private encrypt(session: LiveSession, payload: object): Uint8Array {
    if (!session.send || session.done) throw new PeerSyncError('Pairing session is gone', 'handshake')
    const plain = new TextEncoder().encode(JSON.stringify(payload))
    if (plain.length > MAX_ENVELOPE_BYTES && (payload as { type?: unknown }).type !== 'session.rekey') {
      throw new PeerSyncError('Envelope exceeds 48 KiB', 'envelope')
    }
    const frame = session.send.encryptWithAd(EMPTY, plain)
    session.sendCount += 1
    if (this.rekeyEvery > 0 && session.sendCount % this.rekeyEvery === 0) session.send.rekey()
    if (frame.length > MAX_FRAME_BYTES) throw new PeerSyncError('Frame exceeds 64 KiB', 'handshake')
    return frame
  }

  private async maybeTimeRekey(session: LiveSession): Promise<void> {
    if (session.timeRekeyed || session.done || !session.send) return
    if (this.now() - session.establishedAt < this.rekeyAgeMs) return
    const frame = this.encrypt(session, { type: 'session.rekey', at: this.now() })
    await this.transmit(session, frame)
    session.send?.rekey()
    session.recv?.rekey()
    session.timeRekeyed = true
    session.establishedAt = this.now()
  }

  private transmit(session: LiveSession, frame: Uint8Array): Promise<void> {
    if (session.ws.readyState !== WebSocket.OPEN || peerSendCongested(session.ws.bufferedAmount)) {
      return Promise.reject(new PeerSyncError('Peer socket is congested', 'unavailable'))
    }
    if (session.ws.bufferedAmount + frame.byteLength > MAX_PEER_BUFFERED_BYTES && session.ws.bufferedAmount > 0) {
      return Promise.reject(new PeerSyncError('Peer socket is congested', 'unavailable'))
    }
    return new Promise((resolve, reject) => {
      session.ws.send(Buffer.from(frame), { binary: true }, (error) => (error ? reject(error) : resolve()))
    })
  }

  private openFrame(session: LiveSession, frame: Uint8Array): { plain: Uint8Array; json: unknown } | null {
    if (!session.recv || session.done) return null
    if (session.recvCount >= this.nonceLimit) {
      this.lose(session)
      return null
    }
    let plain: Uint8Array
    try {
      plain = session.recv.decryptWithAd(EMPTY, frame)
    } catch {
      this.lose(session)
      return null
    }
    session.recvCount += 1
    if (session.recv && this.rekeyEvery > 0 && session.recvCount % this.rekeyEvery === 0) session.recv.rekey()
    let json: unknown = null
    try {
      json = JSON.parse(decodePeerUtf8(plain)) as unknown
    } catch {
      json = null
    }
    return { plain, json }
  }

  private markPaired(session: LiveSession): void {
    if (session.paired || session.done) return
    session.paired = true
    if (session.acceptTimer) clearTimeout(session.acceptTimer)
    this.store.transition(session.peerId, 'paired')
    this.armHeartbeat(session)
    this.onChange()
    this.emitLive(session)
  }

  private emitLive(session: LiveSession): void {
    queueMicrotask(() => {
      if (!session.done && session.paired && this.sessions.get(session.peerId) === session) this.onLive?.(session.peerId)
    })
  }

  private armHeartbeat(session: LiveSession): void {
    if (session.heartbeat) clearInterval(session.heartbeat)
    session.ws.on('pong', () => {
      session.awaitingPong = false
    })
    session.heartbeat = setInterval(() => {
      if (session.done || this.sessions.get(session.peerId) !== session) return
      if (session.ws.readyState !== WebSocket.OPEN || session.awaitingPong || peerSendCongested(session.ws.bufferedAmount)) {
        this.lose(session)
        return
      }
      session.awaitingPong = true
      try {
        session.ws.ping()
      } catch {
        this.lose(session)
      }
    }, this.heartbeatMs)
    session.heartbeat.unref?.()
  }

  private failSession(session: LiveSession): void {
    if (session.done) return
    const status = this.store.statusOf(session.peerId)
    this.dropSession(session)
    if (status === 'handshaking' || status === 'awaiting_sas') this.store.removePeer(session.peerId)
    this.onChange()
  }

  private lose(session: LiveSession): void {
    if (session.done) return
    const peerId = session.peerId
    const paired = session.paired
    const current = this.sessions.get(peerId) === session
    this.dropSession(session)
    if (current && paired && this.store.statusOf(peerId) === 'paired' && !this.store.isDenied(peerId)) {
      this.onOffline?.(peerId)
    }
  }

  private dropSession(session: LiveSession): void {
    if (session.done) return
    session.done = true
    if (session.acceptTimer) clearTimeout(session.acceptTimer)
    if (session.heartbeat) clearInterval(session.heartbeat)
    session.send?.destroy()
    session.recv?.destroy()
    session.send = null
    session.recv = null
    session.handshakeHash.fill(0)
    if (this.sessions.get(session.peerId) === session) this.sessions.delete(session.peerId)
    try { session.ws.close() } catch { /* ignore */ }
  }

  private requireSession(peerId: string): LiveSession {
    const session = this.sessions.get(peerId)
    if (!session || session.done || !session.send) throw new PeerSyncError('No pairing is waiting for confirmation', 'sas')
    return session
  }

  private pairingBlocked(peerId: string): boolean {
    const status = this.store.statusOf(peerId)
    return this.store.isDenied(peerId) || status === 'paired' || status === 'revoked' || status === 'revoked_by_peer'
  }

  private releaseHold(ws: WebSocket): void {
    const ip = this.holds.get(ws)
    if (!ip) return
    this.holds.delete(ws)
    this.preAuth.release(ip)
  }

  private readFrame(data: RawData, isBinary: boolean): Uint8Array {
    if (!isBinary) throw new PeerSyncError('Expected a binary frame', 'handshake')
    const frame = asFrame(data)
    if (frame.length < 1 || frame.length > MAX_FRAME_BYTES) throw new PeerSyncError('Frame exceeds 64 KiB', 'handshake')
    return frame
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000)
  }
}

function dialKey(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function safeDecode(value: string): Uint8Array | null {
  try {
    const bytes = decodeBase64Url(value)
    return bytes.length === 32 ? bytes : null
  } catch {
    return null
  }
}

function openSocket(host: string, port: number, timeoutMs: number, agent?: Agent): Promise<WebSocket> {
  assertBindableHost(host)
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host.includes(':') ? `[${host}]` : host}:${port}${PEER_SYNC_PATH}`, {
      maxPayload: MAX_FRAME_BYTES,
      agent
    })
    const timer = setTimeout(() => {
      cleanup()
      try { ws.terminate() } catch { /* ignore */ }
      reject(new PeerSyncError('Timed out connecting', 'timeout'))
    }, timeoutMs)
    timer.unref?.()
    const cleanup = () => {
      clearTimeout(timer)
      ws.off('open', onOpen)
      ws.off('error', onError)
    }
    const onOpen = () => {
      cleanup()
      resolve(ws)
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    ws.once('open', onOpen)
    ws.once('error', onError)
  })
}

function nextFrame(ws: WebSocket, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new PeerSyncError('Handshake timed out', 'timeout'))
    }, timeoutMs)
    timer.unref?.()
    const cleanup = () => {
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('close', onClose)
    }
    const onMessage = (data: RawData, isBinary: boolean) => {
      cleanup()
      if (!isBinary) {
        reject(new PeerSyncError('Expected a binary frame', 'handshake'))
        return
      }
      const frame = asFrame(data)
      if (frame.length < 1 || frame.length > MAX_FRAME_BYTES) {
        reject(new PeerSyncError('Frame exceeds 64 KiB', 'handshake'))
        return
      }
      resolve(frame)
    }
    const onClose = () => {
      cleanup()
      reject(new PeerSyncError('Connection closed during handshake', 'handshake'))
    }
    ws.on('message', onMessage)
    ws.on('close', onClose)
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
  })
}
