/**
 * LAN / Tailscale endpoint hints carried by an invite and stored on a peer.
 *
 * An endpoint is `host:port` or `[ipv6]:port`. Schemes, userinfo, paths, and
 * query strings are rejected. Hosts must be a private LAN address, a
 * link-local address, Tailscale CGNAT (`100.64.0.0/10`) or ULA (`fd7a::/48`
 * sits in `fc00::/7`), or a hostname that is a single label, `*.local`, or
 * `*.ts.net`. Loopback, unspecified, multicast, and public addresses are
 * rejected, as is port 19472 (the mobile-sync listener).
 * Single-label names must start with a letter. Decimal, `0x` hex, and octal
 * integers, plus dotted shorthand such as `127.1`, are legacy IPv4 literals.
 *
 * Cloud metadata addresses are denied even when they sit inside an otherwise
 * allowed range: the whole `169.254.0.0/16` link-local block (including
 * `169.254.169.254`), Alibaba `100.100.100.200` inside `100.64.0.0/10`, and
 * AWS `fd00:ec2::254` inside IPv6 ULA. IPv6 `fe80::/10` stays allowed.
 *
 * PR 2b's dialer must not connect to a stored hint directly. Resolve the host,
 * reject the endpoint unless every answer passes this same allowlist and
 * metadata/loopback block, then connect to one of those validated IPs.
 */
import { PeerSyncError } from './errors'

export const MAX_ENDPOINTS = 8
export const MAX_ENDPOINT_LENGTH = 300
/** Mobile sync binds this port. A PeerSync hint must not point at that listener. */
export const MOBILE_SYNC_PORT = 19472

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const RESERVED_SINGLE_LABELS = new Set([
  'localhost',
  'local',
  'broadcasthost',
  'ip6-localhost',
  'ip6-loopback'
])

export function normalizePeerEndpoints(values: readonly string[] | undefined): string[] {
  if (values === undefined) return []
  if (!Array.isArray(values)) {
    throw new PeerSyncError('invite-endpoint', 'Endpoints must be an array of host:port strings')
  }
  if (values.length > MAX_ENDPOINTS) {
    throw new PeerSyncError('invite-endpoint', `At most ${MAX_ENDPOINTS} endpoints are allowed`)
  }
  const normalized = values.map((value) => normalizePeerEndpoint(value))
  if (new Set(normalized).size !== normalized.length) {
    throw new PeerSyncError('invite-endpoint', 'Duplicate endpoints are not allowed')
  }
  return normalized
}

export function normalizePeerEndpoint(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ENDPOINT_LENGTH) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint must be a host:port hint')
  }
  if (raw !== raw.trim() || /[\s/?#@\\%]/.test(raw) || raw.includes('://')) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint scheme, userinfo, path, or whitespace is not allowed')
  }
  const parsed = splitHostPort(raw)
  if (!parsed) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint must be host:port or [ipv6]:port')
  }
  if (!Number.isSafeInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535 || parsed.port === MOBILE_SYNC_PORT) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint port is not allowed')
  }
  const host = canonicalHost(parsed.host)
  return host.includes(':') ? `[${host}]:${parsed.port}` : `${host}:${parsed.port}`
}

function splitHostPort(raw: string): { host: string; port: number } | null {
  if (raw.startsWith('[')) {
    const match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(raw)
    if (!match) return null
    return { host: match[1]!, port: parsePort(match[2]!) }
  }
  const colon = raw.lastIndexOf(':')
  if (colon <= 0 || colon === raw.length - 1) return null
  const host = raw.slice(0, colon)
  const portText = raw.slice(colon + 1)
  if (host.includes(':') || !/^\d{1,5}$/.test(portText)) return null
  return { host, port: parsePort(portText) }
}

function parsePort(text: string): number {
  if (!/^(0|[1-9]\d{0,4})$/.test(text)) return Number.NaN
  return Number(text)
}

