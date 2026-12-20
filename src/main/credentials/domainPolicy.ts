import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { CredentialDomainMatchMode } from '@shared/credentialVault'
import { CredentialVaultError } from './errors'
import {
  PSL_EXACT_RULES,
  PSL_ICANN_TLDS,
  PSL_EXCEPTION_RULES,
  PSL_WILDCARD_PARENTS
} from './pslSnapshot'

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

const EXACT_RULES = new Set(PSL_EXACT_RULES.split('\n'))
const WILDCARD_PARENTS = new Set(PSL_WILDCARD_PARENTS.split('\n'))
const EXCEPTION_RULES = new Set(PSL_EXCEPTION_RULES.split('\n'))
const ICANN_TLDS = new Set(PSL_ICANN_TLDS.split('\n'))

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function canonicalizeIpv6(inner: string): string {
  try {
    return stripIpv6Brackets(new URL(`http://[${inner}]/`).hostname.toLowerCase())
  } catch {
    throw new CredentialVaultError('invalid_domain', 'Invalid IPv6 host.')
  }
}

/**
 * Official Public Suffix List algorithm (https://publicsuffix.org/list/):
 * 1. An exception rule (!a.b.c) wins and its public suffix drops the leftmost label (b.c).
 * 2. Otherwise the longest matching exact or wildcard (*.) rule wins.
 * 3. Returns undefined for unrecognized TLDs so callers fail closed to exact-host matching.
 */
function publicSuffixLabelCount(labels: readonly string[]): number | undefined {
  for (let i = 0; i < labels.length; i++) {
    const candidate = labels.slice(i).join('.')
    if (EXCEPTION_RULES.has(candidate)) {
      return Math.max(1, labels.length - i - 1)
    }
  }
  let matched = 0
  for (let i = 0; i < labels.length; i++) {
    const candidate = labels.slice(i).join('.')
    if (EXACT_RULES.has(candidate)) {
      matched = labels.length - i
      break
    }
  }
  for (let i = 1; i < labels.length; i++) {
    const parent = labels.slice(i).join('.')
    if (WILDCARD_PARENTS.has(parent)) {
      matched = Math.max(matched, labels.length - i + 1)
      break
    }
  }
  if (matched > 0) return matched
  const tld = labels[labels.length - 1] ?? ''
  if (ICANN_TLDS.has(tld)) return 1
  return undefined
}

export function isLoopbackHostname(hostname: string): boolean {
  let host = stripIpv6Brackets(hostname.trim().toLowerCase().replace(/\.$/, ''))
  if (isIP(host) === 6) {
    try {
      host = canonicalizeIpv6(host)
    } catch {
      return false
    }
  }
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
}

export function normalizeDomain(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CredentialVaultError('invalid_domain', 'Domain must be a non-empty hostname without wildcards.')
  }
  const value = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!value || value.length > 253) {
    throw new CredentialVaultError('invalid_domain', 'Domain must be a non-empty hostname without wildcards.')
  }
  if (
    value.includes('*') ||
    value.includes('://') ||
    /[/?#@\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new CredentialVaultError('invalid_domain', `Invalid domain "${raw.slice(0, 80)}". Enter a hostname only (no wildcards, scheme, path, or port).`)
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1)
    if (isIP(inner) !== 6) {
      throw new CredentialVaultError('invalid_domain', 'Invalid IPv6 host.')
    }
    return canonicalizeIpv6(inner)
  }
  if (isIP(value) === 6) return canonicalizeIpv6(value)
  if (isIP(value) === 4) {
    const parts = value.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new CredentialVaultError('invalid_domain', 'Invalid IPv4 address.')
    }
    return parts.join('.')
  }
  if (value.includes(':')) {
    throw new CredentialVaultError('invalid_domain', 'Enter a hostname only (no port).')
  }
  const ascii = domainToASCII(value)
  if (!ascii || ascii.length > 253) {
    throw new CredentialVaultError('invalid_domain', `Invalid domain "${raw.slice(0, 80)}".`)
  }
  const labels = ascii.split('.')
  if (labels.some((label) => !LABEL_RE.test(label))) {
    throw new CredentialVaultError('invalid_domain', `Invalid domain "${raw.slice(0, 80)}".`)
  }
  if (labels.length === 1 && ascii !== 'localhost') {
    throw new CredentialVaultError('invalid_domain', 'Single-label hostnames and bare top-level domains cannot be used as credential domains.')
  }
  if (labels.length >= 2) {
    const suffixCount = publicSuffixLabelCount(labels)
    if (suffixCount !== undefined && suffixCount >= labels.length) {
      throw new CredentialVaultError('invalid_domain', `"${ascii}" is a shared public suffix; specify your full site domain instead.`)
    }
  }
  return ascii
}

