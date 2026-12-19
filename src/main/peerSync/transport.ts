/**
 * Minimal pairing transport. Noise IK on `/peer/v1`, then only `pair.accept`
 * and `pair.revoke`. Bind addresses are explicit: never `0.0.0.0`.
 */
import { createServer, type Server } from 'node:http'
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
  type LocalIdentity
} from './identity'
import { INVITE_TOKEN_BYTES, type ParsedInvite } from './invite'
import type { PeerStore } from './peerStore'
import { deriveSas } from './sas'

export const MAX_FRAME_BYTES = 64 * 1024
export const HANDSHAKE_TIMEOUT_MS = 10_000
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
  acceptTimer: ReturnType<typeof setTimeout>
}

export interface TransportOptions {
  identity: LocalIdentity
  store: PeerStore
  bindHosts: string[]
  port: number
  now: () => number
  handshakeTimeoutMs?: number
  acceptTimeoutMs?: number
  onChange?: () => void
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

function encodeHello(identity: LocalIdentity, token?: Uint8Array): Uint8Array {
  const body: Record<string, unknown> = {
    v: 1,
    type: 'pair.hello',
    identity: identity.document,
    sig: encodeBase64Url(identity.sign(canonicalIdentityBytes(identity.document)))
  }
  if (token) body.token = encodeBase64Url(token)
  return new TextEncoder().encode(JSON.stringify(body))
}

function parseHello(bytes: Uint8Array, requireToken: boolean): { doc: NonNullable<ReturnType<typeof readIdentityDocument>>; sig: Uint8Array; token: Uint8Array | null } {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    throw new PeerSyncError('Handshake payload was not JSON', 'handshake')
  }
  if (!parsed || typeof parsed !== 'object') throw new PeerSyncError('Handshake payload was not JSON', 'handshake')
  const rec = parsed as Record<string, unknown>
  if (rec.v !== 1 || rec.type !== 'pair.hello') throw new PeerSyncError('Unexpected handshake payload', 'handshake')
  const doc = readIdentityDocument(rec.identity)
  if (!doc || typeof rec.sig !== 'string') throw new PeerSyncError('Identity document was rejected', 'handshake')
  const sig = decodeBase64Url(rec.sig)
  let token: Uint8Array | null = null
  if (requireToken) {
    if (typeof rec.token !== 'string') throw new PeerSyncError('Invite token missing', 'invite')
    token = decodeBase64Url(rec.token)
    if (token.length !== INVITE_TOKEN_BYTES) throw new PeerSyncError('Invite token is invalid', 'invite')
  }
  return { doc, sig, token }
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
  private identity: LocalIdentity
  private readonly store: PeerStore
  private readonly bindHosts: string[]
  private readonly now: () => number
  private readonly handshakeTimeoutMs: number
  private readonly acceptTimeoutMs: number
  private readonly onChange: () => void

  constructor(options: TransportOptions) {
    this.identity = options.identity
    this.store = options.store
    this.bindHosts = [...new Set(options.bindHosts)]
    this.port = options.port
    this.now = options.now
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    this.acceptTimeoutMs = options.acceptTimeoutMs ?? ACCEPT_TIMEOUT_MS
    this.onChange = options.onChange ?? (() => undefined)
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

  /** Swap in a renamed identity. The key pair itself does not change. */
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

  async connect(invite: ParsedInvite): Promise<void> {
    const hinted = peerIdFromPublicKey(invite.idPub)
    if (hinted === this.identity.peerId || this.blocked(hinted)) {
      throw new PeerSyncError('This peer is not allowed to pair', 'denied')
    }
    let last: unknown
    for (const endpoint of invite.hosts) {
      let ws: WebSocket
      try {
        ws = await openSocket(endpoint.host, endpoint.port, Math.min(this.handshakeTimeoutMs, 3_000))
      } catch (error) {
        last = error
        continue
      }
      try {
        await this.runInitiator(ws, invite)
        return
      } catch (error) {
        try { ws.terminate() } catch { /* ignore */ }
        throw error
      }
    }
    throw last instanceof PeerSyncError ? last : new PeerSyncError('Could not reach the invite host', 'handshake')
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
    await this.sendJson(session, { type: 'pair.accept', h, at: now, sig })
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
        await this.sendJson(session, { type: 'pair.revoke', at, sig })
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
      wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws))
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
    let session: LiveSession | null = null
    const timer = setTimeout(() => {
      if (!session) try { ws.close() } catch { /* ignore */ }
    }, this.handshakeTimeoutMs)
    timer.unref?.()
    ws.on('message', (data, isBinary) => {
      try {
        const frame = this.readFrame(data, isBinary)
        if (!session) {
          session = this.acceptHello(ws, frame)
          clearTimeout(timer)
          return
        }
        this.onTransport(session, frame)
      } catch (error) {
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
      if (!session || session.done) return
      if (session.paired) this.dropSession(session)
      else this.failSession(session)
    })
  }