function canonicalHost(host: string): string {
  if (host.includes('%') || host.includes('/') || host.includes('@')) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint host is not allowed')
  }
  const ipv4 = parseIpv4(host)
  if (ipv4) {
    if (isCloudMetadataIpv4(ipv4) || !isPrivateOrTailscaleIpv4(ipv4)) {
      throw new PeerSyncError('invite-endpoint', 'Endpoint host is not a private LAN or Tailscale address')
    }
    return ipv4.join('.')
  }
  if (host.includes(':')) {
    const hextets = parseIpv6(host)
    if (!hextets || isCloudMetadataIpv6(hextets) || !isPrivateOrTailscaleIpv6(hextets)) {
      throw new PeerSyncError('invite-endpoint', 'Endpoint host is not a private LAN or Tailscale address')
    }
    return canonicalIpv6(hextets)
  }
  if (isLegacyIpv4Literal(host)) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint host is not a private LAN or Tailscale address')
  }
  const name = host.toLowerCase()
  if (!isAllowedHostname(name)) {
    throw new PeerSyncError('invite-endpoint', 'Endpoint host is not a private LAN or Tailscale address')
  }
  return name
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null
    const value = Number(part)
    if (value > 255) return null
    octets.push(value)
  }
  return octets
}

function isPrivateOrTailscaleIpv4(octets: number[]): boolean {
  const [a, b] = octets
  if (a === 10) return true
  if (a === 172 && b! >= 16 && b! <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && (b! & 0xc0) === 64) return true
  return false
}

/** Link-local `169.254.0.0/16` and Alibaba IMDS `100.100.100.200`. */
function isCloudMetadataIpv4(octets: number[]): boolean {
  const [a, b, c, d] = octets
  if (a === 169 && b === 254) return true
  return a === 100 && b === 100 && c === 100 && d === 200
}

/** AWS IPv6 IMDS `fd00:ec2::254`. */
function isCloudMetadataIpv6(hextets: number[]): boolean {
  return hextets[0] === 0xfd00
    && hextets[1] === 0x0ec2
    && hextets[2] === 0
    && hextets[3] === 0
    && hextets[4] === 0
    && hextets[5] === 0
    && hextets[6] === 0
    && hextets[7] === 0x0254
}

function parseIpv6(host: string): number[] | null {
  if (host.includes('.')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const parts = side.split(':')
    const out: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null
      out.push(Number.parseInt(part, 16))
    }
    return out
  }
  const left = parseSide(halves[0]!)
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parseSide(halves[1]!)
  if (!right) return null
  if (left.length + right.length > 7) return null
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
}

function isPrivateOrTailscaleIpv6(hextets: number[]): boolean {
  const first = hextets[0]!
  const ula = (first & 0xfe00) === 0xfc00
  const linkLocal = (first & 0xffc0) === 0xfe80
  return ula || linkLocal
}

/** Compress an 8-hextet address the way URL does, so the stored hint is stable. */
function canonicalIpv6(hextets: number[]): string {
  let bestStart = -1
  let bestLen = 0
  let runStart = -1
  for (let i = 0; i <= hextets.length; i += 1) {
    if (i < hextets.length && hextets[i] === 0) {
      if (runStart < 0) runStart = i
    } else if (runStart >= 0) {
      const len = i - runStart
      if (len > bestLen) {
        bestStart = runStart
        bestLen = len
      }
      runStart = -1
    }
  }
  const parts = hextets.map((part) => part.toString(16))
  if (bestLen < 2) return parts.join(':')
  const left = parts.slice(0, bestStart).join(':')
  const right = parts.slice(bestStart + bestLen).join(':')
  if (!left && !right) return '::'
  if (!left) return `::${right}`
  if (!right) return `${left}::`
  return `${left}::${right}`
}

/**
 * Decimal, `0x` hex, or leading-zero octal integer, including 2- and 3-part
 * dotted shorthand (`127.1`, `0x7f.0.0.1`). Canonical dotted-quads are handled
 * earlier by `parseIpv4` and never reach this check.
 */
function isLegacyIpv4Literal(host: string): boolean {
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4) return false
  return parts.every((part) => /^(?:0|[1-9]\d+|0[xX][0-9a-fA-F]+|0[0-7]+)$/.test(part))
}

export interface ParsedPeerEndpoint {
  host: string
  port: number
}

/** Canonical `host:port` split. IPv6 hosts are returned without brackets. */
export function parsePeerEndpoint(raw: string): ParsedPeerEndpoint {
  const normalized = normalizePeerEndpoint(raw)
  const parsed = splitHostPort(normalized)
  if (!parsed) throw new PeerSyncError('invite-endpoint', 'Endpoint must be host:port or [ipv6]:port')
  return parsed
}

