/**
 * LAN and Tailscale addresses safe to bind and to put in an invite.
 * Loopback is never returned. There is no `0.0.0.0` fallback.
 */
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { assertDialableAddress } from './endpoints'

export function discoverPeerSyncHosts(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): string[] {
  const scored: Array<{ ip: string; score: number }> = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.internal) continue
      const ip = entry.address
      if (!ip || seen.has(ip)) continue
      let canonical: string
      try {
        canonical = assertDialableAddress(ip)
      } catch {
        continue
      }
      if (seen.has(canonical)) continue
      seen.add(canonical)
      let score = 50
      if (name === 'en0' || name === 'Wi-Fi' || name === 'wlan0') score = 10
      else if (canonical.startsWith('192.168.')) score = 20
      else if (canonical.startsWith('10.')) score = 25
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(canonical)) score = 30
      else if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(canonical)) score = 35
      scored.push({ ip: canonical, score })
    }
  }
  scored.sort((a, b) => a.score - b.score || (a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0))
  return scored.map((item) => item.ip)
}
