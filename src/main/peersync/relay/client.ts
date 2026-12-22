/**
 * Desktop client for a self-hosted opaque relay.
 * Registers with the local Ed25519 key, then multiplexes Noise frames by peerId.
 * Direct sockets stay primary; this path is used only when a relay is enabled.
 */
import { EventEmitter } from 'node:events'
import { WebSocket, type RawData } from 'ws'
import { PeerSyncError } from '../errors'
import { PeerSyncIdentity } from '../identity'
import { CONNECT_TIMEOUT_MS } from '../limits'
import { PEER_SOCKET_OPEN, type PeerSocket } from '../socket'
import { RELAY_KEEPALIVE_MS, RELAY_MAX_PAYLOAD, relayReconnectDelayMs } from './limits'
import {
  decodeChallenge,
  decodeOk,
  decodeRelayFrame,
  encodeRegister,
  encodeRelayClose,
  encodeRelayFrame,
  RELAY_CLOSE,
  RELAY_CLOSE_RECV,
  RELAY_RECV,
  RELAY_SEND,
  signRelayRegister
} from './protocol'
import { formatRelayHostHeader, resolveRelayUrl } from './url'

export type RelayClientStatus = 'off' | 'connecting' | 'registered' | 'error'

export interface RelayClientOptions {
  url: string
  identity: PeerSyncIdentity
  now?: () => number
  allowLoopback?: boolean
  resolveHost?: (host: string) => Promise<readonly string[]>
  connectTimeoutMs?: number
  keepaliveMs?: number
  random?: () => number
  onStatus?: (status: RelayClientStatus, error: string | null) => void
  onFrame?: (from: string, payload: Uint8Array) => void
  onPeerClose?: (from: string) => void
}

export class RelayClient {
  private readonly now: () => number
  private readonly random: () => number
  private ws: WebSocket | null = null
  private statusValue: RelayClientStatus = 'off'
  private errorValue: string | null = null
  private closed = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private reconnectAttempt = 0
  private readonly sockets = new Map<string, RelayPeerSocket>()
  private opening: Promise<void> | null = null
  private readonly options: RelayClientOptions

  constructor(options: RelayClientOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
  }

  get status(): RelayClientStatus {
    return this.statusValue
  }

  get error(): string | null {
    return this.errorValue
  }

