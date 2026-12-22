/**
 * Self-hosted opaque micro-relay limits.
 * Aligned with the direct PeerSync socket caps in `../limits.ts`.
 * The relay never stores a forwarded frame, so these bounds are the only
 * backpressure: a slow consumer is closed instead of growing memory.
 */
import { HANDSHAKE_TIMEOUT_MS, PEER_SYNC_MAX_PAYLOAD } from '../limits'

/** Routing header: 1 type byte + 43-byte peerId. */
export const RELAY_HEADER_BYTES = 44
/** Set on the WebSocket server at construction, before any frame is buffered. */
export const RELAY_MAX_PAYLOAD = PEER_SYNC_MAX_PAYLOAD + RELAY_HEADER_BYTES
export const RELAY_PATH = '/peer-sync-relay/v1'
export const RELAY_DEFAULT_PORT = 38472
export const RELAY_HANDSHAKE_TIMEOUT_MS = HANDSHAKE_TIMEOUT_MS
export const RELAY_IDLE_TIMEOUT_MS = 120_000
export const RELAY_IAT_SKEW_MS = 60_000
export const RELAY_CHALLENGE_BYTES = 32
export const RELAY_BACKPRESSURE_CAP = 65_536
export const RELAY_MAX_CONNECTIONS = 256
export const RELAY_IP_CONNECTION_CAP = 8
export const RELAY_IP_ATTEMPT_LIMIT = 20
export const RELAY_IP_ATTEMPT_WINDOW_MS = 60_000
export const RELAY_WINDOW_MS = 10_000
/** Per-recipient rolling window. One noisy sender cannot fill a mailbox. */
export const RELAY_RECIPIENT_FRAME_CAP = 60
export const RELAY_RECIPIENT_BYTE_CAP = 512 * 1024
export const RELAY_SENDER_FRAME_CAP = 60
export const RELAY_IP_FRAME_CAP = 120
export const RELAY_URL_MAX_BYTES = 300
export const RELAY_REGISTER_MAX_BYTES = 2048

export interface RelayLimitOverrides {
  maxPayload?: number
  handshakeTimeoutMs?: number
  idleTimeoutMs?: number
  backpressureCap?: number
  maxConnections?: number
  ipConnectionCap?: number
  ipAttemptLimit?: number
  ipAttemptWindowMs?: number
  windowMs?: number
  recipientFrameCap?: number
  recipientByteCap?: number
  senderFrameCap?: number
  ipFrameCap?: number
}

export interface RelayLimits {
  maxPayload: number
  handshakeTimeoutMs: number
  idleTimeoutMs: number
  backpressureCap: number
  maxConnections: number
  ipConnectionCap: number
  ipAttemptLimit: number
  ipAttemptWindowMs: number
  windowMs: number
  recipientFrameCap: number
  recipientByteCap: number
  senderFrameCap: number
  ipFrameCap: number
}

export function resolveRelayLimits(overrides: RelayLimitOverrides = {}): RelayLimits {
  return {
    maxPayload: positive(overrides.maxPayload, RELAY_MAX_PAYLOAD),
    handshakeTimeoutMs: positive(overrides.handshakeTimeoutMs, RELAY_HANDSHAKE_TIMEOUT_MS),
    idleTimeoutMs: positive(overrides.idleTimeoutMs, RELAY_IDLE_TIMEOUT_MS),
    backpressureCap: positive(overrides.backpressureCap, RELAY_BACKPRESSURE_CAP),
    maxConnections: positive(overrides.maxConnections, RELAY_MAX_CONNECTIONS),
    ipConnectionCap: positive(overrides.ipConnectionCap, RELAY_IP_CONNECTION_CAP),
    ipAttemptLimit: positive(overrides.ipAttemptLimit, RELAY_IP_ATTEMPT_LIMIT),
    ipAttemptWindowMs: positive(overrides.ipAttemptWindowMs, RELAY_IP_ATTEMPT_WINDOW_MS),
    windowMs: positive(overrides.windowMs, RELAY_WINDOW_MS),
    recipientFrameCap: positive(overrides.recipientFrameCap, RELAY_RECIPIENT_FRAME_CAP),
    recipientByteCap: positive(overrides.recipientByteCap, RELAY_RECIPIENT_BYTE_CAP),
    senderFrameCap: positive(overrides.senderFrameCap, RELAY_SENDER_FRAME_CAP),
    ipFrameCap: positive(overrides.ipFrameCap, RELAY_IP_FRAME_CAP)
  }
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) return fallback
  return value
}

/** Rolling window of timestamps. Old hits fall off; a full window rejects. */
export class RollingWindow {
  private readonly hits: number[] = []

  constructor(
    private readonly now: () => number,
    private readonly windowMs: number,
    private readonly cap: number
  ) {}

  tryHit(weight = 1): boolean {
    this.prune()
    if (this.hits.length + weight > this.cap) return false
    for (let i = 0; i < weight; i += 1) this.hits.push(this.now())
    return true
  }

  get size(): number {
    this.prune()
    return this.hits.length
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs
    while (this.hits.length > 0 && this.hits[0]! <= cutoff) this.hits.shift()
  }
}

/** Rolling byte window. A frame that would exceed the cap is rejected whole. */
export class RollingBytes {
  private readonly hits: Array<{ at: number; bytes: number }> = []
  private total = 0

  constructor(
    private readonly now: () => number,
    private readonly windowMs: number,
    private readonly cap: number
  ) {}

  tryAdd(bytes: number): boolean {
    this.prune()
    if (!Number.isSafeInteger(bytes) || bytes < 0) return false
    if (this.total + bytes > this.cap) return false
    this.hits.push({ at: this.now(), bytes })
    this.total += bytes
    return true
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs
    while (this.hits.length > 0 && this.hits[0]!.at <= cutoff) {
      this.total -= this.hits[0]!.bytes
      this.hits.shift()
    }
  }
}
