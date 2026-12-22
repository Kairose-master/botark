/**
 * Self-hosted opaque micro-relay limits.
 * Aligned with the direct PeerSync socket caps in `../limits.ts`.
 * The relay never stores a forwarded frame, so these bounds are the only
 * backpressure: a slow consumer is closed instead of growing memory.
 *
 * Constructor parameter properties are intentionally avoided so the standalone
 * CLI can run under Node's strip-only TypeScript mode.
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
export const RELAY_KEEPALIVE_MS = 30_000
export const RELAY_IAT_SKEW_MS = 60_000
export const RELAY_CHALLENGE_BYTES = 32
export const RELAY_BACKPRESSURE_CAP = 65_536
export const RELAY_MAX_CONNECTIONS = 256
export const RELAY_IP_CONNECTION_CAP = 8
export const RELAY_IP_ATTEMPT_LIMIT = 20
export const RELAY_IP_ATTEMPT_WINDOW_MS = 60_000
export const RELAY_WINDOW_MS = 10_000
/** Per-recipient rolling window. One noisy sender cannot fill a mailbox. */
export const RELAY_RECIPIENT_FRAME_CAP = 192
export const RELAY_RECIPIENT_BYTE_CAP = 512 * 1024
export const RELAY_SENDER_FRAME_CAP = 192
export const RELAY_IP_FRAME_CAP = 256
/** Sized above OUTBOX_MAX (32) plus handshake, ACK, and modest retry overhead. */
export const RELAY_PAIR_FRAME_CAP = 96
export const RELAY_SENDER_STRIKE_LIMIT = 3
export const RELAY_MAP_CAP = 1024
export const RELAY_URL_MAX_BYTES = 300
export const RELAY_REGISTER_MAX_BYTES = 2048
export const RELAY_RECONNECT_BASE_MS = 1000
export const RELAY_RECONNECT_CAP_MS = 30_000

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
  pairFrameCap?: number
  senderStrikeLimit?: number
  mapCap?: number
  keepaliveMs?: number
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
  pairFrameCap: number
  senderStrikeLimit: number
  mapCap: number
  keepaliveMs: number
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
    ipFrameCap: positive(overrides.ipFrameCap, RELAY_IP_FRAME_CAP),
    pairFrameCap: positive(overrides.pairFrameCap, RELAY_PAIR_FRAME_CAP),
    senderStrikeLimit: positive(overrides.senderStrikeLimit, RELAY_SENDER_STRIKE_LIMIT),
    mapCap: positive(overrides.mapCap, RELAY_MAP_CAP),
    keepaliveMs: positive(overrides.keepaliveMs, RELAY_KEEPALIVE_MS)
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
  private readonly now: () => number
  private readonly windowMs: number
  private readonly cap: number

  constructor(now: () => number, windowMs: number, cap: number) {
    this.now = now
    this.windowMs = windowMs
    this.cap = cap
  }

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

  expired(): boolean {
    this.prune()
    return this.hits.length === 0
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
  private readonly now: () => number
  private readonly windowMs: number
  private readonly cap: number

  constructor(now: () => number, windowMs: number, cap: number) {
    this.now = now
    this.windowMs = windowMs
    this.cap = cap
  }

  tryAdd(bytes: number): boolean {
    this.prune()
    if (!Number.isSafeInteger(bytes) || bytes < 0) return false
    if (this.total + bytes > this.cap) return false
    this.hits.push({ at: this.now(), bytes })
    this.total += bytes
    return true
  }

  expired(): boolean {
    this.prune()
    return this.hits.length === 0
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs
    while (this.hits.length > 0 && this.hits[0]!.at <= cutoff) {
      this.total -= this.hits[0]!.bytes
      this.hits.shift()
    }
  }
}

/** Exponential backoff with jitter. Attempt 0 is the first retry. */
export function relayReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(RELAY_RECONNECT_CAP_MS, RELAY_RECONNECT_BASE_MS * (2 ** Math.max(0, attempt)))
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * Math.min(250, exp / 4))
  return exp + jitter
}

/**
 * Bucket a remote address for rate limits.
 * IPv4-mapped IPv6 is unwrapped. IPv6 is keyed by /64 so rotating interface
 * identifiers cannot bypass a per-IP cap.
 */
export function bucketRelayIp(address: string): string {
  if (!address) return 'unknown'
  let host = address.trim().toLowerCase()
  if (host.startsWith('::ffff:')) host = host.slice('::ffff:'.length)
  if (host.includes('.')) return host
  const halves = host.split('::')
  if (halves.length > 2) return host
  const parseSide = (side: string): number[] => {
    if (side === '') return []
    return side.split(':').map((part) => Number.parseInt(part, 16))
  }
  const left = parseSide(halves[0]!)
  const right = halves.length === 2 ? parseSide(halves[1]!) : []
  const fill = 8 - left.length - right.length
  if (fill < 0) return host
  const hextets = halves.length === 1 ? left : [...left, ...new Array<number>(fill).fill(0), ...right]
  if (hextets.length !== 8 || hextets.some((part) => !Number.isFinite(part))) return host
  return `${hextets[0]!.toString(16)}:${hextets[1]!.toString(16)}:${hextets[2]!.toString(16)}:${hextets[3]!.toString(16)}::/64`
}