  get ready(): boolean {
    return this.statusValue === 'registered' && this.ws?.readyState === WebSocket.OPEN
  }

  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0
  }

  async start(): Promise<void> {
    this.closed = false
    if (this.ready) return
    await this.connect()
  }

  async stop(): Promise<void> {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.stopKeepalive()
    this.dropSockets(true)
    this.teardownSocket()
    this.setStatus('off', null)
  }

  sendTo(peerId: string, payload: Uint8Array): void {
    if (!this.ready || !this.ws) throw new PeerSyncError('dial', 'Relay is not connected')
    const frame = encodeRelayFrame(RELAY_SEND, peerId, payload)
    this.ws.send(Buffer.from(frame), { binary: true })
  }

  sendClose(peerId: string): void {
    if (!this.ready || !this.ws) return
    try {
      this.ws.send(Buffer.from(encodeRelayClose(RELAY_CLOSE, peerId)), { binary: true })
    } catch {
      /* the relay socket is already gone */
    }
  }

  openPeerSocket(peerId: string): RelayPeerSocket {
    const existing = this.sockets.get(peerId)
    if (existing && existing.readyState === PEER_SOCKET_OPEN) return existing
    const socket = new RelayPeerSocket(this, peerId)
    this.sockets.set(peerId, socket)
    return socket
  }

  deliver(from: string, payload: Uint8Array): void {
    const socket = this.sockets.get(from)
    if (socket && socket.readyState === PEER_SOCKET_OPEN) {
      socket.deliver(payload)
      return
    }
    this.options.onFrame?.(from, payload)
  }

  remoteClose(from: string): void {
    const socket = this.sockets.get(from)
    if (socket) socket.fail(false)
    this.options.onPeerClose?.(from)
  }

  release(peerId: string, socket: RelayPeerSocket): void {
    if (this.sockets.get(peerId) === socket) this.sockets.delete(peerId)
  }

  private async connect(): Promise<void> {
    if (this.closed) return
    if (this.opening) return this.opening
    this.opening = this.openOnce().finally(() => {
      this.opening = null
    })
    return this.opening
  }

  private async openOnce(): Promise<void> {
    this.setStatus('connecting', null)
    try {
      const target = await resolveRelayUrl(this.options.url, {
        resolveHost: this.options.resolveHost,
        allowLoopback: this.options.allowLoopback !== false
      })
      const hostHeader = formatRelayHostHeader(target.parsed.host, target.parsed.port, target.parsed.protocol)
      const handle = await openRelaySocket(
        target.connectUrl,
        this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
        target.parsed.host,
        hostHeader
      )
      const ws = handle.ws
      if (this.closed) {
        terminateQuietly(ws)
        return
      }
      this.ws = ws
      const nonce = decodeChallenge(await handle.nextText(this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS))
      const iat = this.now()
      const identity = this.options.identity
      const signature = signRelayRegister(identity.signingKeyObject(), identity.peerId, nonce, iat)
      ws.send(encodeRegister({
        peerId: identity.peerId,
        staticPublicKey: identity.publicKey(),
        signingPublicKey: identity.signingPublicKey(),
        nonce,
        iat,
        signature
      }))
      decodeOk(await handle.nextText(this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS))
      handle.detachEarly()
      if (this.closed) {
        terminateQuietly(ws)
        return
      }
      ws.on('message', (data, isBinary) => this.onMessage(data, isBinary))
      ws.on('close', () => this.onDrop())
      ws.on('error', () => this.onDrop())
      this.reconnectAttempt = 0
      this.startKeepalive()
      this.setStatus('registered', null)
    } catch (error) {
      this.teardownSocket()
      const message = error instanceof Error ? error.message : 'Relay connection failed'
      this.setStatus('error', message)
      this.scheduleReconnect()
      throw error instanceof Error ? error : new PeerSyncError('dial', message)
    }
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (!isBinary) {
      this.onDrop()
      return
    }
    try {
      const frame = decodeRelayFrame(toBytes(data))
      if (frame.kind === RELAY_CLOSE_RECV) {
        this.remoteClose(frame.peerId)
        return
      }
      if (frame.kind !== RELAY_RECV) {
        this.onDrop()
        return
      }
      this.deliver(frame.peerId, frame.payload)
    } catch {
      this.onDrop()
    }
  }

  private onDrop(): void {
    if (this.closed) return
    this.stopKeepalive()
    this.dropSockets()
    this.teardownSocket()
    this.setStatus('error', 'Relay connection closed')
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return
    const delay = relayReconnectDelayMs(this.reconnectAttempt, this.random)
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect().catch(() => undefined)
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private startKeepalive(): void {
    this.stopKeepalive()
    const interval = this.options.keepaliveMs ?? RELAY_KEEPALIVE_MS
    this.keepaliveTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
      try {
        this.ws.ping()
      } catch {
        /* drop handler will reconnect */
      }
    }, interval)
    this.keepaliveTimer.unref?.()
  }

  private stopKeepalive(): void {
    if (!this.keepaliveTimer) return
    clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = null
  }

  private dropSockets(notifyRemote = false): void {
    for (const socket of this.sockets.values()) socket.fail(notifyRemote)
    this.sockets.clear()
  }

  private teardownSocket(): void {
    this.stopKeepalive()
    if (!this.ws) return
    terminateQuietly(this.ws)
    this.ws = null
  }

  private setStatus(status: RelayClientStatus, error: string | null): void {
    this.statusValue = status
    this.errorValue = error
    this.options.onStatus?.(status, error)
  }
}

export class RelayPeerSocket extends EventEmitter implements PeerSocket {
  readyState = PEER_SOCKET_OPEN
  private readonly client: RelayClient
  readonly peerId: string

