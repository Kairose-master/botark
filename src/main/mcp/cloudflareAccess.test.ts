import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  CloudflareAccessVerifier,
  normalizeCloudflareAccessAudience,
  normalizeCloudflareAccessConfig,
  normalizeCloudflareAccessTeamDomain
} from './cloudflareAccess'

const TEAM = 'myteam.cloudflareaccess.com'
const ISSUER = `https://${TEAM}`
const AUD = '4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2'

function rsaFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = publicKey.export({ format: 'jwk' })
  return { publicKey, privateKey, jwk: { ...jwk, kid: 'kid-1', alg: 'RS256', use: 'sig' } }
}

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function makeJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'RS256', kid: 'kid-1', typ: 'JWT' }
): string {
  const signingInput = `${encodeJson(header)}.${encodeJson(claims)}`
  const sig = sign('sha256', Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url')
  return `${signingInput}.${sig}`
}

function jwksResponse(...keys: unknown[]): Response {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

function validClaims(nowSec: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUD,
    sub: 'user-123',
    email: 'alice@example.com',
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 300,
    ...overrides
  }
}

describe('Cloudflare Access team domain & AUD validation (SSRF / open-redirect guards)', () => {
  it('accepts only exact HTTPS *.cloudflareaccess.com team origins', () => {
    expect(normalizeCloudflareAccessTeamDomain('myteam.cloudflareaccess.com')).toBe(ISSUER)
    expect(normalizeCloudflareAccessTeamDomain('https://MyTeam.cloudflareaccess.com/')).toBe(ISSUER)
  })

  it.each([
    '',
    'http://myteam.cloudflareaccess.com',
    'evil.example.com',
    'myteam.cloudflareaccess.com.evil.com',
    'myteam.cloudflareaccess.com@evil.com',
    'https://myteam.cloudflareaccess.com:8443',
    'https://myteam.cloudflareaccess.com/cdn-cgi/access/certs',
    'https://myteam.cloudflareaccess.com/?next=https://evil.com',
    'https://myteam.cloudflareaccess.com/#frag',
    'myteam.cloudflareaccess.com.',
    'a.b.cloudflareaccess.com',
    '127.0.0.1',
    'localhost',
    'http://169.254.169.254/latest/meta-data',
    'https://user:pass@myteam.cloudflareaccess.com'
  ])('rejects unsafe team domain %s', (raw) => {
    expect(() => normalizeCloudflareAccessTeamDomain(raw)).toThrow()
  })

  it('requires a non-empty bounded AUD tag without control characters', () => {
    expect(normalizeCloudflareAccessAudience(` ${AUD} `)).toBe(AUD)
    expect(() => normalizeCloudflareAccessAudience('')).toThrow()
    expect(() => normalizeCloudflareAccessAudience('   ')).toThrow()
    expect(() => normalizeCloudflareAccessAudience('abc\nxyz')).toThrow()
    expect(() => normalizeCloudflareAccessAudience('x'.repeat(300))).toThrow()
  })
})

describe('CloudflareAccessVerifier RS256 JWKS verification', () => {
  it('verifies a valid RS256 assertion, caches JWKS, and passes redirect:error with timeout', async () => {
    const key = rsaFixture()
    const nowSec = 1_800_000_000
    const fetchImpl = vi.fn<typeof fetch>(async () => jwksResponse(key.jwk))
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl,
      now: () => nowSec * 1000
    })
    const jwt = makeJwt(key.privateKey, validClaims(nowSec))

    const first = await verifier.verifyAssertion(jwt)
    expect(first).toEqual({ ok: true, identity: 'alice@example.com' })
    const second = await verifier.verifyAssertion(jwt)
    expect(second).toEqual({ ok: true, identity: 'alice@example.com' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe(`${ISSUER}/cdn-cgi/access/certs`)
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: 'error' })
    expect(fetchImpl.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('accepts array aud containing the configured AUD and falls back to sub when email is absent', async () => {
    const key = rsaFixture()
    const nowSec = 1_800_000_000
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl: async () => jwksResponse(key.jwk),
      now: () => nowSec * 1000
    })
    const jwt = makeJwt(key.privateKey, validClaims(nowSec, { aud: ['other', AUD], email: '', sub: 'svc-client-id' }))
    await expect(verifier.verifyAssertion(jwt)).resolves.toEqual({ ok: true, identity: 'svc-client-id' })
  })

  it('rejects wrong AUD, wrong ISS, expired, future nbf/iat, missing identity, bad signature, and non-RS256 alg', async () => {
    const key = rsaFixture()
    const other = rsaFixture()
    const nowSec = 1_800_000_000
    const fetchImpl = vi.fn(async () => jwksResponse(key.jwk))
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl,
      now: () => nowSec * 1000
    })
    // Warm cache so claim/signature rejections below do not depend on network.
    await verifier.verifyAssertion(makeJwt(key.privateKey, validClaims(nowSec)))
    fetchImpl.mockClear()

    const cases: Array<[string, string]> = [
      ['aud', makeJwt(key.privateKey, validClaims(nowSec, { aud: 'wrong-aud' }))],
      ['iss', makeJwt(key.privateKey, validClaims(nowSec, { iss: 'https://other.cloudflareaccess.com' }))],
      ['iss', makeJwt(key.privateKey, validClaims(nowSec, { iss: `${ISSUER}/` }))],
      ['exp', makeJwt(key.privateKey, validClaims(nowSec, { exp: nowSec - 120 }))],
      ['nbf', makeJwt(key.privateKey, validClaims(nowSec, { nbf: nowSec + 120 }))],
      ['iat', makeJwt(key.privateKey, validClaims(nowSec, { iat: nowSec + 120 }))],
      ['identity', makeJwt(key.privateKey, validClaims(nowSec, { sub: '', email: '' }))],
      ['signature', makeJwt(other.privateKey, validClaims(nowSec))],
      ['alg', makeJwt(key.privateKey, validClaims(nowSec), { alg: 'HS256', kid: 'kid-1' })],
      ['alg', `${encodeJson({ alg: 'none' })}.${encodeJson(validClaims(nowSec))}.`]
    ]
    for (const [expectedReason, jwt] of cases) {
      const result = await verifier.verifyAssertion(jwt)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe(`access_${expectedReason}`)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('refreshes JWKS once on unknown kid and accepts the rotated key', async () => {
    const oldKey = rsaFixture()
    const rotatedKey = rsaFixture()
    rotatedKey.jwk.kid = 'kid-2'
    const nowSec = 1_800_000_000
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      return calls === 1 ? jwksResponse(oldKey.jwk) : jwksResponse(oldKey.jwk, rotatedKey.jwk)
    })
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl,
      now: () => nowSec * 1000
    })
    await verifier.verifyAssertion(makeJwt(oldKey.privateKey, validClaims(nowSec)))
    expect(calls).toBe(1)

    const rotatedJwt = makeJwt(rotatedKey.privateKey, validClaims(nowSec), { alg: 'RS256', kid: 'kid-2' })
    await expect(verifier.verifyAssertion(rotatedJwt)).resolves.toEqual({ ok: true, identity: 'alice@example.com' })
    expect(calls).toBe(2)
  })

  it('rate-limits JWKS fetch failures and fails closed without raw token leakage', async () => {
    const key = rsaFixture()
    const nowSec = 1_800_000_000
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl,
      now: () => nowSec * 1000
    })
    const jwt = makeJwt(key.privateKey, validClaims(nowSec))
    const first = await verifier.verifyAssertion(jwt)
    const second = await verifier.verifyAssertion(jwt)
    expect(first.ok).toBe(false)
    expect(second.ok).toBe(false)
    expect(JSON.stringify([first, second])).not.toContain(jwt)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects oversized JWKS responses and redirected responses', async () => {
    const key = rsaFixture()
    const nowSec = 1_800_000_000
    const huge = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl: async () => new Response('x'.repeat(200_000), { status: 200 }),
      now: () => nowSec * 1000
    })
    expect((await huge.verifyAssertion(makeJwt(key.privateKey, validClaims(nowSec)))).ok).toBe(false)

    const redirected = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl: async () =>
        new Response(JSON.stringify({ keys: [key.jwk] }), {
          status: 200,
          headers: { Location: 'https://evil.example/jwks' }
        }),
      now: () => nowSec * 1000
    })
    // A response carrying a redirect Location header or cross-origin final URL must never be trusted.
    const res = await redirected.verifyAssertion(makeJwt(key.privateKey, validClaims(nowSec)))
    expect(res.ok).toBe(false)
  })

  it('never confuses Authorization Bearer with Cf-Access-Jwt-Assertion', async () => {
    const key = rsaFixture()
    const nowSec = 1_800_000_000
    const fetchImpl = vi.fn(async () => jwksResponse(key.jwk))
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl,
      now: () => nowSec * 1000
    })
    const jwt = makeJwt(key.privateKey, validClaims(nowSec))
    const onlyBearer = await verifier.verifyRequestHeaders({ authorization: `Bearer ${jwt}` })
    expect(onlyBearer).toEqual({ ok: false, reason: 'access_missing' })
    expect(fetchImpl).not.toHaveBeenCalled()

    const withHeader = await verifier.verifyRequestHeaders({ 'cf-access-jwt-assertion': jwt })
    expect(withHeader).toEqual({ ok: true, identity: 'alice@example.com' })
  })
})

