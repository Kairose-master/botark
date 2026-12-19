import { createHash } from 'node:crypto'

export const GOOGLE_SIGNING_COOKIE_NAMES = ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'] as const
export const GOOGLE_SESSION_COOKIE_NAMES = ['SID', '__Secure-1PSID', '__Secure-3PSID'] as const
export const GOOGLE_DEFAULT_AUTH_USER_INDICES = ['0', '1', '2', '3'] as const

export function isGoogleSigningCookie(name: string): boolean {
  return (GOOGLE_SIGNING_COOKIE_NAMES as readonly string[]).includes(name)
}

export function isGoogleSessionCookie(name: string): boolean {
  return (GOOGLE_SESSION_COOKIE_NAMES as readonly string[]).includes(name)
}

const HOST_SCOPED_COOKIE_NAMES = new Set(['OSID', '__Secure-OSID', 'LSID', '__Host-1PLSID', '__Host-3PLSID', '__Host-GAPS'])

function cookieScopeScore(cookie: { name: string; domain?: string; hostOnly?: boolean }): number {
  if (cookie.domain === undefined && cookie.hostOnly === undefined) return 0
  const host = cookie.domain?.replace(/^\./, '').toLowerCase() ?? ''
  const hostOnly = cookie.hostOnly ?? Boolean(cookie.domain && !cookie.domain.startsWith('.'))
  if (HOST_SCOPED_COOKIE_NAMES.has(cookie.name)) {
    return hostOnly ? 3 : host === 'google.com' ? 1 : 2
  }
  // Shared Google session cookies belong to `.google.com`; a stale host-only cookie on a
  // subdomain must not shadow the fresh domain cookie within the same origin query.
  if (host === 'google.com' && !hostOnly) return 3
  return hostOnly ? 1 : 2
}

/**
 * Merge cookies ordered from lowest to highest origin precedence, keeping at
 * most one value per cookie name within each origin.
 */
export function mergeGoogleCookies(
  cookieGroups: ReadonlyArray<ReadonlyArray<{ name: string; value: string; domain?: string; hostOnly?: boolean }>>
): Array<{ name: string; value: string }> {
  const merged = new Map<string, string>()
  for (const cookies of cookieGroups) {
    const bestAtOrigin = new Map<string, { value: string; score: number }>()
    for (const cookie of cookies) {
      if (!cookie.value) continue
      const score = cookieScopeScore(cookie)
      const prev = bestAtOrigin.get(cookie.name)
      if (!prev || score > prev.score) {
        bestAtOrigin.set(cookie.name, { value: cookie.value, score })
      }
    }
    for (const [name, entry] of bestAtOrigin) {
      merged.set(name, entry.value)
    }
  }
  return [...merged.entries()].map(([name, value]) => ({ name, value }))
}

export function parseGoogleAuthUser(value: string | null | undefined): string | undefined {
  return value && /^(?:0|[1-9]\d{0,2})$/.test(value) ? value : undefined
}

export function buildGoogleAuthUserCandidates(
  preferredAuthUser?: string,
  savedAuthUser?: string
): string[] {
  const candidates: string[] = []
  for (const value of [
    parseGoogleAuthUser(preferredAuthUser),
    parseGoogleAuthUser(savedAuthUser),
    ...GOOGLE_DEFAULT_AUTH_USER_INDICES
  ]) {
    if (value !== undefined && !candidates.includes(value)) candidates.push(value)
  }
  return candidates
}

export function googleAuthUserFromUrl(rawUrl: string, allowedOrigins: readonly string[]): string | undefined {
  try {
    const url = new URL(rawUrl)
    if (!allowedOrigins.includes(url.origin)) return
    return parseGoogleAuthUser(url.searchParams.get('authuser') ?? /^\/u\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1])
  } catch {
    return undefined
  }
}

function sha1Hex(input: string): string {
  return createHash('sha1').update(input, 'utf8').digest('hex')
}

function formatSapisidToken(scheme: string, cookieValue: string, origin: string, tsSec: number): string {
  const digest = sha1Hex(`${tsSec} ${cookieValue} ${origin}`)
  return `${scheme} ${tsSec}_${digest}`
}

/** Compute Google's first-party `SAPISIDHASH ... SAPISID1PHASH ... SAPISID3PHASH` header. */
export function buildSapisidAuthHeader(
  cookies: ReadonlyArray<{ name: string; value: string }>,
  origin: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): string | null {
  const map = new Map<string, string>()
  for (const c of cookies) {
    if (c.name && c.value) map.set(c.name, c.value)
  }
  const sapisid = map.get('SAPISID') || map.get('__Secure-3PAPISID')
  const sapisid1p = map.get('__Secure-1PAPISID')
  const sapisid3p = map.get('__Secure-3PAPISID')

  const parts: string[] = []
  if (sapisid) parts.push(formatSapisidToken('SAPISIDHASH', sapisid, origin, nowSec))
  if (sapisid1p) parts.push(formatSapisidToken('SAPISID1PHASH', sapisid1p, origin, nowSec))
  if (sapisid3p) parts.push(formatSapisidToken('SAPISID3PHASH', sapisid3p, origin, nowSec))
  return parts.length > 0 ? parts.join(' ') : null
}
