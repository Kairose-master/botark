/**
 * Relay URL hygiene.
 *
 * Remote hosts must use `wss://`. `ws://` is allowed only for loopback,
 * RFC1918 LAN, and Tailscale CGNAT (`100.64.0.0/10`). Embedded credentials,
 * fragments, query strings, and oversized URLs are rejected. A hostname is
 * resolved at dial time and every answer is checked again.
 */
import { lookup } from 'node:dns/promises'
import { PeerSyncError } from '../errors'
import { RELAY_PATH, RELAY_URL_MAX_BYTES } from './limits'

export interface ParsedRelayUrl {
  href: string
  protocol: 'ws:' | 'wss:'
  host: string
  port: number
  path: string
}

/** RFC 7230 §5.4 Host header: bracket IPv6 and include a non-default port. */
export function formatRelayHostHeader(host: string, port: number, protocol: 'ws:' | 'wss:'): string {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  const bracketed = bare.includes(':') ? `[${bare}]` : bare
  const defaultPort = protocol === 'wss:' ? 443 : 80
  return port === defaultPort ? bracketed : `${bracketed}:${port}`
}

export function normalizeRelayUrl(raw: string): ParsedRelayUrl {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) {
    throw new PeerSyncError('dial', 'Relay URL is invalid')
  }
  if (Buffer.byteLength(raw, 'utf8') > RELAY_URL_MAX_BYTES) {
    throw new PeerSyncError('dial', 'Relay URL is too long')
  }
  if (raw.includes('#') || raw.includes('?') || raw.includes('@') || /\s/.test(raw)) {
    throw new PeerSyncError('dial', 'Relay URL must not include credentials, a query, or a fragment')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PeerSyncError('dial', 'Relay URL is invalid')
  }
  if (url.username || url.password || url.hash || url.search) {
    throw new PeerSyncError('dial', 'Relay URL must not include credentials, a query, or a fragment')
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new PeerSyncError('dial', 'Relay URL must use wss, or ws on a private host')
  }
  const host = canonicalHost(url.hostname)
  const port = url.port === '' ? (url.protocol === 'wss:' ? 443 : 80) : Number(url.port)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new PeerSyncError('dial', 'Relay port is not allowed')
  }
  const path = url.pathname === '' || url.pathname === '/' ? RELAY_PATH : url.pathname
  if (path !== RELAY_PATH) {
    throw new PeerSyncError('dial', 'Relay path is not allowed')
  }
  assertSchemeForHost(url.protocol, host)
  const hrefHost = host.includes(':') ? `[${host}]` : host
  const defaultPort = url.protocol === 'wss:' ? 443 : 80
  const href = port === defaultPort ? `${url.protocol}//${hrefHost}${path}` : `${url.protocol}//${hrefHost}:${port}${path}`
  return { href, protocol: url.protocol, host, port, path }
}

export async function resolveRelayUrl(
  raw: string,
  options: {
    resolveHost?: (host: string) => Promise<readonly string[]>
    allowLoopback?: boolean
  } = {}
): Promise<{ parsed: ParsedRelayUrl; address: string; connectUrl: string }> {
  const parsed = normalizeRelayUrl(raw)
  const resolveHost = options.resolveHost ?? defaultLookup
  const address = await verifyRelayHost(parsed.host, parsed.protocol, resolveHost, options.allowLoopback === true)
  const connectHost = address.includes(':') ? `[${address}]` : address
  const defaultPort = parsed.protocol === 'wss:' ? 443 : 80
  const connectUrl = parsed.port === defaultPort
    ? `${parsed.protocol}//${connectHost}${parsed.path}`
    : `${parsed.protocol}//${connectHost}:${parsed.port}${parsed.path}`
  return { parsed, address, connectUrl }
}

async function defaultLookup(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true })
  return records.map((record) => record.address)
}

async function verifyRelayHost(
  host: string,
  protocol: 'ws:' | 'wss:',
  resolveHost: (host: string) => Promise<readonly string[]>,
  allowLoopback: boolean
): Promise<string> {
  if (isIpLiteral(host)) return assertRelayAddress(host, protocol, allowLoopback)
  let answers: readonly string[]
  try {
    answers = await resolveHost(host)
  } catch (error) {
    if (error instanceof PeerSyncError) throw error
    throw new PeerSyncError('dial', 'Relay DNS lookup failed', { cause: error })
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new PeerSyncError('dial', 'Relay DNS lookup returned no addresses')
  }
  const verified = answers.map((answer) => assertRelayAddress(answer, protocol, allowLoopback))
  return verified[0]!
}

