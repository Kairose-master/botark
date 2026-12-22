/**
 * Standalone opaque ciphertext micro-relay.
 *
 * Zero accounts, zero vault, zero persistence. A registered peer can send an
 * opaque frame to another currently connected peerId. The relay forwards the
 * bytes and forgets them. It never writes a file and never inspects Noise.
 */
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { PeerSyncError } from '../errors'
import { PEER_SYNC_MAX_PAYLOAD } from '../limits'
import {
  RELAY_PATH,
  resolveRelayLimits,
  RollingBytes,
  RollingWindow,
  type RelayLimitOverrides,
  type RelayLimits
} from './limits'
import {
  decodeControlText,
  decodeRelayFrame,
  encodeChallenge,
  encodeOk,
  encodeRelayFrame,
  newChallengeNonce,
  RELAY_RECV,
  RELAY_SEND,
  verifyRegistration
} from './protocol'

export interface OpaqueRelayOptions extends RelayLimitOverrides {
  host?: string
  port?: number
  now?: () => number
}

interface Session {
  ws: WebSocket
  ip: string
  nonce: Uint8Array | null
  peerId: string | null
  registered: boolean
  handshakeTimer: ReturnType<typeof setTimeout> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  senderFrames: RollingWindow
}

export class OpaqueRelay {
  readonly limits: RelayLimits
  readonly host: string
  private readonly now: () => number
  private readonly requestedPort: number
  private http: HttpServer | null = null
  private wss: WebSocketServer | null = null
  private portValue: number | null = null
  private readonly sessions = new Set<Session>()
  private readonly mailboxes = new Map<string, Session>()
  private readonly ipAttempts = new Map<string, number[]>()
  private readonly ipConnections = new Map<string, number>()
  private readonly ipFrames = new Map<string, RollingWindow>()
  private readonly recipientFrames = new Map<string, RollingWindow>()
  private readonly recipientBytes = new Map<string, RollingBytes>()
  /** Test observation. Always empty: a forwarded payload is not retained. */
  readonly retained: Uint8Array[] = []
  forwarded = 0

  constructor(options: OpaqueRelayOptions = {}) {
    this.limits = resolveRelayLimits(options)
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.now = options.now ?? Date.now
  }

  get port(): number | null {
    return this.portValue
  }

  get url(): string | null {
    if (this.portValue === null) return null
    const host = this.host.includes(':') ? `[${this.host}]` : this.host
    return `ws://${host}:${this.portValue}${RELAY_PATH}`
  }

  get connectionCount(): number {
    return this.sessions.size
  }

  mailboxCount(): number {
    return this.mailboxes.size
  }

