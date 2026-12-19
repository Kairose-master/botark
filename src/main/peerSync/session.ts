/**
 * Session policy for PeerSync PR 2b: pre-auth limits, address order,
 * tie-break, rekey, heartbeat, and proxy bypass. No sockets live here.
 */
import type { Agent } from 'node:http'
import { PEER_DM_FEATURE, PEER_ROOM_FEATURE } from '@shared/peerSync'
import { proxyWsAgent } from '../proxyTransport'

export const MAX_FRAME_BYTES = 64 * 1024
export const MAX_ENVELOPE_BYTES = 48 * 1024
export const HANDSHAKE_TIMEOUT_MS = 10_000
export const HEARTBEAT_MS = 30_000
export const MAX_UNAUTH_PER_IP = 4
export const MAX_HANDSHAKES_PER_MIN = 20
export const REKEY_EVERY = 2 ** 20
export const REKEY_AGE_MS = 24 * 60 * 60 * 1000
/** Disconnect and run Noise IK again before a nonce of 2^32 is used. */
export const NONCE_LIMIT = 2 ** 32
export const BACKOFF_BASE_MS = 1_000
export const BACKOFF_CAP_MS = 60_000
export const ACK_TIMEOUT_MS = 30_000
export const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SEEN_TTL_MS = OUTBOX_TTL_MS
export const SEEN_CAP = 10_000

/** DMs and rooms, including owner-signed bot frames on `room.v1`. */
export const ADVERTISED_CAPS = { proto: 1 as const, features: [PEER_DM_FEATURE, PEER_ROOM_FEATURE] }
/** Stop queueing ciphertext once the socket is already holding this much. */
export const MAX_PEER_BUFFERED_BYTES = 1024 * 1024

const HANDSHAKE_WINDOW_MS = 60_000

export function negotiateFeatures(remote: readonly string[]): string[] {
  const allowed = new Set<string>(ADVERTISED_CAPS.features)
  const out: string[] = []
  for (const feature of remote) {
    if (typeof feature !== 'string' || !allowed.has(feature) || out.includes(feature)) continue
    out.push(feature)
  }
  return out
}

export function featureForType(type: string): typeof PEER_DM_FEATURE | typeof PEER_ROOM_FEATURE | null {
  if (type === 'dm.msg' || type === 'ack' || type === 'presence' || type === 'error') return PEER_DM_FEATURE
  if (
    type === 'room.msg'
    || type === 'room.roster'
    || type === 'room.propose'
    || type === 'room.leave'
    || type === 'room.sync'
    || type === 'room.bots_update'
    || type === 'room.bot_message'
  ) return PEER_ROOM_FEATURE
  return null
}

/** True when the socket should refuse another send instead of growing the kernel buffer. */
export function peerSendCongested(bufferedAmount: number): boolean {
  return !Number.isFinite(bufferedAmount) || bufferedAmount < 0 || bufferedAmount >= MAX_PEER_BUFFERED_BYTES
}

/** Keep the socket whose Noise initiator has the lexicographically smaller peer id. */
export function tieBreak(existingInitiatedBy: string, incomingInitiatedBy: string): 'existing' | 'incoming' {
  if (incomingInitiatedBy < existingInitiatedBy) return 'incoming'
  return 'existing'
}

export function backoffMs(attempt: number, base = BACKOFF_BASE_MS, cap = BACKOFF_CAP_MS): number {
  const n = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0
  if (n >= 16) return cap
  return Math.min(cap, base * 2 ** n)
}

/**
 * `sendCount` is how many messages have already been sealed; the next nonce
 * equals that count. Rekey the send cipher every 2^20 messages and when the
 * session is 24 hours old (`rekey-time`). Disconnect before nonce 2^32.
 */
export function sessionMaintenance(input: {
  sendCount: number
  ageMs: number
  rekeyEvery?: number
  rekeyAgeMs?: number
  nonceLimit?: number
  timeRekeyed?: boolean
}): 'ok' | 'rekey-send' | 'rekey-time' | 'rotate' {
  const limit = input.nonceLimit ?? NONCE_LIMIT
  const every = input.rekeyEvery ?? REKEY_EVERY
  const ageLimit = input.rekeyAgeMs ?? REKEY_AGE_MS
  if (input.sendCount >= limit) return 'rotate'
  if (!input.timeRekeyed && input.ageMs >= ageLimit) return 'rekey-time'
  if (input.sendCount > 0 && every > 0 && input.sendCount % every === 0) return 'rekey-send'
  return 'ok'
}

