/**
 * Network bind policy for the Mobile Sync bridge.
 *
 * In `'tailscale-localhost'` mode only loopback (`127.0.0.0/8`, `::1`) and
 * Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) peers may reach the HTTP
 * or WebSocket endpoints, and only those hosts are advertised in the pairing QR
 * code. Address parsing fails closed: anything that is not a canonical IPv4 or
 * IPv6 literal inside those exact ranges is rejected, including IPv4-mapped
 * IPv6 forms whose embedded address falls outside them, link-local addresses
 * (with or without `%zone`), unspecified addresses (`0.0.0.0`, `::`), legacy
 * octal/hex/shorthand IPv4 literals, and malformed octets.
 */
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import type { MobileSyncBindMode } from '@shared/mobileSync'

export type NetworkInterfaceMap = NodeJS.Dict<NetworkInterfaceInfo[]>

type ParsedAddress =
  | { family: 'ipv4'; octets: number[] }
  | { family: 'ipv6'; hextets: number[] }

/** Strict dotted-quad IPv4: no leading zeros, no shorthand, no hex/octal, each octet 0–255. */
function parseIpv4Strict(host: string): number[] | null {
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

/** Strict IPv6 (8 hextets with at most one `::`), allowing a strict dotted-quad tail. */
function parseIpv6Strict(host: string): number[] | null {
  if (!host.includes(':')) return null
  let text = host
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const octets = parseIpv4Strict(tail)
    if (!octets) return null
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    text = `${text.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const out: number[] = []
    for (const part of side.split(':')) {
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

/** Strips optional `[...]` brackets and a single trailing `%zone` suffix. */
function stripBracketsAndZone(raw: string): string | null {
  let value = raw
  if (!value || value.length > 128) return null
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (!value || /[\s/?#@\\[\]]/.test(value)) return null
  const zoneIndex = value.indexOf('%')
  if (zoneIndex !== -1) {
    const zone = value.slice(zoneIndex + 1)
    if (!zone || zone.includes('%')) return null
    value = value.slice(0, zoneIndex)
  }
  return value || null
}

function isIpv4MappedHextets(hextets: readonly number[]): boolean {
  return (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  )
}

/** Parses an IP literal, unwrapping IPv4-mapped IPv6 (`::ffff:a.b.c.d`) into IPv4. */
function parseAddress(raw: string | null | undefined): ParsedAddress | null {
  if (typeof raw !== 'string') return null
  const host = stripBracketsAndZone(raw)
  if (!host) return null
  const ipv4 = parseIpv4Strict(host)
  if (ipv4) return { family: 'ipv4', octets: ipv4 }
  const hextets = parseIpv6Strict(host)
  if (!hextets) return null
  if (isIpv4MappedHextets(hextets)) {
    return {
      family: 'ipv4',
      octets: [hextets[6]! >> 8, hextets[6]! & 0xff, hextets[7]! >> 8, hextets[7]! & 0xff]
    }
  }
  return { family: 'ipv6', hextets }
}

function isLoopbackParsed(address: ParsedAddress): boolean {
  if (address.family === 'ipv4') return address.octets[0] === 127
  return address.hextets.slice(0, 7).every((part) => part === 0) && address.hextets[7] === 1
}

/** Tailscale CGNAT `100.64.0.0/10` or Tailscale IPv6 ULA `fd7a:115c:a1e0::/48`. */
function isTailscaleParsed(address: ParsedAddress): boolean {
  if (address.family === 'ipv4') {
    return address.octets[0] === 100 && (address.octets[1]! & 0xc0) === 64
  }
  return address.hextets[0] === 0xfd7a && address.hextets[1] === 0x115c && address.hextets[2] === 0xa1e0
}

/** True only for a strict loopback (`127.0.0.0/8`, `::1`) or Tailscale address. */
export function isLoopbackOrTailscaleAddress(raw: string | null | undefined): boolean {
  const parsed = parseAddress(raw)
  if (!parsed) return false
  return isLoopbackParsed(parsed) || isTailscaleParsed(parsed)
}

/** True only for a strict Tailscale (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`) address. */
export function isTailscaleAddress(raw: string | null | undefined): boolean {
  const parsed = parseAddress(raw)
  return parsed !== null && isTailscaleParsed(parsed)
}

/**
 * Gate applied to `req.socket.remoteAddress` only (never client headers).
 * `'all'` preserves the historical any-interface behavior; `'tailscale-localhost'`
 * fails closed on anything outside loopback and Tailscale ranges.
 */
export function isPeerAllowedForBindMode(
  remoteAddress: string | null | undefined,
  mode: MobileSyncBindMode
): boolean {
  if (mode === 'all') return true
  return isLoopbackOrTailscaleAddress(remoteAddress)
}

/** Compresses 8 hextets into canonical RFC 5952 text (no brackets). */
function canonicalIpv6(hextets: readonly number[]): string {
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
 * Local Tailscale addresses, IPv4 first. IPv6 ULA entries are bracketed
 * (`[fd7a:115c:a1e0::1]`) because mobile clients interpolate each host straight
 * into `http://<host>:<port>/...`.
 */
export function discoverTailscaleHosts(
  ifaces: NetworkInterfaceMap = networkInterfaces()
): string[] {
  const ipv4: string[] = []
  const ipv6: string[] = []
  const seen = new Set<string>()
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.internal) continue
      const parsed = parseAddress(entry.address)
      if (!parsed || !isTailscaleParsed(parsed)) continue
      if (parsed.family === 'ipv4') {
        const ip = parsed.octets.join('.')
        if (!seen.has(ip)) {
          seen.add(ip)
          ipv4.push(ip)
        }
      } else {
        const bracketed = `[${canonicalIpv6(parsed.hextets)}]`
        if (!seen.has(bracketed)) {
          seen.add(bracketed)
          ipv6.push(bracketed)
        }
      }
    }
  }
  ipv4.sort((a, b) => a.localeCompare(b))
  ipv6.sort((a, b) => a.localeCompare(b))
  return [...ipv4, ...ipv6]
}

