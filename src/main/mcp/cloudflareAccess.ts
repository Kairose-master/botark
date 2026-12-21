import { constants, createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

const TEAM_DOMAIN_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.cloudflareaccess\.com$/i
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const MAX_JWT_CHARS = 8_192
const MAX_KID_CHARS = 128
const MAX_IDENTITY_CHARS = 320
const MAX_AUDIENCE_CHARS = 256
export const CLOUDFLARE_ACCESS_MAX_JWKS_BYTES = 64 * 1024
export const CLOUDFLARE_ACCESS_JWKS_TIMEOUT_MS = 5_000
export const CLOUDFLARE_ACCESS_DEFAULT_TTL_MS = 5 * 60_000
export const CLOUDFLARE_ACCESS_SKEW_SEC = 30
/** Cloudflare Access session lifetime upper bound (31 days); rejects forged ancient `iat` with future `exp`. */
export const CLOUDFLARE_ACCESS_MAX_TOKEN_AGE_SEC = 31 * 24 * 3600
const JWKS_FAILURE_BASE_COOLDOWN_MS = 5_000
const JWKS_FAILURE_MAX_COOLDOWN_MS = 60_000
const MAX_JWKS_KEYS = 20

export type CloudflareAccessVerifyResult =
  | { ok: true; identity: string }
  | { ok: false; reason: string }

export interface CloudflareAccessVerifierOptions {
  teamDomain: string
  audience: string
  fetchImpl?: typeof fetch
  now?: () => number
  cacheTtlMs?: number
  skewSec?: number
}

export function normalizeCloudflareAccessTeamDomain(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Cloudflare Access team domain is required.')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 120 || /\s/.test(trimmed) || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('Invalid Cloudflare Access team domain.')
  }
  if (/^http:\/\//i.test(trimmed)) {
    throw new Error('Cloudflare Access team domain must use HTTPS (e.g. myteam.cloudflareaccess.com).')
  }
  let host = trimmed
  if (/^https:\/\//i.test(host)) host = host.slice('https://'.length)
  else if (host.includes('://')) throw new Error('Cloudflare Access team domain must use HTTPS.')
  if (host.endsWith('/')) host = host.slice(0, -1)
  if (!host || /[/?#@:\\]/.test(host) || host.endsWith('.')) {
    throw new Error('Cloudflare Access team domain must be a bare hostname like myteam.cloudflareaccess.com.')
  }
  const match = TEAM_DOMAIN_RE.exec(host)
  if (!match) {
    throw new Error('Cloudflare Access team domain must end with .cloudflareaccess.com (e.g. myteam.cloudflareaccess.com).')
  }
  return `https://${match[1]!.toLowerCase()}.cloudflareaccess.com`
}

export function tryNormalizeCloudflareAccessTeamDomain(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    return normalizeCloudflareAccessTeamDomain(raw)
  } catch {
    return undefined
  }
}

export function normalizeCloudflareAccessAudience(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Cloudflare Access AUD tag is required.')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_AUDIENCE_CHARS || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('Cloudflare Access Application AUD tag must be a non-empty string (up to 256 characters).')
  }
  return trimmed
}

