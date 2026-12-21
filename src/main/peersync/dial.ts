/**
 * Dial-time DNS and IP check.
 *
 * A stored hint is never passed to the socket as a hostname. Resolve it,
 * require every answer to pass `assertDialableAddress`, then connect to one
 * verified IP. That closes the window where a name resolves to a LAN address
 * for the check and a public or metadata address for the connect.
 */
import { lookup } from 'node:dns/promises'
import { PeerSyncError } from './errors'
import { MOBILE_SYNC_PORT, assertDialableAddress, parsePeerEndpoint } from './endpoints'
import { PEER_SYNC_PATH } from './limits'

export async function lookupPeerHost(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true })
  return records.map((record) => record.address)
}

export function dialWebSocketUrl(address: string, port: number): string {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || port === MOBILE_SYNC_PORT) {
    throw new PeerSyncError('dial', 'Dial port is not allowed')
  }
  if (address.includes('/') || address.includes('?') || address.includes('#') || address.includes('@')) {
    throw new PeerSyncError('dial', 'Dial address is not allowed')
  }
  const host = address.includes(':') ? `[${address}]` : address
  return `ws://${host}:${port}${PEER_SYNC_PATH}`
}

export interface DialTarget {
  address: string
  port: number
  /** WebSocket URL whose host is the verified IP, with no query or userinfo. */
  url: string
}

export async function resolveDialTarget(
  endpoint: string,
  options: {
    resolveHost?: (host: string) => Promise<readonly string[]>
    allowLoopback?: boolean
  } = {}
): Promise<DialTarget> {
  const parsed = parsePeerEndpoint(endpoint)
  const resolveHost = options.resolveHost ?? lookupPeerHost
  const address = await verifyHost(parsed.host, resolveHost, options.allowLoopback === true)
  return { address, port: parsed.port, url: dialWebSocketUrl(address, parsed.port) }
}

async function verifyHost(
  host: string,
  resolveHost: (host: string) => Promise<readonly string[]>,
  allowLoopback: boolean
): Promise<string> {
  if (isIpLiteral(host)) return assertDialableAddress(host, { allowLoopback })
  let answers: readonly string[]
  try {
    answers = await resolveHost(host)
  } catch (error) {
    if (error instanceof PeerSyncError) throw error
    throw new PeerSyncError('dial', 'DNS lookup failed', { cause: error })
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new PeerSyncError('dial', 'DNS lookup returned no addresses')
  }
  const verified = answers.map((answer) => assertDialableAddress(answer, { allowLoopback }))
  return verified[0]!
}

function isIpLiteral(host: string): boolean {
  if (host.includes(':')) return true
  const parts = host.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}