  private acceptHello(ws: WebSocket, frame: Uint8Array): LiveSession {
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
    const token = hello.token!
    const remoteStatic = hs.remoteStatic()
    if (!remoteStatic || !verifyIdentityDocument(hello.doc, hello.sig, remoteStatic)) {
      this.store.noteFailure(token, this.nowSec())
      throw noted(new PeerSyncError('Identity was rejected', 'handshake'))
    }
    const idPub = decodeBase64Url(hello.doc.idPub)
    const peerId = peerIdFromPublicKey(idPub)
    if (peerId === this.identity.peerId || this.blocked(peerId)) {
      this.store.noteFailure(token, this.nowSec())
      throw noted(new PeerSyncError('This peer is not allowed to pair', 'denied'))
    }
    if (!this.store.consumeToken(token, this.nowSec())) {
      this.store.noteFailure(token, this.nowSec())
      throw noted(new PeerSyncError('Invite token was rejected', 'invite'))
    }
    const reply = hs.writeMessage(encodeHello(this.identity))
    ws.send(Buffer.from(reply))
    const [incoming, outgoing] = hs.split()
    return this.openSession(ws, {
      peerId,
      displayName: hello.doc.displayName,
      idPub,
      staticPub: new Uint8Array(remoteStatic),
      send: outgoing,
      recv: incoming,
      handshakeHash: hs.handshakeHash()
    })
  }

  private async runInitiator(ws: WebSocket, invite: ParsedInvite): Promise<void> {
    const hs = new HandshakeState({
      pattern: 'IK',
      role: 'initiator',
      prologue: peerSyncPrologue(),
      staticKey: this.identity.staticKey,
      remoteStatic: invite.staticPub
    })
    ws.send(Buffer.from(hs.writeMessage(encodeHello(this.identity, invite.token))))
    const reply = await nextFrame(ws, this.handshakeTimeoutMs)
    let payload: Uint8Array
    try {
      payload = hs.readMessage(reply)
    } catch {
      throw new PeerSyncError('Handshake failed', 'handshake')
    }
    const hello = parseHello(payload, false)
    const remoteStatic = hs.remoteStatic()
    const idPub = decodeBase64Url(hello.doc.idPub)
    if (!remoteStatic || !safeEqual(remoteStatic, invite.staticPub) || !safeEqual(idPub, invite.idPub)) {
      throw new PeerSyncError('Identity key mismatch', 'handshake')
    }
    if (!verifyIdentityDocument(hello.doc, hello.sig, remoteStatic)) {
      throw new PeerSyncError('Identity was rejected', 'handshake')
    }
    const peerId = peerIdFromPublicKey(idPub)
    if (this.blocked(peerId)) throw new PeerSyncError('This peer is not allowed to pair', 'denied')
    const [outgoing, incoming] = hs.split()
    const session = this.openSession(ws, {
      peerId,
      displayName: hello.doc.displayName,
      idPub,
      staticPub: new Uint8Array(remoteStatic),
      send: outgoing,
      recv: incoming,
      handshakeHash: hs.handshakeHash()
    })
    ws.on('message', (data, isBinary) => {
      try {
        this.onTransport(session, this.readFrame(data, isBinary))
      } catch {
        if (session.done) return
        if (session.paired) this.dropSession(session)
        else this.failSession(session)
      }
    })
    ws.on('error', () => {
      try { ws.close() } catch { /* ignore */ }
    })
    ws.on('close', () => {
      if (session.done) return
      if (session.paired) this.dropSession(session)
      else this.failSession(session)
    })
  }