export function normalizeCloudflareAccessConfig(input: {
  enabled: boolean
  teamDomain: string
  audience: string
}): { enabled: boolean; teamDomain: string; audience: string } {
  if (!input.enabled) {
    return {
      enabled: false,
      teamDomain: tryNormalizeCloudflareAccessTeamDomain(input.teamDomain)?.replace(/^https:\/\//, '') ?? '',
      audience: typeof input.audience === 'string' && !CONTROL_CHARS_RE.test(input.audience) ? input.audience.trim().slice(0, MAX_AUDIENCE_CHARS) : ''
    }
  }
  const issuer = normalizeCloudflareAccessTeamDomain(input.teamDomain)
  return {
    enabled: true,
    teamDomain: issuer.replace(/^https:\/\//, ''),
    audience: normalizeCloudflareAccessAudience(input.audience)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | undefined {
  if (!segment || segment.length > MAX_JWT_CHARS || !BASE64URL_RE.test(segment)) return undefined
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function rsaModulusBytes(n: string): number {
  const buf = Buffer.from(n, 'base64url')
  let offset = 0
  while (offset < buf.length && buf[offset] === 0) offset += 1
  return buf.length - offset
}

function importRsaSigningKey(raw: unknown): { kid: string; key: KeyObject } | undefined {
  if (!isRecord(raw)) return undefined
  if (raw['kty'] !== 'RSA') return undefined
  if (raw['alg'] !== undefined && raw['alg'] !== 'RS256') return undefined
  if (raw['use'] !== undefined && raw['use'] !== 'sig') return undefined
  const kid = raw['kid']
  const n = raw['n']
  const e = raw['e']
  if (typeof kid !== 'string' || !kid || kid.length > MAX_KID_CHARS) return undefined
  if (typeof n !== 'string' || typeof e !== 'string' || !BASE64URL_RE.test(n) || !BASE64URL_RE.test(e)) return undefined
  if (rsaModulusBytes(n) < 256) return undefined
  try {
    // Rebuild a minimal public-only JWK so unexpected private parameters are never imported.
    const key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' })
    return { kid, key }
  } catch {
    return undefined
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('JWKS response too large')
  }
  if (!response.body) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('JWKS response too large')
    return text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('JWKS response too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

/**
 * Origin-side Cloudflare Access JWT verifier (RS256 only, zero external dependencies).
 * Fetches and caches `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` with
 * redirect rejection, bounded body, timeout, unknown-kid refresh, and failure cooldown.
 */
export class CloudflareAccessVerifier {
  readonly issuer: string
  readonly jwksUrl: string
  private readonly audience: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly skewSec: number
  private keys = new Map<string, KeyObject>()
  private cacheExpiresAtMs = 0
  private unknownKidRefreshed = false
  private inFlight: Promise<boolean> | undefined
  private failureCount = 0
  private cooldownUntilMs = 0

  constructor(options: CloudflareAccessVerifierOptions) {
    this.issuer = normalizeCloudflareAccessTeamDomain(options.teamDomain)
    this.jwksUrl = `${this.issuer}/cdn-cgi/access/certs`
    this.audience = normalizeCloudflareAccessAudience(options.audience)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? Date.now
    this.cacheTtlMs = Math.max(1_000, options.cacheTtlMs ?? CLOUDFLARE_ACCESS_DEFAULT_TTL_MS)
    this.skewSec = options.skewSec ?? CLOUDFLARE_ACCESS_SKEW_SEC
  }

  async verifyRequestHeaders(headers: IncomingHttpHeaders): Promise<CloudflareAccessVerifyResult> {
    // Never read Authorization here: BotArk's Bearer token owns that header exclusively.
    const assertion = headers['cf-access-jwt-assertion']
    if (typeof assertion !== 'string' || !assertion.trim()) {
      return { ok: false, reason: 'access_missing' }
    }
    return this.verifyAssertion(assertion.trim())
  }

  async verifyAssertion(token: string): Promise<CloudflareAccessVerifyResult> {
    if (typeof token !== 'string' || !token || token.length > MAX_JWT_CHARS) {
      return { ok: false, reason: 'access_malformed' }
    }
    const parts = token.split('.')
    if (parts.length !== 3 || !parts[0] || !parts[1]) {
      return { ok: false, reason: 'access_malformed' }
    }
    const header = decodeBase64UrlJson(parts[0])
    if (!header || header['alg'] !== 'RS256') return { ok: false, reason: 'access_alg' }
    if (!parts[2] || !BASE64URL_RE.test(parts[2])) return { ok: false, reason: 'access_malformed' }
    const kid = header['kid']
    if (typeof kid !== 'string' || !kid || kid.length > MAX_KID_CHARS) {
      return { ok: false, reason: 'access_kid' }
    }
    const payload = decodeBase64UrlJson(parts[1])
    if (!payload) return { ok: false, reason: 'access_malformed' }

    const lookup = await this.lookupKey(kid)
    let key = lookup.key
    let jwksFailed = lookup.jwksFailed
    if (!key && !jwksFailed && !this.unknownKidRefreshed) {
      const refreshed = await this.refreshJwks(true)
      if (!refreshed) jwksFailed = true
      key = this.keys.get(kid)
    }
    if (!key) return { ok: false, reason: jwksFailed ? 'access_jwks' : 'access_kid' }

    const signature = Buffer.from(parts[2], 'base64url')
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
    let verified = false
    try {
      verified = verify('sha256', signingInput, { key, padding: constants.RSA_PKCS1_PADDING }, signature)
    } catch {
      verified = false
    }
    if (!verified) return { ok: false, reason: 'access_signature' }

    return this.validateClaims(payload)
  }

  private validateClaims(payload: Record<string, unknown>): CloudflareAccessVerifyResult {
    if (payload['iss'] !== this.issuer) return { ok: false, reason: 'access_iss' }
    const aud = payload['aud']
    const audMatches =
      aud === this.audience || (Array.isArray(aud) && aud.some((entry) => typeof entry === 'string' && entry === this.audience))
    if (!audMatches) return { ok: false, reason: 'access_aud' }

    const nowSec = this.now() / 1000
    const exp = payload['exp']
    if (typeof exp !== 'number' || !Number.isFinite(exp) || nowSec > exp + this.skewSec) {
      return { ok: false, reason: 'access_exp' }
    }
    const nbf = payload['nbf']
    if (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf) || nowSec + this.skewSec < nbf)) {
      return { ok: false, reason: 'access_nbf' }
    }
    const iat = payload['iat']
    if (
      typeof iat !== 'number' ||
      !Number.isFinite(iat) ||
      iat < 1 ||
      nowSec + this.skewSec < iat ||
      exp - iat > CLOUDFLARE_ACCESS_MAX_TOKEN_AGE_SEC + this.skewSec ||
      nowSec - iat > CLOUDFLARE_ACCESS_MAX_TOKEN_AGE_SEC + this.skewSec
    ) {
      return { ok: false, reason: 'access_iat' }
    }

    const rawEmail = typeof payload['email'] === 'string' ? payload['email'].trim() : ''
    const rawSub = typeof payload['sub'] === 'string' ? payload['sub'].trim() : ''
    const identity = rawEmail || rawSub
    if (!identity || identity.length > MAX_IDENTITY_CHARS || CONTROL_CHARS_RE.test(identity)) {
      return { ok: false, reason: 'access_identity' }
    }
    return { ok: true, identity }
  }

  private async lookupKey(kid: string): Promise<{ key: KeyObject | undefined; jwksFailed: boolean }> {
    let jwksFailed = false
    if (this.now() >= this.cacheExpiresAtMs) {
      this.unknownKidRefreshed = false
      const ok = await this.refreshJwks(false)
      if (!ok) jwksFailed = true
    }
    return { key: this.keys.get(kid), jwksFailed }
  }

  private async refreshJwks(forUnknownKid: boolean): Promise<boolean> {
    const now = this.now()
    if (now < this.cooldownUntilMs) return false
    if (forUnknownKid && this.unknownKidRefreshed && now < this.cacheExpiresAtMs) return false
    if (this.inFlight) return this.inFlight
    if (forUnknownKid) this.unknownKidRefreshed = true

    const run = this.fetchJwks().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined
    })
    this.inFlight = run
    return run
  }

  private async fetchJwks(): Promise<boolean> {
    try {
      const response = await this.fetchImpl(this.jwksUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(CLOUDFLARE_ACCESS_JWKS_TIMEOUT_MS)
      })
      if (response.redirected || response.headers.get('location')) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error('JWKS redirect rejected')
      }
      if (response.url) {
        const finalUrl = new URL(response.url)
        if (finalUrl.origin !== this.issuer || finalUrl.pathname !== '/cdn-cgi/access/certs') {
          await response.body?.cancel().catch(() => undefined)
          throw new Error('JWKS origin mismatch')
        }
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`JWKS HTTP ${response.status}`)
      }
      const text = await readBoundedText(response, CLOUDFLARE_ACCESS_MAX_JWKS_BYTES)
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed) || !Array.isArray(parsed['keys'])) throw new Error('Invalid JWKS payload')
      const nextKeys = new Map<string, KeyObject>()
      for (const rawKey of parsed['keys'].slice(0, MAX_JWKS_KEYS)) {
        const imported = importRsaSigningKey(rawKey)
        if (imported) nextKeys.set(imported.kid, imported.key)
      }
      if (nextKeys.size === 0) throw new Error('JWKS contained no valid RSA signing keys')
      this.keys = nextKeys
      this.cacheExpiresAtMs = this.now() + this.cacheTtlMs
      this.failureCount = 0
      this.cooldownUntilMs = 0
      return true
    } catch {
      const now = this.now()
      this.failureCount += 1
      const backoff = Math.min(JWKS_FAILURE_MAX_COOLDOWN_MS, JWKS_FAILURE_BASE_COOLDOWN_MS * 2 ** Math.min(this.failureCount - 1, 4))
      this.cooldownUntilMs = now + backoff
      this.unknownKidRefreshed = true
      if (this.cacheExpiresAtMs <= now) this.cacheExpiresAtMs = 0
      return false
    }
  }
}
