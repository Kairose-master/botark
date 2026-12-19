/**
 * `botark://peer-invite` is intentionally not `botark://pair`, so the mobile
 * sync parser cannot redeem a peer invite.
 */
import { decodeBase64Url, encodeBase64Url, sha256Hex } from '../crypto/primitives'
import { normalizeDisplayName } from './identity'

export const INVITE_TTL_SEC = 10 * 60
export const INVITE_MAX_FAILURES = 5
export const INVITE_TOKEN_BYTES = 16

export interface InviteEndpoint {
  host: string
  port: number
}

export interface ParsedInvite {
  v: 1
  idPub: Uint8Array
  staticPub: Uint8Array
  token: Uint8Array
  hosts: InviteEndpoint[]
  expiresAtSec: number
  displayName: string
}

export interface StoredInvite {
  tokenHash: string
  expiresAtSec: number
  failures: number
  createdAtMs: number
}

export interface InviteParts {
  idPub: Uint8Array
  staticPub: Uint8Array
  token: Uint8Array
  hosts: InviteEndpoint[]
  expiresAtSec: number
  displayName: string
}

function isIpv4(host: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false
  return host.split('.').every((part) => {
    if (part.length > 1 && part.startsWith('0')) return false
    const value = Number(part)
    return part === String(value) && value >= 0 && value <= 255
  })
}

function isHostname(host: string): boolean {
  return /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(host)
}

export function isInviteHost(host: string): boolean {
  if (!host || host === '0.0.0.0' || host === '::' || host.includes('%')) return false
  return isIpv4(host) || isHostname(host)
}

export function tokenHash(token: Uint8Array): string {
  return sha256Hex(token)
}

export function buildInviteUri(parts: InviteParts): string {
  if (parts.token.length !== INVITE_TOKEN_BYTES) throw new Error('Invite token must be 16 bytes')
  if (parts.idPub.length !== 32 || parts.staticPub.length !== 32) throw new Error('Invite keys must be 32 bytes')
  if (!Number.isInteger(parts.expiresAtSec) || parts.expiresAtSec <= 0) throw new Error('Invite expiry is invalid')
  if (parts.hosts.length < 1 || parts.hosts.length > 8) throw new Error('Invite needs 1-8 hosts')
  const hosts = parts.hosts.map((endpoint) => {
    if (!isInviteHost(endpoint.host) || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
      throw new Error('Invite host is invalid')
    }
    return `${endpoint.host}:${endpoint.port}`
  })
  const url = new URL('botark://peer-invite')
  url.searchParams.set('v', '1')
  url.searchParams.set('id', encodeBase64Url(parts.idPub))
  url.searchParams.set('s', encodeBase64Url(parts.staticPub))
  url.searchParams.set('t', encodeBase64Url(parts.token))
  url.searchParams.set('h', hosts.join(','))
  url.searchParams.set('exp', String(parts.expiresAtSec))
  url.searchParams.set('n', normalizeDisplayName(parts.displayName))
  return url.toString()
}

function decodeKey(value: string | null, label: string): Uint8Array {
  if (!value) throw new TypeError(`Invite is missing ${label}`)
  const bytes = decodeBase64Url(value)
  if (bytes.length !== 32) throw new TypeError(`Invite ${label} must be 32 bytes`)
  return bytes
}

export function parseInviteUri(uri: string): ParsedInvite {
  if (typeof uri !== 'string' || uri.length < 1 || uri.length > 4096) throw new TypeError('Invite link is invalid')
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    throw new TypeError('Invite link is invalid')
  }
  if (url.protocol !== 'botark:' || url.hostname !== 'peer-invite') {
    throw new TypeError('Invite link is not a BotArk peer invite')
  }
  if (url.searchParams.get('v') !== '1') throw new TypeError('Unsupported invite version')
  const token = decodeBase64Url(url.searchParams.get('t') ?? '')
  if (token.length !== INVITE_TOKEN_BYTES) throw new TypeError('Invite token must be 16 bytes')
  const exp = Number(url.searchParams.get('exp'))
  if (!Number.isInteger(exp) || exp <= 0) throw new TypeError('Invite expiry is invalid')
  const hostField = url.searchParams.get('h') ?? ''
  const hosts = hostField.split(',').filter((item) => item.length > 0).map((item) => {
    const splitAt = item.lastIndexOf(':')
    if (splitAt <= 0) throw new TypeError('Invite host is invalid')
    const host = item.slice(0, splitAt)
    const port = Number(item.slice(splitAt + 1))
    if (!isInviteHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new TypeError('Invite host is invalid')
    }
    return { host, port }
  })
  if (hosts.length < 1 || hosts.length > 8) throw new TypeError('Invite host is invalid')
  const displayName = normalizeDisplayName(url.searchParams.get('n') ?? '')
  return {
    v: 1,
    idPub: decodeKey(url.searchParams.get('id'), 'id'),
    staticPub: decodeKey(url.searchParams.get('s'), 'static key'),
    token,
    hosts,
    expiresAtSec: exp,
    displayName
  }
}