function assertSchemeForHost(protocol: 'ws:' | 'wss:', host: string): void {
  if (protocol === 'wss:') {
    if (isMetadataHost(host)) throw new PeerSyncError('dial', 'Cloud metadata addresses are not allowed')
    return
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return
  if (isIpLiteral(host)) {
    assertRelayAddress(host, 'ws:', true)
    return
  }
  if (host.endsWith('.local') || host.endsWith('.ts.net') || !host.includes('.')) return
  throw new PeerSyncError('dial', 'ws:// is allowed only for loopback, LAN, or Tailscale hosts')
}

export function assertRelayAddress(address: string, protocol: 'ws:' | 'wss:', allowLoopback: boolean): string {
  let host = address.trim()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.toLowerCase().startsWith('::ffff:')) {
    throw new PeerSyncError('dial', 'IPv4-mapped IPv6 addresses are not allowed')
  }
  const ipv4 = parseIpv4(host)
  if (ipv4) {
    if (ipv4.every((octet) => octet === 0) || ipv4[0]! >= 224) {
      throw new PeerSyncError('dial', 'Relay address is not allowed')
    }
    if (isMetadataIpv4(ipv4)) throw new PeerSyncError('dial', 'Cloud metadata addresses are not allowed')
    if (ipv4[0] === 127) {
      if (!allowLoopback) throw new PeerSyncError('dial', 'Loopback addresses are not allowed')
      return ipv4.join('.')
    }
    if (protocol === 'ws:' && !isPrivateOrTailscaleIpv4(ipv4)) {
      throw new PeerSyncError('dial', 'ws:// is allowed only for loopback, LAN, or Tailscale hosts')
    }
    return ipv4.join('.')
  }
  const hextets = parseIpv6(host.toLowerCase())
  if (!hextets) throw new PeerSyncError('dial', 'Relay address is not an IP address')
  if (hextets.every((part) => part === 0)) throw new PeerSyncError('dial', 'Unspecified addresses are not allowed')
  if (isIpv6Loopback(hextets)) {
    if (!allowLoopback) throw new PeerSyncError('dial', 'Loopback addresses are not allowed')
    return '::1'
  }
  if (isMetadataIpv6(hextets)) throw new PeerSyncError('dial', 'Cloud metadata addresses are not allowed')
  if (protocol === 'ws:' && !isPrivateOrTailscaleIpv6(hextets) && !isIpv6Loopback(hextets)) {
    throw new PeerSyncError('dial', 'ws:// is allowed only for loopback, LAN, or Tailscale hosts')
  }
  return host.toLowerCase()
}

function canonicalHost(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const ipv4 = parseIpv4(host)
  if (ipv4) return ipv4.join('.')
  if (host.includes(':')) return host.toLowerCase()
  return host.toLowerCase()
}

function isIpLiteral(host: string): boolean {
  if (host.includes(':')) return true
  return parseIpv4(host) !== null
}

function isMetadataHost(host: string): boolean {
  const ipv4 = parseIpv4(host)
  if (ipv4) return isMetadataIpv4(ipv4)
  const hextets = parseIpv6(host.toLowerCase())
  return hextets ? isMetadataIpv6(hextets) : false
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

function isMetadataIpv4(octets: number[]): boolean {
  const [a, b, c, d] = octets
  if (a === 169 && b === 254) return true
  return a === 100 && b === 100 && c === 100 && d === 200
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
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80
}

function isMetadataIpv6(hextets: number[]): boolean {
  return hextets[0] === 0xfd00
    && hextets[1] === 0x0ec2
    && hextets[2] === 0
    && hextets[3] === 0
    && hextets[4] === 0
    && hextets[5] === 0
    && hextets[6] === 0
    && hextets[7] === 0x0254
}

function isIpv6Loopback(hextets: number[]): boolean {
  return hextets.slice(0, 7).every((part) => part === 0) && hextets[7] === 1
}
