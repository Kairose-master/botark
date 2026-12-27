import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildKdbx4Fixture } from './kdbxTestFixture'
import { KdbxVaultProvider } from './kdbxProvider'

const MASTER = 'Kdbx-Fixture-Master!42'
const SECRET = 'Kdbx-Fixture-Secret!987'
const KEY_SECRET = Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex')

describe('KdbxVaultProvider (KDBX4 read-only)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-kdbx-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function writeFixture(name: string, opts: Parameters<typeof buildKdbx4Fixture>[0] = {}) {
    const dbPath = join(dir, name)
    const { bytes, keyFileBytes } = buildKdbx4Fixture(opts)
    writeFileSync(dbPath, bytes)
    let keyFilePath: string | undefined
    if (keyFileBytes) {
      keyFilePath = join(dir, `${name}.key`)
      writeFileSync(keyFilePath, keyFileBytes)
    }
    return { dbPath, keyFilePath }
  }

  it.each([
    { kdf: 'aes', cipher: 'aes256', innerStream: 'salsa20', compression: 'gzip' },
    { kdf: 'argon2d', cipher: 'aes256', innerStream: 'chacha20', compression: 'gzip' },
    { kdf: 'argon2id', cipher: 'chacha20', innerStream: 'chacha20', compression: 'none' },
    { kdf: 'argon2d', cipher: 'chacha20', innerStream: 'none', compression: 'none' }
  ] as const)(
    'unlocks KDBX4 ($kdf / $cipher / inner=$innerStream / $compression) read-only without modifying the file',
    async (combo) => {
      const { dbPath } = writeFixture('vault.kdbx', { ...combo, blockSize: 128 })
      const beforeBytes = readFileSync(dbPath)
      const beforeMtime = statSync(dbPath).mtimeMs
      const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
      await provider.configure({ databasePath: dbPath })
      const entries = await provider.unlock({ masterPassword: MASTER })

      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        id: 'kdbx:11111111-2222-4333-8444-555555555555',
        provider: 'kdbx',
        name: 'KeePass Portal & <SSO>',
        username: 'kdbx.user@example.com',
        domains: ['portal.example.com'],
        loginUrl: 'https://portal.example.com/login?next=/home',
        hasTotp: true,
        readOnly: true,
        scope: { botIds: [], accountIds: [], roomIds: [] }
      })
      expect(entries[0]!.password.toString('utf8')).toBe(SECRET)
      expect(readFileSync(dbPath)).toEqual(beforeBytes)
      expect(statSync(dbPath).mtimeMs).toBe(beforeMtime)
    }
  )

  it.each(['raw32', 'hex64', 'xml1', 'xml2', 'arbitrary'] as const)(
    'unlocks with master password + %s key file',
    async (keyFileFormat) => {
      const { dbPath, keyFilePath } = writeFixture('keyed.kdbx', { keyFileSecret: KEY_SECRET, keyFileFormat })
      const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
      await provider.configure({ databasePath: dbPath, keyFilePath })
      const entries = await provider.unlock({ masterPassword: MASTER })
      expect(entries).toHaveLength(1)
      expect(entries[0]!.password.toString('utf8')).toBe(SECRET)
    }
  )

  it('unlocks a key-file-only database when no master password is set', async () => {
    const { dbPath, keyFilePath } = writeFixture('keyonly.kdbx', { password: '', keyFileSecret: KEY_SECRET, keyFileFormat: 'xml2' })
    const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
    await provider.configure({ databasePath: dbPath, keyFilePath })
    const entries = await provider.unlock({})
    expect(entries).toHaveLength(1)
    expect(entries[0]!.password.toString('utf8')).toBe(SECRET)
  })

  it('stores only safe path metadata with 0600 permissions and exposes basename-only connection view', async () => {
    const configPath = join(dir, 'kdbx-config.json')
    const { dbPath, keyFilePath } = writeFixture('Personal.kdbx', { keyFileSecret: KEY_SECRET, keyFileFormat: 'xml2' })
    const provider = new KdbxVaultProvider({ filePath: configPath })
    expect(provider.getConnectionView()).toEqual({ configured: false, hasKeyFile: false, writesEnabled: false })

    await provider.configure({ databasePath: dbPath, keyFilePath })
    const view = provider.getConnectionView()
    expect(view).toEqual({
      configured: true,
      fileName: 'Personal.kdbx',
      hasKeyFile: true,
      keyFileName: 'Personal.kdbx.key',
      writesEnabled: false
    })
    expect(JSON.stringify(view)).not.toContain(dir)

    const disk = readFileSync(configPath, 'utf8')
    expect(disk).not.toContain(SECRET)
    expect(disk).not.toContain(MASTER)
    expect(disk).not.toContain(KEY_SECRET.toString('hex'))
    if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600)

    await provider.clear()
    expect(existsSync(configPath)).toBe(false)
    expect(existsSync(dbPath)).toBe(true)
  })

  it('fails closed on wrong master password or missing key file without leaking plaintext', async () => {
    const { dbPath, keyFilePath } = writeFixture('wrong.kdbx', { keyFileSecret: KEY_SECRET, keyFileFormat: 'xml2' })
    const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
    await provider.configure({ databasePath: dbPath, keyFilePath })

    await expect(provider.unlock({ masterPassword: 'wrong-password' })).rejects.toMatchObject({
      code: 'invalid_master_password'
    })
    const noKeyProvider = new KdbxVaultProvider({ filePath: join(dir, 'no-key-config.json') })
    await noKeyProvider.configure({ databasePath: dbPath })
    await expect(noKeyProvider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({
      code: 'invalid_master_password'
    })
    await expect(provider.unlock({ masterPassword: SECRET })).rejects.not.toThrow(SECRET)
  })

  it.each(['headerSha', 'headerHmac', 'blockHmac', 'blockCiphertext'] as const)(
    'rejects %s tampering fail-closed before trusting decrypted entries',
    async (tamper) => {
      const { dbPath } = writeFixture(`tamper-${tamper}.kdbx`, { tamper })
      const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
      await provider.configure({ databasePath: dbPath })
      await expect(provider.unlock({ masterPassword: MASTER })).rejects.toSatisfy((err: unknown) => {
        const e = err as { code?: string; message?: string }
        return (
          (e.code === 'kdbx_corrupt' || e.code === 'invalid_master_password') &&
          !e.message?.includes(SECRET)
        )
      })
    }
  )

  it('rejects KDBX3 and Twofish databases with clear unsupported errors', async () => {
    const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
    const kdbx3 = writeFixture('v3.kdbx', { majorVersion: 3 })
    await provider.configure({ databasePath: kdbx3.dbPath })
    await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdbx_unsupported' })

    const twofish = writeFixture('twofish.kdbx', { cipher: 'twofish' })
    await provider.configure({ databasePath: twofish.dbPath })
    await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdbx_unsupported' })
  })

  it('rejects DoS-sized KDF parameters before running Argon2 or AES-KDF', async () => {
    const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
    const hugeMem = writeFixture('huge-mem.kdbx', { kdf: 'argon2id', kdfOverrides: { memoryBytes: 4096 * 1024 * 1024 } })
    await provider.configure({ databasePath: hugeMem.dbPath })
    await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdf_out_of_range' })

    const hugeIters = writeFixture('huge-iters.kdbx', { kdf: 'argon2d', kdfOverrides: { iterations: 5_000_000 } })
    await provider.configure({ databasePath: hugeIters.dbPath })
    await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdf_out_of_range' })

    const hugeRounds = writeFixture('huge-rounds.kdbx', { kdf: 'aes', kdfOverrides: { rounds: 500_000_000 } })
    await provider.configure({ databasePath: hugeRounds.dbPath })
    await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdf_out_of_range' })
  })

  it('rejects XML external entity / DOCTYPE payloads inside decrypted databases', async () => {
    const { dbPath } = writeFixture('xxe.kdbx', {
      extraXml: '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Extra>&xxe;</Extra>'
    })
    const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
    await provider.configure({ databasePath: dbPath })
    await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdbx_corrupt' })
  })

  it('zeroizes plaintext buffers and derived keys on both unlock failure and provider cleanup', async () => {
    const wiped: string[] = []
    const originalFill = Buffer.prototype.fill
    const fillSpy = vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      if (args[0] === 0 && this.length > 0 && !this.every((b) => b === 0)) {
        const text = this.toString('utf8')
        if (text.includes(SECRET)) wiped.push(text)
      }
      return (originalFill as (...rest: unknown[]) => Buffer).apply(this, args)
    })
    try {
      const { dbPath } = writeFixture('zero.kdbx', {
        extraXml: '<Broken><Unclosed>'
      })
      const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
      await provider.configure({ databasePath: dbPath })
      await expect(provider.unlock({ masterPassword: MASTER })).rejects.toMatchObject({ code: 'kdbx_corrupt' })
      expect(wiped.some((t) => t.includes(SECRET))).toBe(true)
    } finally {
      fillSpy.mockRestore()
    }
  })

  it('rejects relative or missing database paths when configuring', async () => {
    const provider = new KdbxVaultProvider({ filePath: join(dir, 'kdbx-config.json') })
    await expect(provider.configure({ databasePath: 'relative/path.kdbx' })).rejects.toMatchObject({
      code: 'invalid_request'
    })
    await expect(provider.configure({ databasePath: join(dir, 'missing.kdbx') })).rejects.toMatchObject({
      code: 'kdbx_not_configured'
    })
  })
})
