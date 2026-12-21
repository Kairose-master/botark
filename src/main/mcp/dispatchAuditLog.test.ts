import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DispatchAuditLog, redactDispatchSummary } from './dispatchAuditLog'

describe('redactDispatchSummary', () => {
  it('redacts bearer tokens, API keys, passwords, long token-like strings, and card numbers', () => {
    const fakeBearer = 'abcdef1234567890_TOKENSECRET'
    const fakeApiKey = ['sk', 'testfixture1234567890abcdef'].join('-')
    const fakeGithub = ['ghp', '1234567890abcdefghijklmnop'].join('_')
    const fakeSlack = ['xoxb', '123456789012', 'abcdefghijklmnop'].join('-')
    const fakeCard = '4111 1111 1111 1111'
    const raw =
      `Send Authorization: Bearer ${fakeBearer} with api_key=${fakeApiKey} ` +
      `password="hunter2-secret" token: ${fakeGithub} ` +
      `card ${fakeCard} and key ${fakeSlack}`
    const out = redactDispatchSummary(raw)
    expect(out).not.toContain(fakeBearer)
    expect(out).not.toContain(fakeApiKey)
    expect(out).not.toContain('hunter2-secret')
    expect(out).not.toContain(fakeGithub)
    expect(out).not.toContain(fakeCard)
    expect(out).not.toContain(fakeSlack)
    expect(out).toContain('[REDACTED]')
  })

  it('redacts JSON-quoted secret pairs and underscore/hyphen compound keys even for short values', () => {
    const raw =
      '{"password":"hunter2","api_key":"shortsecret","session_token":"sess-tok-abc","session_id":"sid-12345"} ' +
      'session_token=plain-sess-token session_id=sid-999 auth: my-auth-secret private_key=priv-key-value ' +
      'cookie="session=xyz123" auth-token=tok-xyz'
    const out = redactDispatchSummary(raw)
    for (const leaked of [
      'hunter2',
      'shortsecret',
      'sess-tok-abc',
      'sid-12345',
      'plain-sess-token',
      'sid-999',
      'my-auth-secret',
      'priv-key-value',
      'session=xyz123',
      'tok-xyz'
    ]) {
      expect(out, `leaked ${leaked}`).not.toContain(leaked)
    }
    expect(out).toContain('"password":"[REDACTED]"')
    expect(out).toContain('"api_key":"[REDACTED]"')
    expect(out).toContain('session_token=[REDACTED]')
  })

  it('collapses whitespace/control chars and truncates long private bodies', () => {
    const long = `Line one\nLine two\u0000 ${'x'.repeat(600)}`
    const out = redactDispatchSummary(long, 120)
    expect(out.length).toBeLessThanOrEqual(121)
    expect(out).not.toContain('\n')
    expect(out).not.toContain('\u0000')
    expect(out.startsWith('Line one Line two')).toBe(true)
    expect(out.endsWith('…')).toBe(true)
  })

  it('redacts Cloudflare Access JWTs and cloudflared tunnel tokens even with short signature segments', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.ab12'
    const tunnelToken = Buffer.from(
      JSON.stringify({ a: 'acc1234567890', t: '11111111-2222-4333-8444-555555555555', s: 'secret-bytes' })
    ).toString('base64')
    const out = redactDispatchSummary(`Cf-Access-Jwt-Assertion: ${jwt} cloudflared --token ${tunnelToken}`)
    expect(out).not.toContain(jwt)
    expect(out).not.toContain('ab12')
    expect(out).not.toContain(tunnelToken)
    expect(out).toContain('[REDACTED]')
  })

  it('redacts compound Cloudflare keys, non-eyJ JWTs, and whitespace-padded headers while preserving public hostnames', () => {
    const prettyJwt = 'ewogImEiOiAieCJ9.c2hvcnQ.c2ln'
    const cases: Array<[string, string[]]> = [
      ['TUNNEL_TOKEN=abcdefghijklmnopqrstuvwx', ['abcdefghijklmnopqrstuvwx']],
      ['{"TUNNEL_TOKEN":"abcdefghijklmnop"}', ['abcdefghijklmnop']],
      [`Cf-Access-Jwt-Assertion:   ${prettyJwt}`, [prettyJwt, 'c2hvcnQ', 'c2ln']],
      [`cf-access-jwt-assertion = ${prettyJwt}`, [prettyJwt, 'c2hvcnQ', 'c2ln']],
      [`{"cf-access-jwt-assertion":"${prettyJwt}"}`, [prettyJwt, 'c2hvcnQ', 'c2ln']],
      ['CF-Access-Client-Id: client-123.access CF-Access-Client-Secret=secret-cf-value-99', ['client-123.access', 'secret-cf-value-99']]
    ]
    for (const [raw, secrets] of cases) {
      const out = redactDispatchSummary(raw)
      for (const secret of secrets) {
        expect(out, `leaked ${secret} from ${raw}`).not.toContain(secret)
      }
      expect(out).toContain('[REDACTED]')
    }
    expect(redactDispatchSummary('Visit https://split-chunk-host.trycloudflare.com or mcp.example.com')).toContain(
      'split-chunk-host.trycloudflare.com'
    )
  })
})

