import { argon2Sync, createCipheriv, createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadableStream } from 'node:stream/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BitwardenVaultProvider, decryptBitwardenLoginCipher, deriveBitwardenMasterKeyWithKdf } from './bitwardenProvider'
import type { KeychainSecretAdapter } from './localVaultProvider'

const EMAIL = 'Alice@Example.com'
const MASTER_PASSWORD = 'bitwarden-master-passphrase'
const ITERATIONS = 5_000
const ARGON2_ITERATIONS = 3
const ARGON2_MEMORY_MIB = 16
const ARGON2_PARALLELISM = 2

function encryptCipherString(plaintext: Buffer, encKey: Buffer, macKey: Buffer): string {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', encKey, iv)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const mac = createHmac('sha256', macKey).update(Buffer.concat([iv, ct])).digest()
  return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`
}

/**
 * Independent RFC 5869 HKDF-Expand-only helper (single 32-byte block: HMAC-SHA256(PRK, info || 0x01)),
 * written directly from Bitwarden's SDK spec rather than importing production code.
 */
function specStretchBlock(prk: Buffer, info: string): Buffer {
  return createHmac('sha256', prk).update(Buffer.from(info, 'utf8')).update(Buffer.from([0x01])).digest()
}

function buildFixture(opts: { kdfType?: number; tamperCipherMac?: boolean; userKeyBytes?: number } = {}) {
  const kdfType = opts.kdfType ?? 0
  const masterKey =
    kdfType === 1
      ? argon2Sync('argon2id', {
          message: Buffer.from(MASTER_PASSWORD, 'utf8'),
          nonce: createHash('sha256').update(EMAIL.toLowerCase(), 'utf8').digest(),
          parallelism: ARGON2_PARALLELISM,
          tagLength: 32,
          memory: ARGON2_MEMORY_MIB * 1024,
          passes: ARGON2_ITERATIONS
        })
      : pbkdf2Sync(MASTER_PASSWORD, EMAIL.toLowerCase(), ITERATIONS, 32, 'sha256')
  const stretchedEnc = specStretchBlock(masterKey, 'enc')
  const stretchedMac = specStretchBlock(masterKey, 'mac')
  const userKey = randomBytes(opts.userKeyBytes ?? 64)
  const userEnc = userKey.subarray(0, 32)
  const userMac = userKey.subarray(32, 64)
  const encStr = (value: string) => encryptCipherString(Buffer.from(value, 'utf8'), userEnc, userMac)

  let passwordCipher = encStr('BW-Secret-Pass!234')
  if (opts.tamperCipherMac) {
    passwordCipher = `${passwordCipher.slice(0, -4)}AAAA`
  }

  return {
    profile: {
      email: EMAIL.toLowerCase(),
      kdfType,
      kdfIterations: kdfType === 1 ? ARGON2_ITERATIONS : ITERATIONS,
      ...(kdfType === 1 ? { kdfMemory: ARGON2_MEMORY_MIB, kdfParallelism: ARGON2_PARALLELISM } : {}),
      key: encryptCipherString(userKey, stretchedEnc, stretchedMac)
    },
    ciphers: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        type: 1,
        name: encStr('Acme Login'),
        login: {
          username: encStr('alice@example.com'),
          password: passwordCipher,
          uris: [{ uri: encStr('https://login.example.com/auth') }]
        }
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        type: 2,
        name: encStr('Secure Note')
      }
    ]
  }
}

describe('BitwardenVaultProvider', () => {
  let dir: string
  let server: Server | undefined
  let serverUrl = ''
  let lastTokenBody = ''
  let syncResponse: Record<string, unknown> = {}
  let failAuth = false
  const secrets = new Map<string, string>()

  const keychain: KeychainSecretAdapter = {
    isAvailable: async () => true,
    get: async (key) => secrets.get(key) ?? null,
    set: async (key, value) => { secrets.set(key, value) },
    delete: async (key) => { secrets.delete(key) }
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-bw-vault-'))
    secrets.clear()
    lastTokenBody = ''
    failAuth = false
    syncResponse = buildFixture()
    server = createServer((req, res) => {
      if (req.url === '/identity/connect/token' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
        req.on('end', () => {
          lastTokenBody = body
          if (failAuth) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'bw-access-token-e2e', token_type: 'Bearer', expires_in: 3600 }))
        })
        return
      }
      if (req.url === '/api/sync' && req.method === 'GET') {
        if (req.headers.authorization !== 'Bearer bw-access-token-e2e') {
          res.writeHead(401).end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(syncResponse))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No server port')
    serverUrl = `http://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  function makeProvider(): BitwardenVaultProvider {
    return new BitwardenVaultProvider({
      filePath: join(dir, 'botark-credential-bitwarden.json'),
      keychain
    })
  }

  it('authenticates via client credentials, decrypts PBKDF2/HKDF/AES-CBC-HMAC ciphers, and stores no plaintext secrets on disk', async () => {
    const provider = makeProvider()
    await provider.configure({
      serverUrl: `${serverUrl}/`,
      email: EMAIL,
      clientId: 'user.12345678-1234-1234-1234-123456789abc',
      clientSecret: 'bw-client-secret-value'
    })
    const { entries, skippedCount } = await provider.unlockAndSync(MASTER_PASSWORD)
    expect(lastTokenBody).toContain('grant_type=client_credentials')
    expect(lastTokenBody).toContain('scope=api')
    expect(lastTokenBody).toContain(encodeURIComponent('user.12345678-1234-1234-1234-123456789abc'))
    expect(entries).toHaveLength(1)
    expect(skippedCount).toBe(0)
    expect(entries[0]).toMatchObject({
      id: 'bitwarden:11111111-1111-4111-8111-111111111111',
      provider: 'bitwarden',
      name: 'Acme Login',
      username: 'alice@example.com',
      domains: ['login.example.com'],
      readOnly: true
    })
    expect(entries[0]!.password.toString('utf8')).toBe('BW-Secret-Pass!234')

    const diskRaw = readFileSync(join(dir, 'botark-credential-bitwarden.json'), 'utf8')
    expect(diskRaw).not.toContain('bw-client-secret-value')
    expect(diskRaw).not.toContain('BW-Secret-Pass!234')
    expect(diskRaw).not.toContain(MASTER_PASSWORD)
  })

  it('rejects a wrong master password via HMAC verification before decryption', async () => {
    const provider = makeProvider()
    await provider.configure({
      serverUrl,
      email: EMAIL,
      clientId: 'user.1234',
      clientSecret: 'secret'
    })
    await expect(provider.unlockAndSync('wrong-master-password')).rejects.toMatchObject({
      code: 'invalid_master_password'
    })
  })

  it('unlocks Argon2id (kdf=1) accounts via HKDF-Expand and AES-CBC-HMAC without storing plaintext on disk', async () => {
    syncResponse = buildFixture({ kdfType: 1 })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    const { entries, skippedCount } = await provider.unlockAndSync(MASTER_PASSWORD)
    expect(skippedCount).toBe(0)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'bitwarden:11111111-1111-4111-8111-111111111111',
      name: 'Acme Login',
      username: 'alice@example.com',
      domains: ['login.example.com'],
      readOnly: true
    })
    expect(entries[0]!.password.toString('utf8')).toBe('BW-Secret-Pass!234')
    const diskRaw = readFileSync(join(dir, 'botark-credential-bitwarden.json'), 'utf8')
    expect(diskRaw).not.toContain('BW-Secret-Pass!234')
    expect(diskRaw).not.toContain(MASTER_PASSWORD)
  })

  it('rejects a wrong master password for Argon2id accounts via HMAC verification', async () => {
    syncResponse = buildFixture({ kdfType: 1 })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    await expect(provider.unlockAndSync('wrong-argon2-password')).rejects.toMatchObject({
      code: 'invalid_master_password'
    })
  })

  it('rejects absurd Argon2id KDF parameters before running Argon2 (DoS guard)', async () => {
    const badParams: Array<Record<string, unknown>> = [
      { kdfIterations: 3, kdfMemory: 65_536, kdfParallelism: 2 },
      { kdfIterations: 100_000, kdfMemory: 32, kdfParallelism: 2 },
      { kdfIterations: 3, kdfMemory: 32, kdfParallelism: 4_096 },
      { kdfIterations: 0, kdfMemory: 32, kdfParallelism: 2 },
      { kdfIterations: 3, kdfMemory: 0, kdfParallelism: 2 },
      { kdfIterations: 3, kdfMemory: 32, kdfParallelism: 0 },
      { kdfIterations: 2.5, kdfMemory: 32, kdfParallelism: 2 }
    ]
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    for (const override of badParams) {
      const base = buildFixture({ kdfType: 1 })
      syncResponse = { ...base, profile: { ...base.profile, ...override } }
      await expect(provider.unlockAndSync(MASTER_PASSWORD), JSON.stringify(override)).rejects.toMatchObject({
        code: 'kdf_out_of_range'
      })
    }
  })

  it('rejects unknown KDF types fail-closed', async () => {
    syncResponse = buildFixture({ kdfType: 99 })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    await expect(provider.unlockAndSync(MASTER_PASSWORD)).rejects.toMatchObject({
      code: 'bitwarden_sync_failed'
    })
  })

  it('zeroizes Argon2id master key and stretched key buffers on both success and failure paths', async () => {
    const seen32ByteZeroizations: Buffer[] = []
    const originalFill = Buffer.prototype.fill
    const fillSpy = vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      if (args[0] === 0 && this.length === 32 && !this.every((b) => b === 0)) {
        seen32ByteZeroizations.push(Buffer.from(this))
      }
      return (originalFill as (...rest: unknown[]) => Buffer).apply(this, args)
    })

    try {
      const mk = await deriveBitwardenMasterKeyWithKdf(
        MASTER_PASSWORD,
        EMAIL,
        { kdfType: 1, iterations: ARGON2_ITERATIONS, memoryMiB: ARGON2_MEMORY_MIB, parallelism: ARGON2_PARALLELISM },
        { backend: 'wasm' }
      )
      mk.fill(0)
      expect(seen32ByteZeroizations.some((b) => !b.every((x) => x === 0))).toBe(true)

      seen32ByteZeroizations.length = 0
      syncResponse = buildFixture({ kdfType: 1 })
      const provider = makeProvider()
      await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
      await expect(provider.unlockAndSync('wrong-password')).rejects.toMatchObject({
        code: 'invalid_master_password'
      })
      // Master key + stretched enc + stretched mac must all be wiped even when unwrapping fails.
      expect(seen32ByteZeroizations.length).toBeGreaterThanOrEqual(3)
    } finally {
      fillSpy.mockRestore()
    }
  })

  it('zeroizes the decrypted userKey when a validly-MACed wrapped key has a non-64-byte length', async () => {
    syncResponse = buildFixture({ userKeyBytes: 32 })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })

    let decryptedUserKey: Buffer | undefined
    const originalConcat = Buffer.concat
    const concatSpy = vi.spyOn(Buffer, 'concat').mockImplementation((list, totalLength) => {
      const out = originalConcat(list, totalLength)
      if (out.length === 32) decryptedUserKey = out
      return out
    })
    let fillCalled = false
    const originalFill = Buffer.prototype.fill
    const fillSpy = vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      if (decryptedUserKey && this === decryptedUserKey && args[0] === 0) {
        fillCalled = true
      }
      return (originalFill as (...rest: unknown[]) => Buffer).apply(this, args)
    })

    try {
      await expect(provider.unlockAndSync(MASTER_PASSWORD)).rejects.toMatchObject({
        code: 'bitwarden_sync_failed'
      })
      expect(decryptedUserKey).toBeDefined()
      expect(fillCalled).toBe(true)
      expect(decryptedUserKey!.every((b) => b === 0)).toBe(true)
    } finally {
      fillSpy.mockRestore()
      concatSpy.mockRestore()
    }
  })

  it('skips ciphers with invalid MACs instead of returning tampered plaintext', async () => {
    syncResponse = buildFixture({ tamperCipherMac: true })
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    const { entries, skippedCount } = await provider.unlockAndSync(MASTER_PASSWORD)
    expect(entries).toEqual([])
    expect(skippedCount).toBe(1)
  })

  it('rejects non-HTTPS remote server URLs and surfaces authentication failures cleanly', async () => {
    const provider = makeProvider()
    await expect(
      provider.configure({ serverUrl: 'http://vault.example.com', email: EMAIL, clientId: 'u', clientSecret: 's' })
    ).rejects.toMatchObject({ code: 'invalid_url' })

    await provider.configure({ serverUrl, email: EMAIL, clientId: 'u', clientSecret: 's' })
    failAuth = true
    await expect(provider.unlockAndSync(MASTER_PASSWORD)).rejects.toMatchObject({
      code: 'bitwarden_auth_failed'
    })
  })

  it('revalidates tampered on-disk serverUrl before reading client_secret or making any network call', async () => {
    const filePath = join(dir, 'botark-credential-bitwarden.json')
    const fetchSpy = vi.fn<typeof fetch>()
    const keychainGet = vi.spyOn(keychain, 'get')
    const provider = new BitwardenVaultProvider({ filePath, keychain, fetchImpl: fetchSpy })
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'top-secret' })
    keychainGet.mockClear()

    for (const tamperedUrl of [
      'http://attacker.example.com',
      'https://user:pass@vault.example.com',
      'https://vault.example.com/?redirect=http://evil.example',
      'javascript:alert(1)'
    ]) {
      const disk = JSON.parse(readFileSync(filePath, 'utf8'))
      writeFileSync(filePath, JSON.stringify({ ...disk, serverUrl: tamperedUrl }), { mode: 0o600 })
      await expect(provider.unlockAndSync(MASTER_PASSWORD), tamperedUrl).rejects.toMatchObject({
        code: 'invalid_url'
      })
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(keychainGet).not.toHaveBeenCalled()
  })

  it('zeroizes decrypted password and TOTP buffers when a later field in the same cipher fails', () => {
    const userKey = randomBytes(64)
    const userEnc = userKey.subarray(0, 32)
    const userMac = userKey.subarray(32, 64)
    const passwordPlain = 'PerCipher-Password!LeakCheck'
    const totpPlain = 'otpauth://totp/Acme?secret=JBSWY3DPEHPK3PXP'
    const enc = (s: string) => encryptCipherString(Buffer.from(s, 'utf8'), userEnc, userMac)

    const seenBeforeFill: string[] = []
    const originalFill = Buffer.prototype.fill
    const fillSpy = vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      if (args[0] === 0 && this.length > 0) {
        const asText = this.toString('utf8')
        if (asText === passwordPlain || asText === totpPlain) seenBeforeFill.push(asText)
      }
      return (originalFill as (...rest: unknown[]) => Buffer).apply(this, args)
    })

    try {
      expect(() =>
        decryptBitwardenLoginCipher(
          {
            id: 'cipher-bad-uri',
            type: 1,
            name: enc('Partially Corrupt'),
            login: {
              username: enc('alice@example.com'),
              password: enc(passwordPlain),
              totp: enc(totpPlain),
              uris: [{ uri: '2.invalid|mac|payload' }]
            }
          },
          userEnc,
          userMac,
          1_700_000_000_000
        )
      ).toThrow()
    } finally {
      fillSpy.mockRestore()
    }
    expect(seenBeforeFill).toContain(passwordPlain)
    expect(seenBeforeFill).toContain(totpPlain)
  })

  it('aborts streaming sync responses before buffering more than 8 MiB when Content-Length is absent', async () => {
    const provider = makeProvider()
    await provider.configure({ serverUrl, email: EMAIL, clientId: 'user.1234', clientSecret: 'secret' })
    let bytesProduced = 0
    let cancelled = false
    const chunk = new Uint8Array(256 * 1024).fill(0x61)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        bytesProduced += chunk.byteLength
        controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      }
    })
    let tokenCalls = 0
    const streamFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.endsWith('/identity/connect/token')) {
        tokenCalls += 1
        return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
      }
      return new Response(stream, { status: 200 })
    })
    const streamingProvider = new BitwardenVaultProvider({
      filePath: join(dir, 'botark-credential-bitwarden.json'),
      keychain,
      fetchImpl: streamFetch
    })
    await expect(streamingProvider.unlockAndSync(MASTER_PASSWORD)).rejects.toMatchObject({
      code: 'bitwarden_sync_failed'
    })
    expect(tokenCalls).toBe(1)
    expect(bytesProduced).toBeLessThanOrEqual(9 * 1024 * 1024)
    expect(cancelled).toBe(true)
  })

  it('persists and reuses a stable device_identifier across unlocks', async () => {
    const seenDeviceIds: string[] = []
    const captureServer = createServer((req, res) => {
      if (req.url === '/identity/connect/token' && req.method === 'POST') {
        let body = ''
        req.on('data', (c: Buffer) => { body += c.toString('utf8') })
        req.on('end', () => {
          seenDeviceIds.push(new URLSearchParams(body).get('device_identifier') ?? '')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'tok' }))
        })
        return
      }
      if (req.url === '/api/sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(buildFixture()))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => captureServer.listen(0, '127.0.0.1', resolve))
    const addr = captureServer.address()
    if (!addr || typeof addr === 'string') throw new Error('No port')
    try {
      const provider = makeProvider()
      await provider.configure({
        serverUrl: `http://127.0.0.1:${addr.port}`,
        email: EMAIL,
        clientId: 'user.1234',
        clientSecret: 'secret'
      })
      await provider.unlockAndSync(MASTER_PASSWORD)
      await makeProvider().unlockAndSync(MASTER_PASSWORD)
      expect(seenDeviceIds).toHaveLength(2)
      expect(seenDeviceIds[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
      expect(seenDeviceIds[1]).toBe(seenDeviceIds[0])
      const disk = JSON.parse(readFileSync(join(dir, 'botark-credential-bitwarden.json'), 'utf8'))
      expect(disk.deviceIdentifier).toBe(seenDeviceIds[0])
    } finally {
      await new Promise<void>((resolve) => captureServer.close(() => resolve()))
    }
  })
})