  private openSession(ws: WebSocket, fields: {
    peerId: string
    displayName: string
    idPub: Uint8Array
    staticPub: Uint8Array
    send: CipherState
    recv: CipherState
    handshakeHash: Uint8Array
  }): LiveSession {
    const previous = this.sessions.get(fields.peerId)
    if (previous && !previous.paired) this.failSession(previous)
    const safety = safetyNumber(this.identity.idPub, fields.idPub)
    this.store.beginPeer({
      peerId: fields.peerId,
      idPub: encodeBase64Url(fields.idPub),
      staticPub: encodeBase64Url(fields.staticPub),
      displayName: fields.displayName,
      safetyNumber: safety
    })
    this.store.transition(fields.peerId, 'awaiting_sas')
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
      localAccepted: false,
      remoteAccepted: false,
      paired: false,
      done: false,
      establishedAt: this.now(),
      acceptTimer: setTimeout(() => {
        if (!session.paired && !session.done) this.failSession(session)
      }, this.acceptTimeoutMs)
    }
    session.acceptTimer.unref?.()
    this.sessions.set(session.peerId, session)
    this.onChange()
    return session
  }

  private onTransport(session: LiveSession, frame: Uint8Array): void {
    if (!session.recv || session.done) return
    let plain: Uint8Array
    try {
      plain = session.recv.decryptWithAd(EMPTY, frame)
    } catch {
      if (session.paired) this.dropSession(session)
      else this.failSession(session)
      return
    }
    let msg: unknown
    try {
      msg = JSON.parse(new TextDecoder().decode(plain)) as unknown
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    const rec = msg as Record<string, unknown>
    if (rec.type === 'pair.accept') this.onAccept(session, rec)
    else if (rec.type === 'pair.revoke') this.onRevoke(session, rec)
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

  private sendJson(session: LiveSession, payload: object): Promise<void> {
    if (!session.send || session.done) throw new PeerSyncError('Pairing session is gone', 'handshake')
    const plain = new TextEncoder().encode(JSON.stringify(payload))
    const frame = session.send.encryptWithAd(EMPTY, plain)
    if (frame.length > MAX_FRAME_BYTES) throw new PeerSyncError('Frame exceeds 64 KiB', 'handshake')
    return new Promise((resolve, reject) => {
      session.ws.send(Buffer.from(frame), (error) => (error ? reject(error) : resolve()))
    })
  }

  private markPaired(session: LiveSession): void {
    if (session.paired || session.done) return
    session.paired = true
    clearTimeout(session.acceptTimer)
    this.store.transition(session.peerId, 'paired')
    this.onChange()
  }

  private failSession(session: LiveSession): void {
    if (session.done) return
    const status = this.store.statusOf(session.peerId)
    this.dropSession(session)
    if (status === 'handshaking' || status === 'awaiting_sas') this.store.removePeer(session.peerId)
    this.onChange()
  }

  private dropSession(session: LiveSession): void {
    if (session.done) return
    session.done = true
    clearTimeout(session.acceptTimer)
    session.send = null
    session.recv = null
    this.sessions.delete(session.peerId)
    try { session.ws.close() } catch { /* ignore */ }
  }

  private requireSession(peerId: string): LiveSession {
    const session = this.sessions.get(peerId)
    if (!session || session.done || !session.send) throw new PeerSyncError('No pairing is waiting for confirmation', 'sas')
    return session
  }

  private blocked(peerId: string): boolean {
    const status = this.store.statusOf(peerId)
    return this.store.isDenied(peerId) || status === 'paired' || status === 'revoked' || status === 'revoked_by_peer'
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

function openSocket(host: string, port: number, timeoutMs: number): Promise<WebSocket> {
  assertBindableHost(host)
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:${port}${PEER_SYNC_PATH}`, { maxPayload: MAX_FRAME_BYTES })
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