/**
 * Accept a dial target that is already an IP. Hostnames are rejected here so
 * the caller connects to a verified address instead of a name that can rebind.
 * Loopback is rejected unless `allowLoopback` is set for tests. `0.0.0.0`,
 * public addresses, `169.254.0.0/16`, `100.100.100.200`, `fd00:ec2::254`,
 * IPv4-mapped IPv6, and NAT64 are always rejected.
 */
export function assertDialableAddress(address: string, options?: { allowLoopback?: boolean }): string {
  if (typeof address !== 'string' || address.length === 0 || address.length > MAX_ENDPOINT_LENGTH) {
    throw new PeerSyncError('dial', 'Dial address is not allowed')
  }
  let host = address.trim()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.includes('%') || host.includes('/') || host.includes('@') || host.includes(' ')) {
    throw new PeerSyncError('dial', 'Dial address is not allowed')
  }
  const lower = host.toLowerCase()
  if (lower.startsWith('::ffff:') || lower.includes('.')) {
    if (lower.startsWith('::ffff:')) {
      throw new PeerSyncError('dial', 'IPv4-mapped IPv6 addresses are not allowed')
    }
  }
  const ipv4 = parseIpv4(host)
  if (ipv4) {
    if (ipv4.every((octet) => octet === 0)) {
      throw new PeerSyncError('dial', 'Unspecified addresses are not allowed')
    }
    if (ipv4[0] === 127) {
      if (options?.allowLoopback) return ipv4.join('.')
      throw new PeerSyncError('dial', 'Loopback addresses are not allowed')
    }
    if (isCloudMetadataIpv4(ipv4)) {
      throw new PeerSyncError('dial', 'Cloud metadata addresses are not allowed')
    }
    if (!isPrivateOrTailscaleIpv4(ipv4)) {
      throw new PeerSyncError('dial', 'Public addresses are not allowed')
    }
    return ipv4.join('.')
  }
  const hextets = parseIpv6(lower)
  if (!hextets) throw new PeerSyncError('dial', 'Dial address is not an IP address')
  if (isIpv4Mapped(hextets)) {
    throw new PeerSyncError('dial', 'IPv4-mapped IPv6 addresses are not allowed')
  }
  if (isNat64(hextets)) throw new PeerSyncError('dial', 'NAT64 addresses are not allowed')
  if (hextets.every((part) => part === 0)) {
    throw new PeerSyncError('dial', 'Unspecified addresses are not allowed')
  }
  if (isIpv6Loopback(hextets)) {
    if (options?.allowLoopback) return '::1'
    throw new PeerSyncError('dial', 'Loopback addresses are not allowed')
  }
  if (isCloudMetadataIpv6(hextets)) {
    throw new PeerSyncError('dial', 'Cloud metadata addresses are not allowed')
  }
  if (!isPrivateOrTailscaleIpv6(hextets)) {
    throw new PeerSyncError('dial', 'Public addresses are not allowed')
  }
  return canonicalIpv6(hextets)
}

function isIpv4Mapped(hextets: number[]): boolean {
  return hextets[0] === 0
    && hextets[1] === 0
    && hextets[2] === 0
    && hextets[3] === 0
    && hextets[4] === 0
    && hextets[5] === 0xffff
}

/** Well-known NAT64 prefixes `64:ff9b::/96` and `64:ff9b:1::/48`. */
function isNat64(hextets: number[]): boolean {
  if (hextets[0] !== 0x64 || hextets[1] !== 0xff9b) return false
  if (hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) return true
  return hextets[2] === 1
}

function isIpv6Loopback(hextets: number[]): boolean {
  return hextets.slice(0, 7).every((part) => part === 0) && hextets[7] === 1
}

function isAllowedHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253 || host.endsWith('.')) return false
  const labels = host.split('.')
  if (!labels.every((label) => HOST_LABEL.test(label))) return false
  if (labels.length === 1) {
    if (!/^[a-z]/.test(host) || !/[a-z]/.test(host)) return false
    return !RESERVED_SINGLE_LABELS.has(host)
  }
  return host.endsWith('.local') || host.endsWith('.ts.net')
}