describe('DispatchAuditLog', () => {
  let dir: string
  let filePath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'botark-dispatch-audit-'))
    filePath = join(dir, 'audit.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('bounds entries as a ring buffer and persists atomically with 0600 permissions', async () => {
    let clock = 1_000
    const log = new DispatchAuditLog({ filePath, maxEntries: 3, now: () => ++clock })
    for (let i = 1; i <= 5; i++) {
      log.record({
        tokenId: `tok_${i}`,
        tokenLabel: `Token ${i}`,
        clientAddress: '127.0.0.1',
        tool: 'delegate_task',
        category: 'send',
        target: 'acc-1:agent-a',
        summary: `task ${i} Bearer super-secret-raw-token-123456`,
        decision: 'allow',
        outcome: 'ok'
      })
    }

    log.record({
      tokenId: 'tok_json',
      tokenLabel: 'JSON Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      summary: '{"password":"json-secret-pw","session_id":"raw-sid-777"} session_token=raw-session-tok',
      decision: 'allow',
      outcome: 'ok'
    })

    const entries = log.list()
    expect(entries.map((e) => e.tokenId)).toEqual(['tok_json', 'tok_5', 'tok_4'])
    expect(entries.every((e) => !e.summary?.includes('super-secret-raw-token-123456'))).toBe(true)

    const info = await stat(filePath)
    if (process.platform !== 'win32') expect(info.mode & 0o777).toBe(0o600)
    const raw = await readFile(filePath, 'utf8')
    expect(raw).not.toContain('super-secret-raw-token-123456')
    expect(raw).not.toContain('json-secret-pw')
    expect(raw).not.toContain('raw-sid-777')
    expect(raw).not.toContain('raw-session-tok')

    const reloaded = new DispatchAuditLog({ filePath, maxEntries: 3 })
    expect(reloaded.list().map((e) => e.tokenId)).toEqual(['tok_json', 'tok_5', 'tok_4'])

    expect(log.list(2).map((e) => e.tokenId)).toEqual(['tok_json', 'tok_5'])
  })

  it('clears entries and recovers safely from malformed files', async () => {
    const log = new DispatchAuditLog({ filePath, maxEntries: 5 })
    log.record({
      tokenId: 'default',
      tokenLabel: 'Default',
      clientAddress: '127.0.0.1',
      tool: 'list_agents',
      category: 'read',
      decision: 'allow',
      outcome: 'ok'
    })
    expect(log.list()).toHaveLength(1)
    log.clear()
    expect(log.list()).toEqual([])
    expect(new DispatchAuditLog({ filePath }).list()).toEqual([])

    await writeFile(filePath, '{not valid json', 'utf8')
    expect(new DispatchAuditLog({ filePath }).list()).toEqual([])
  })
})