export function hasTailscaleInterface(
  ifaces: NetworkInterfaceMap = networkInterfaces()
): boolean {
  return discoverTailscaleHosts(ifaces).length > 0
}

/** Default bind mode for a fresh install: Tailscale-only when Tailscale is present, else `'all'`. */
export function defaultBindModeForHost(
  ifaces: NetworkInterfaceMap = networkInterfaces()
): MobileSyncBindMode {
  return hasTailscaleInterface(ifaces) ? 'tailscale-localhost' : 'all'
}

/**
 * Hosts advertised in the pairing QR code and Settings list.
 * - `'all'`: LAN Wi-Fi / Ethernet IPv4 then Tailscale IPv4 (loopback and link-local excluded).
 * - `'tailscale-localhost'`: Tailscale IPv4/IPv6 only; falls back to `127.0.0.1` when no
 *   Tailscale interface is up so the bridge never silently advertises a LAN address.
 */
export function discoverReachableHosts(
  mode: MobileSyncBindMode,
  ifaces: NetworkInterfaceMap = networkInterfaces()
): string[] {
  if (mode === 'tailscale-localhost') {
    const tailscale = discoverTailscaleHosts(ifaces)
    return tailscale.length > 0 ? tailscale : ['127.0.0.1']
  }

  const scored: Array<{ ip: string; score: number }> = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      const isIpv4 = entry.family === 'IPv4' || (entry.family as unknown) === 4
      if (!isIpv4 || entry.internal) continue
      const ip = entry.address
      if (!ip || seen.has(ip) || ip.startsWith('127.') || ip.startsWith('169.254.')) continue
      const octets = parseIpv4Strict(ip)
      if (!octets) continue
      seen.add(ip)

      let score = 50
      if (name === 'en0' || name === 'Wi-Fi' || name === 'wlan0') score = 10
      else if (octets[0] === 192 && octets[1] === 168) score = 20
      else if (octets[0] === 10) score = 25
      else if (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) score = 30
      else if (isTailscaleParsed({ family: 'ipv4', octets })) score = 35
      scored.push({ ip, score })
    }
  }

  scored.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip))
  return scored.length > 0 ? scored.map((s) => s.ip) : ['127.0.0.1']
}