export function normalizeIp(address: string | undefined | null): string {
  if (!address) return ''
  const raw = address.trim().toLowerCase()
  if (raw.startsWith('::ffff:')) return raw.slice('::ffff:'.length)
  return raw
}

export class PreAuthLimiter {
  private readonly active = new Map<string, number>()
  private readonly stamps = new Map<string, number[]>()

  constructor(
    private readonly now: () => number,
    private readonly maxActive = MAX_UNAUTH_PER_IP,
    private readonly maxHandshakes = MAX_HANDSHAKES_PER_MIN,
    private readonly windowMs = HANDSHAKE_WINDOW_MS
  ) {}

  tryAcquire(ip: string): boolean {
    const key = normalizeIp(ip) || 'unknown'
    const current = this.active.get(key) ?? 0
    if (current >= this.maxActive) return false
    const now = this.now()
    const recent = (this.stamps.get(key) ?? []).filter((stamp) => now - stamp < this.windowMs)
    if (recent.length >= this.maxHandshakes) {
      this.stamps.set(key, recent)
      return false
    }
    recent.push(now)
    this.stamps.set(key, recent)
    this.active.set(key, current + 1)
    return true
  }

  release(ip: string): void {
    const key = normalizeIp(ip) || 'unknown'
    const current = this.active.get(key) ?? 0
    if (current <= 1) this.active.delete(key)
    else this.active.set(key, current - 1)
  }

  activeCount(ip: string): number {
    return this.active.get(normalizeIp(ip) || 'unknown') ?? 0
  }
}

export function parseDialTarget(value: string): { host: string; port: number } | null {
  const raw = value.trim()
  if (!raw || raw.length > 200) return null
  let host = ''
  let portText = ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end <= 1) return null
    host = raw.slice(1, end)
    if (!raw.slice(end).startsWith(']:')) return null
    portText = raw.slice(end + 2)
  } else {
    const split = raw.lastIndexOf(':')
    if (split <= 0) return null
    host = raw.slice(0, split)
    portText = raw.slice(split + 1)
    if (host.includes(':')) return null
  }
  if (!host || host.length > 253) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/** Last good address, then presence, then the invite `h` list. Duplicates drop. */
export function addressCandidates(parts: {
  last?: string | null
  presence?: readonly string[] | null
  invite?: readonly string[] | null
}): string[] {
  const out: string[] = []
  const push = (value?: string | null) => {
    if (!value) return
    const dial = parseDialTarget(value)
    if (!dial) return
    const key = dial.host.includes(':') ? `[${dial.host}]:${dial.port}` : `${dial.host}:${dial.port}`
    if (!out.includes(key)) out.push(key)
  }
  push(parts.last)
  for (const item of parts.presence ?? []) push(item)
  for (const item of parts.invite ?? []) push(item)
  return out
}

function ipv4Parts(host: string): number[] | null {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null
  const parts = host.split('.').map((part) => Number(part))
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  return parts
}

/** LAN, loopback, and Tailscale stay direct. Everything else may use proxyWsAgent. */
export function shouldBypassProxy(host: string): boolean {
  const raw = host.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!raw) return false
  if (raw === 'localhost' || raw === '::1') return true
  if (raw.startsWith('fe80:')) return true
  if (raw.startsWith('fd7a:115c:a1e0:')) return true
  const v4 = ipv4Parts(raw)
  if (!v4) return false
  const [a, b] = v4
  if (a === 127 || a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true
  return false
}

export function ambientProxyUrl(): string | undefined {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const) {
    const value = process.env[key]?.trim()
    if (value) return value
  }
  return undefined
}

/**
 * Public addresses go through `proxyWsAgent` when a proxy is configured.
 * An unusable proxy throws, matching the rest of the app, instead of going direct.
 * Loopback, RFC 1918, and Tailscale skip the proxy.
 */
export function peerWsAgentFor(host: string, proxyUrl: string | undefined | null): Agent | undefined {
  if (shouldBypassProxy(host)) return undefined
  if (!proxyUrl?.trim()) return undefined
  return proxyWsAgent(proxyUrl)
}
