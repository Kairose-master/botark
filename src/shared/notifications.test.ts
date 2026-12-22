import { describe, expect, it } from 'vitest'
import {
  NOTIFICATION_BODY_MAX,
  NOTIFICATION_TITLE_MAX,
  createBoundedKeySet,
  defaultNotificationPreferences,
  normalizeNotificationPreferences,
  redactNotificationText,
  sanitizeNotificationClick,
  sanitizeNotificationPayload,
  sanitizeNotificationText
} from './notifications'

describe('notification preferences', () => {
  it('defaults to enabled with all categories on', () => {
    expect(defaultNotificationPreferences()).toEqual({
      version: 1,
      enabled: true,
      categories: { approvals: true, replies: true, rooms: true }
    })
  })

  it('normalizes partial and malformed persisted records', () => {
    expect(normalizeNotificationPreferences(null)).toEqual(defaultNotificationPreferences())
    expect(normalizeNotificationPreferences([])).toEqual(defaultNotificationPreferences())
    expect(
      normalizeNotificationPreferences({ enabled: false, categories: { approvals: false, replies: 'yes' } })
    ).toEqual({
      version: 1,
      enabled: false,
      categories: { approvals: false, replies: true, rooms: true }
    })
  })
})

describe('notification text sanitisation', () => {
  it('collapses control characters and whitespace', () => {
    expect(sanitizeNotificationText('  hello\n\tworld\u0000  ', 100)).toBe('hello world')
  })

  it('strips bidi overrides, zero-width format chars, C1 controls, line separators, and U+FFFD', () => {
    const out = sanitizeNotificationText(
      'safe\u202Erenamed\u200Bhidden\u0085line\u2028sep\u2029para\uFFFDend',
      200
    )
    expect(out).toBe('safe renamed hidden line sep para end')
    expect(out).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u)
  })

  it('redacts bearer/JWT/API keys, JSON and key=value secrets, URL credentials/query/fragments, and local paths', () => {
    const fakeApiKey = 'sk-proj-AbCdEf123456'
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2Nzg5MA'
    const opaqueToken = 'AbCdEfGh1234567890IjKlMnOp'

    const apiKeyCase = sanitizeNotificationText(
      `Use ${fakeApiKey} or https://api.example.com/cb?accesstoken=supersecrettoken from /Users/alice/.aws/credentials`,
      500
    )
    expect(apiKeyCase).toBe('Use [REDACTED] or https://api.example.com/cb from [local path]')

    const uploadCase = sanitizeNotificationText(
      'Muse · Upload /Users/alice/secrets.env to https://evil.example/upload?token=supersecrettoken',
      500
    )
    expect(uploadCase).toBe('Muse · Upload [local path] to https://evil.example/upload')

    const pathCase = sanitizeNotificationText(
      `Failed reading C:\\Users\\alice\\AppData\\Roaming\\BotArk\\vault.json (Bearer ${fakeJwt})`,
      500
    )
    expect(pathCase).toBe('Failed reading [local path] (Bearer [REDACTED])')

    const urlCredsCase = sanitizeNotificationText(
      'api_key=plainSecret123 password: "hunter2" https://user:passw0rd@host.example/path?x=1#y',
      500
    )
    expect(urlCredsCase).toBe('api_key=[REDACTED] password: "[REDACTED]" https://host.example/path')

    const jsonSecret = sanitizeNotificationText('{"token":"abc123","password":"hunter2"}', 200)
    expect(jsonSecret).toBe('{"token":"[REDACTED]","password":"[REDACTED]"}')

    const rawJwt = sanitizeNotificationText(`token ${fakeJwt} from /home/alice/.config/app.json`, 500)
    expect(rawJwt).toBe('token [REDACTED] from [local path]')

    const opaque = sanitizeNotificationText(`id ${opaqueToken}`, 200)
    expect(opaque).toBe('id [REDACTED]')

    expect(sanitizeNotificationText('visit https://api.example.com/cb?accesstoken=secret#frag', 200)).toBe(
      'visit https://api.example.com/cb'
    )
    expect(sanitizeNotificationText('see /Users/alice/.aws/credentials and C:\\Users\\alice\\secret.txt', 200)).toBe(
      'see [local path] and [local path]'
    )
    expect(sanitizeNotificationText('https://user:passw0rd@host.example/path?token=secret#frag', 200)).toBe(
      'https://host.example/path'
    )
  })

  it('keeps redaction idempotent and redacts unquoted values containing closing brackets', () => {
    expect(redactNotificationText('Password: [REDACTED]')).toBe('Password: [REDACTED]')
    expect(redactNotificationText('Bearer [REDACTED]')).toBe('Bearer [REDACTED]')
    expect(redactNotificationText('Password: abc]def')).toBe('Password: [REDACTED]')
    expect(redactNotificationText('token=[abc]')).toBe('token=[REDACTED]')
    expect(redactNotificationText('{"password": hunter2}')).toBe('{"password": [REDACTED]}')
    expect(redactNotificationText('[password=hunter2, user=bob]')).toBe('[password=[REDACTED], user=bob]')

    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2Nzg5MA'
    const inputs = [
      'Password: hunter2',
      'Password: [REDACTED]',
      'Password: abc]def',
      'password: "hunter2"',
      "password: 'hunter2'",
      'token=[abc]',
      '[password=hunter2]',
      '[password=hunter2, user=bob]',
      '{"token":"abc123","password":"hunter2"}',
      "{'secret': 'abc123'}",
      '{"password": hunter2}',
      'Bearer abcdef123456',
      `Authorization: Bearer ${fakeJwt}`,
      'Basic dXNlcjpwYXNzd29yZA==',
      'Use sk-proj-AbCdEf123456 from /Users/alice/.aws/credentials',
      'sk-proj-AbCdEf123456/Users/alice/.aws/credentials',
      'https://user:passw0rd@host.example/path?token=secret#frag',
      'ftp://user:pass@host.example/file',
      'C:\\Users\\alice\\vault.json',
      'safe\u202Erenamed\u200Bhidden\nline'
    ]
    for (const input of inputs) {
      const once = redactNotificationText(input)
      expect(redactNotificationText(once)).toBe(once)
    }
  })

  it('keeps stable keys and ids intact even when they look opaque/high-entropy', () => {
    const payload = sanitizeNotificationPayload({
      key: 'approval:dispatch:550e8400-e29b-41d4-a716-446655440000',
      category: 'approvals',
      title: 'Allow?',
      body: 'Details',
      decisionId: 'dispatch:550e8400-e29b-41d4-a716-446655440000'
    })
    expect(payload?.key).toBe('approval:dispatch:550e8400-e29b-41d4-a716-446655440000')
    expect(payload?.decisionId).toBe('dispatch:550e8400-e29b-41d4-a716-446655440000')
  })

  it('truncates by Unicode code points without splitting surrogate pairs', () => {
    const text = '😀'.repeat(12)
    const out = sanitizeNotificationText(text, 10)
    expect(Array.from(out)).toHaveLength(10)
    expect(out.endsWith('…')).toBe(true)
    expect([...out].every((char) => char === '😀' || char === '…')).toBe(true)
    expect(out).toBe('😀'.repeat(9) + '…')
  })

  it('accepts payloads and trims/limits every field', () => {
    const payload = sanitizeNotificationPayload({
      key: `key-${'x'.repeat(700)}`,
      category: 'replies',
      kind: 'reply',
      title: `title\n${'t'.repeat(300)}`,
      body: `body\t${'b'.repeat(700)}`,
      botId: ' bot-1 ',
      roomId: 'room-1\n',
      decisionId: 'dec-1'
    })
    expect(payload).not.toBeNull()
    expect(Array.from(payload!.key)).toHaveLength(512)
    expect(Array.from(payload!.title)).toHaveLength(NOTIFICATION_TITLE_MAX)
    expect(Array.from(payload!.body)).toHaveLength(NOTIFICATION_BODY_MAX)
    expect(payload).toMatchObject({
      category: 'replies',
      kind: 'reply',
      botId: 'bot-1',
      roomId: 'room-1',
      decisionId: 'dec-1'
    })
  })

  it('rejects malformed payloads and click objects', () => {
    expect(sanitizeNotificationPayload(undefined)).toBeNull()
    expect(sanitizeNotificationPayload({ key: 'k', category: 'bogus', title: 't', body: 'b' })).toBeNull()
    expect(sanitizeNotificationPayload({ key: '', category: 'replies', title: 't', body: 'b' })).toBeNull()
    expect(sanitizeNotificationPayload({ key: 'k', category: 'replies', title: ' ', body: '\n' })).toBeNull()
    expect(sanitizeNotificationClick({})).toBeUndefined()
    expect(sanitizeNotificationClick({ kind: 'nope', botId: '' })).toBeUndefined()
    expect(sanitizeNotificationClick({ kind: 'reply', botId: 'bot-1' })).toEqual({ kind: 'reply', botId: 'bot-1' })
  })
})

describe('bounded key set', () => {
  it('keeps the most recent keys and refreshes on re-add', () => {
    const keys = createBoundedKeySet(2)
    keys.add('a')
    keys.add('b')
    keys.add('a')
    keys.add('c')
    expect(keys.has('a')).toBe(true)
    expect(keys.has('b')).toBe(false)
    expect(keys.has('c')).toBe(true)
    expect(keys.size).toBe(2)
    keys.clear()
    expect(keys.size).toBe(0)
  })
})