  constructor(client: RelayClient, peerId: string) {
    super()
    this.client = client
    this.peerId = peerId
  }

  get bufferedAmount(): number {
    return this.client.bufferedAmount
  }

  send(data: Uint8Array | Buffer, _options: { binary: true }): void {
    if (this.readyState !== PEER_SOCKET_OPEN) return
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    this.client.sendTo(this.peerId, bytes)
  }

  close(): void {
    this.fail(true)
  }

  terminate(): void {
    this.fail(true)
  }

  deliver(payload: Uint8Array): void {
    if (this.readyState !== PEER_SOCKET_OPEN) return
    this.emit('message', payload, true)
  }

  fail(notifyRemote = true): void {
    if (this.readyState !== PEER_SOCKET_OPEN) return
    this.readyState = 3
    if (notifyRemote) this.client.sendClose(this.peerId)
    this.client.release(this.peerId, this)
    this.emit('close')
  }
}

interface RelaySocketHandle {
  ws: WebSocket
  nextText: (timeoutMs: number) => Promise<string>
  detachEarly: () => void
}

function openRelaySocket(
  url: string,
  timeoutMs: number,
  servername: string,
  hostHeader: string
): Promise<RelaySocketHandle> {
  return new Promise((resolve, reject) => {
    const pending: string[] = []
    const waiters: Array<{ resolve: (text: string) => void; reject: (error: Error) => void }> = []
    let settled = false
    const ws = new WebSocket(url, {
      maxPayload: RELAY_MAX_PAYLOAD,
      perMessageDeflate: false,
      handshakeTimeout: timeoutMs,
      headers: { Host: hostHeader },
      ...(servername.includes(':') ? {} : { servername })
    })
    const rejectWaiters = (error: Error) => {
      for (const waiter of waiters.splice(0)) waiter.reject(error)
    }
    const onEarlyMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) return
      const text = Buffer.from(toBytes(data)).toString('utf8')
      const waiter = waiters.shift()
      if (waiter) waiter.resolve(text)
      else pending.push(text)
    }
    const onError = (error: Error) => {
      rejectWaiters(error instanceof Error ? error : new PeerSyncError('dial', 'Relay socket error'))
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    }
    const onClose = () => {
      const error = new PeerSyncError('handshake', 'Relay closed during registration')
      rejectWaiters(error)
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    }
    ws.on('message', onEarlyMessage)
    ws.on('error', onError)
    ws.on('close', onClose)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      terminateQuietly(ws)
      reject(new PeerSyncError('dial', 'Relay dial timed out'))
    }, timeoutMs)
    const onOpen = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.off('open', onOpen)
      resolve({
        ws,
        detachEarly: () => {
          ws.off('message', onEarlyMessage)
          ws.off('error', onError)
          ws.off('close', onClose)
        },
        nextText: (waitMs) => new Promise((resolveText, rejectText) => {
          const queued = pending.shift()
          if (queued) {
            resolveText(queued)
            return
          }
          if (ws.readyState !== WebSocket.OPEN) {
            rejectText(new PeerSyncError('handshake', 'Relay closed during registration'))
            return
          }
          const waiter = { resolve: resolveText, reject: rejectText }
          waiters.push(waiter)
          const waitTimer = setTimeout(() => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            rejectText(new PeerSyncError('handshake', 'Relay registration timed out'))
          }, waitMs)
          const finish = (fn: () => void) => {
            clearTimeout(waitTimer)
            fn()
          }
          waiter.resolve = (text) => finish(() => resolveText(text))
          waiter.reject = (error) => finish(() => rejectText(error))
        })
      })
    }
    ws.on('open', onOpen)
  })
}

function terminateQuietly(ws: WebSocket): void {
  ws.on('error', () => undefined)
  try {
    ws.terminate()
  } catch {
    /* already closed */
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (data instanceof Uint8Array) return new Uint8Array(data)
  return new Uint8Array(Buffer.concat(data as Buffer[]))
}