  async start(): Promise<void> {
    if (this.http) return
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.limits.maxPayload,
      perMessageDeflate: false,
      skipUTF8Validation: true
    })
    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head))
    this.http = server
    this.portValue = await listen(server, this.requestedPort, this.host)
  }

  async stop(): Promise<void> {
    for (const session of [...this.sessions]) this.closeSession(session)
    this.sessions.clear()
    this.mailboxes.clear()
    const sockets = this.wss
    this.wss = null
    const http = this.http
    this.http = null
    this.portValue = null
    if (sockets) {
      for (const client of sockets.clients) terminateQuietly(client)
      await new Promise<void>((resolve) => sockets.close(() => resolve()))
    }
    if (http) await new Promise<void>((resolve) => http.close(() => resolve()))
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = req.url ?? ''
    if (!this.wss || url !== RELAY_PATH) {
      socket.destroy()
      return
    }
    if (!upgradeHeadersAllow(req)) {
      socket.destroy()
      return
    }
    const ip = remoteAddress(req.socket.remoteAddress)
    if (this.sessions.size >= this.limits.maxConnections) {
      socket.destroy()
      return
    }
    if ((this.ipConnections.get(ip) ?? 0) >= this.limits.ipConnectionCap) {
      socket.destroy()
      return
    }
    if (!this.admitIp(ip)) {
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, ip))
  }

  private accept(ws: WebSocket, ip: string): void {
    const session: Session = {
      ws,
      ip,
      nonce: newChallengeNonce(),
      peerId: null,
      registered: false,
      handshakeTimer: null,
      idleTimer: null,
      senderFrames: new RollingWindow(this.now, this.limits.windowMs, this.limits.senderFrameCap)
    }
    this.sessions.add(session)
    this.ipConnections.set(ip, (this.ipConnections.get(ip) ?? 0) + 1)
    session.handshakeTimer = setTimeout(() => this.closeSession(session), this.limits.handshakeTimeoutMs)
    ws.on('message', (data, isBinary) => this.onMessage(session, data, isBinary))
    ws.on('close', () => this.closeSession(session))
    ws.on('error', () => this.closeSession(session))
    try {
      ws.send(encodeChallenge(session.nonce!))
    } catch {
      this.closeSession(session)
    }
  }

  private onMessage(session: Session, data: RawData, isBinary: boolean): void {
    if (!this.sessions.has(session) || session.ws.readyState !== WebSocket.OPEN) return
    const bytes = toBytes(data)
    if (bytes.byteLength > this.limits.maxPayload) {
      this.closeSession(session)
      return
    }
    if (!session.registered) {
      if (isBinary) {
        this.closeSession(session)
        return
      }
      this.finishRegister(session, bytes)
      return
    }
    if (!isBinary) {
      this.closeSession(session)
      return
    }
    this.forward(session, bytes)
  }

  private finishRegister(session: Session, bytes: Uint8Array): void {
    if (!session.nonce) {
      this.closeSession(session)
      return
    }
    let text: string
    try {
      text = decodeControlText(bytes)
      const verified = verifyRegistration(text, session.nonce, this.now())
      session.nonce.fill(0)
      session.nonce = null
      const previous = this.mailboxes.get(verified.peerId)
      if (previous && previous !== session) this.closeSession(previous)
      session.peerId = verified.peerId
      session.registered = true
      this.mailboxes.set(verified.peerId, session)
      if (session.handshakeTimer) {
        clearTimeout(session.handshakeTimer)
        session.handshakeTimer = null
      }
      this.touchIdle(session)
      session.ws.send(encodeOk())
    } catch {
      this.closeSession(session)
    }
  }

  private forward(session: Session, bytes: Uint8Array): void {
    this.touchIdle(session)
    if (!this.hitIp(session.ip) || !session.senderFrames.tryHit()) {
      this.closeSession(session)
      return
    }
    let frame: ReturnType<typeof decodeRelayFrame>
    try {
      frame = decodeRelayFrame(bytes)
    } catch {
      this.closeSession(session)
      return
    }
    if (frame.kind !== RELAY_SEND || !session.peerId) {
      this.closeSession(session)
      return
    }
    if (frame.payload.byteLength > PEER_SYNC_MAX_PAYLOAD) {
      this.closeSession(session)
      return
    }
    const dest = this.mailboxes.get(frame.peerId)
    if (!dest || dest.ws.readyState !== WebSocket.OPEN) return
    if (!this.hitRecipient(frame.peerId, frame.payload.byteLength)) return
    if (dest.ws.bufferedAmount > this.limits.backpressureCap) {
      this.closeSession(dest)
      return
    }
    const outbound = encodeRelayFrame(RELAY_RECV, session.peerId, frame.payload)
    try {
      dest.ws.send(Buffer.from(outbound), { binary: true })
      this.forwarded += 1
    } catch {
      this.closeSession(dest)
    }
  }

  private hitRecipient(peerId: string, bytes: number): boolean {
    const frames = this.recipientFrames.get(peerId) ?? new RollingWindow(this.now, this.limits.windowMs, this.limits.recipientFrameCap)
    const volume = this.recipientBytes.get(peerId) ?? new RollingBytes(this.now, this.limits.windowMs, this.limits.recipientByteCap)
    this.recipientFrames.set(peerId, frames)
    this.recipientBytes.set(peerId, volume)
    return frames.tryHit() && volume.tryAdd(bytes)
  }

  private hitIp(ip: string): boolean {
    const window = this.ipFrames.get(ip) ?? new RollingWindow(this.now, this.limits.windowMs, this.limits.ipFrameCap)
    this.ipFrames.set(ip, window)
    return window.tryHit()
  }

  private admitIp(ip: string): boolean {
    const now = this.now()
    const hits = (this.ipAttempts.get(ip) ?? []).filter((at) => now - at < this.limits.ipAttemptWindowMs)
    if (hits.length >= this.limits.ipAttemptLimit) {
      this.ipAttempts.set(ip, hits)
      return false
    }
    hits.push(now)
    this.ipAttempts.set(ip, hits)
    if (this.ipAttempts.size > 1024) {
      const oldest = this.ipAttempts.keys().next().value
      if (oldest) this.ipAttempts.delete(oldest)
    }
    return true
  }

  private touchIdle(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => this.closeSession(session), this.limits.idleTimeoutMs)
  }

  private closeSession(session: Session): void {
    if (!this.sessions.has(session)) return
    this.sessions.delete(session)
    if (session.handshakeTimer) clearTimeout(session.handshakeTimer)
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.handshakeTimer = null
    session.idleTimer = null
    if (session.nonce) {
      session.nonce.fill(0)
      session.nonce = null
    }
    if (session.peerId && this.mailboxes.get(session.peerId) === session) {
      this.mailboxes.delete(session.peerId)
    }
    const count = (this.ipConnections.get(session.ip) ?? 1) - 1
    if (count <= 0) this.ipConnections.delete(session.ip)
    else this.ipConnections.set(session.ip, count)
    terminateQuietly(session.ws)
  }
}

function terminateQuietly(ws: WebSocket): void {
  ws.on('error', () => undefined)
  try {
    ws.terminate()
  } catch {
    /* already closed */
  }
}

function listen(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new PeerSyncError('dial', 'Relay listener has no port'))
        return
      }
      resolve(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

const WS_ACCEPT_KEY = /^[+/0-9A-Za-z]{22}==$/

function upgradeHeadersAllow(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false
  const upgrade = req.headers.upgrade
  if (typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') return false
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !WS_ACCEPT_KEY.test(key)) return false
  const version = req.headers['sec-websocket-version']
  return version === '13' || version === '8'
}

function remoteAddress(address: string | undefined): string {
  if (!address) return 'unknown'
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
}

function toBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (data instanceof Uint8Array) return new Uint8Array(data)
  return new Uint8Array(Buffer.concat(data as Buffer[]))
}