/**
 * Returns the registrable domain (eTLD+1) per the bundled ICANN + PRIVATE PSL snapshot,
 * or undefined when it cannot be confidently determined (IPs, localhost, bare public
 * suffixes, or unrecognized TLDs) so authorization fails closed to exact-host matching.
 */
export function registrableDomain(rawHostname: string): string | undefined {
  let host: string
  try {
    host = normalizeDomain(rawHostname)
  } catch {
    return undefined
  }
  if (isIP(host) !== 0 || host === 'localhost') return undefined
  const labels = host.split('.')
  if (labels.length < 2) return undefined
  const suffixCount = publicSuffixLabelCount(labels)
  if (suffixCount === undefined || labels.length <= suffixCount) return undefined
  return labels.slice(-(suffixCount + 1)).join('.')
}

export function normalizeDomainList(domains: readonly string[]): string[] {
  if (!Array.isArray(domains) || domains.length === 0 || domains.length > 32) {
    throw new CredentialVaultError('invalid_domain', 'Provide between 1 and 32 allowed website domains.')
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of domains) {
    const normalized = normalizeDomain(raw)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

export function isDomainAllowed(
  rawHostname: string,
  allowedDomains: readonly string[],
  matchMode: CredentialDomainMatchMode
): boolean {
  let host: string
  try {
    host = normalizeDomain(rawHostname)
  } catch {
    return false
  }
  const hostReg = matchMode === 'etld1' ? registrableDomain(host) : undefined
  for (const candidate of allowedDomains) {
    let allowed: string
    try {
      allowed = normalizeDomain(candidate)
    } catch {
      continue
    }
    if (host === allowed) return true
    if (matchMode === 'etld1' && hostReg) {
      const allowedReg = registrableDomain(allowed)
      if (allowedReg && hostReg === allowedReg) return true
    }
  }
  return false
}

export interface ParsedCredentialTargetUrl {
  url: URL
  origin: string
  hostname: string
  isLoopbackHttp: boolean
}

export function parseCredentialTargetUrl(
  raw: unknown,
  opts: { allowHttpLoopback?: boolean } = {}
): ParsedCredentialTargetUrl {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) {
    throw new CredentialVaultError('invalid_url', 'A valid HTTPS login URL is required.')
  }
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new CredentialVaultError('invalid_url', 'A valid HTTPS login URL is required.')
  }
  if (url.username || url.password) {
    throw new CredentialVaultError('invalid_url', 'Login URLs must not embed usernames or passwords.')
  }
  const bareHost = stripIpv6Brackets(url.hostname)
  const loopback = isLoopbackHostname(bareHost)
  if (url.protocol === 'http:') {
    if (!loopback || opts.allowHttpLoopback === false) {
      throw new CredentialVaultError('invalid_url', 'Credential autofill requires HTTPS (HTTP is allowed only on loopback for local testing).')
    }
  } else if (url.protocol !== 'https:') {
    throw new CredentialVaultError('invalid_url', 'Only HTTPS login pages are eligible for credential autofill.')
  }
  const hostname = normalizeDomain(bareHost)
  return {
    url,
    origin: url.origin,
    hostname,
    isLoopbackHttp: url.protocol === 'http:' && loopback
  }
}

export function domainFromLoginUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  const trimmed = rawUrl.trim()
  if (!trimmed) return undefined
  try {
    return parseCredentialTargetUrl(trimmed).hostname
  } catch {
    try {
      return normalizeDomain(trimmed)
    } catch {
      return undefined
    }
  }
}