describe('CloudflareAccessVerifier review regressions (#247)', () => {
  it('reports access_jwks (not access_kid) when refreshing an expired cache fails', async () => {
    const key = rsaFixture()
    let nowMs = 1_800_000_000_000
    let shouldFail = false
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (shouldFail) throw new TypeError('network down')
      return jwksResponse(key.jwk)
    })
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl,
      now: () => nowMs,
      cacheTtlMs: 1_000
    })
    const jwt = makeJwt(key.privateKey, validClaims(nowMs / 1000))
    await expect(verifier.verifyAssertion(jwt)).resolves.toEqual({ ok: true, identity: 'alice@example.com' })

    nowMs += 2_000
    shouldFail = true
    // Cached kid still verifies during a transient outage; an unknown rotated kid reports access_jwks.
    const cachedJwt = makeJwt(key.privateKey, validClaims(nowMs / 1000))
    await expect(verifier.verifyAssertion(cachedJwt)).resolves.toEqual({ ok: true, identity: 'alice@example.com' })
    const rotatedJwt = makeJwt(key.privateKey, validClaims(nowMs / 1000), { alg: 'RS256', kid: 'kid-2' })
    await expect(verifier.verifyAssertion(rotatedJwt)).resolves.toEqual({ ok: false, reason: 'access_jwks' })
  })

  it('rejects absurdly old iat even when exp is still in the future', async () => {
    const key = rsaFixture()
    const nowSec = 1_800_000_000
    const verifier = new CloudflareAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      fetchImpl: async () => jwksResponse(key.jwk),
      now: () => nowSec * 1000
    })
    const ancient = makeJwt(key.privateKey, validClaims(nowSec, { iat: 0, nbf: 0, exp: nowSec + 600 }))
    await expect(verifier.verifyAssertion(ancient)).resolves.toEqual({ ok: false, reason: 'access_iat' })
  })

  it('exposes strict real config validation helper for Settings and IPC', () => {
    expect(normalizeCloudflareAccessConfig({ enabled: true, teamDomain: TEAM, audience: AUD })).toEqual({
      enabled: true,
      teamDomain: TEAM,
      audience: AUD
    })
    expect(() => normalizeCloudflareAccessConfig({ enabled: true, teamDomain: '', audience: '' })).toThrow()
    expect(() => normalizeCloudflareAccessConfig({ enabled: true, teamDomain: TEAM, audience: '' })).toThrow()
    expect(normalizeCloudflareAccessConfig({ enabled: false, teamDomain: '', audience: '' })).toEqual({
      enabled: false,
      teamDomain: '',
      audience: ''
    })
  })
})
