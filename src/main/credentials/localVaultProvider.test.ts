import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalVaultProvider, zeroizeEntry, type KeychainSecretAdapter } from './localVaultProvider'

function createMemoryKeychain() {
  const store = new Map<string, string>()
  let available = true
  const adapter: KeychainSecretAdapter = {
    isAvailable: async () => available,
    get: async (key) => (available ? (store.get(key) ?? null) : null),
    set: async (key, value) => {
      if (!available) throw new Error('safeStorage unavailable')
      store.set(key, value)
    },
    delete: async (key) => {
      store.delete(key)
    }
  }
  return {
    adapter,
    store,
    setAvailable(next: boolean) {
      available = next
    }
  }
}

describe('LocalVaultProvider', () => {
  let dir: string
  let filePath: string
  let keychain: ReturnType<typeof createMemoryKeychain>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-local-vault-'))
    filePath = join(dir, 'botark-credential-vault.json')
    keychain = createMemoryKeychain()
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function makeProvider(): LocalVaultProvider {
    return new LocalVaultProvider({
      filePath,
      keychain: keychain.adapter,
      pbkdf2Iterations: 2_000
    })
  }

  it('creates an encrypted vault with 0600 permissions and never writes plaintext secrets or metadata', async () => {
    const provider = makeProvider()
    expect(provider.isConfigured()).toBe(false)
    const { entries, dek } = await provider.setup('correct-horse-battery', { enableKeychainUnlock: false })
    expect(entries).toEqual([])
    expect(provider.isConfigured()).toBe(true)

    await provider.saveEntries(dek, [
      {
        id: 'entry-1',
        provider: 'local',
        name: 'Acme Portal',
        username: 'alice@example.com',
        domains: ['login.example.com'],
        matchMode: 'exact',
        loginUrl: 'https://login.example.com/signin',
        hasTotp: false,
        scope: { botIds: ['bot-1'], accountIds: [], roomIds: [] },
        password: Buffer.from('Sup3rS3cret!Value', 'utf8'),
        readOnly: false,
        updatedAtMs: 1_700_000_000_000
      }
    ])

    const rawDisk = readFileSync(filePath, 'utf8')
    expect(rawDisk).not.toContain('Sup3rS3cret!Value')
    expect(rawDisk).not.toContain('alice@example.com')
    expect(rawDisk).not.toContain('Acme Portal')
    expect(rawDisk).not.toContain('correct-horse-battery')
    expect(dek.toString('base64')).not.toBe('')
    expect(rawDisk).not.toContain(dek.toString('base64'))
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }

    const reloaded = makeProvider()
    const { entries: unlocked } = await reloaded.unlockWithPassword('correct-horse-battery')
    expect(unlocked).toHaveLength(1)
    expect(unlocked[0]).toMatchObject({
      id: 'entry-1',
      name: 'Acme Portal',
      username: 'alice@example.com',
      domains: ['login.example.com'],
      scope: { botIds: ['bot-1'], accountIds: [], roomIds: [] }
    })
    expect(unlocked[0]!.password.toString('utf8')).toBe('Sup3rS3cret!Value')
  })

  it('rejects a wrong master password and refuses weak master passwords', async () => {
    const provider = makeProvider()
    await expect(provider.setup('short')).rejects.toMatchObject({ code: 'weak_master_password' })
    await provider.setup('correct-horse-battery')
    await expect(provider.unlockWithPassword('wrong-password')).rejects.toMatchObject({
      code: 'invalid_master_password'
    })
  })

  it('supports opt-in OS keychain unlock and fails closed when keychain is unavailable', async () => {
    const provider = makeProvider()
    await provider.setup('correct-horse-battery', { enableKeychainUnlock: true })
    await expect(provider.unlockWithKeychain()).resolves.toMatchObject({ entries: [] })
    expect([...keychain.store.keys()].every((k) => k.startsWith('internal.'))).toBe(true)

    keychain.setAvailable(false)
    await expect(provider.unlockWithKeychain()).rejects.toMatchObject({ code: 'keychain_unavailable' })
    const freshDir = mkdtempSync(join(tmpdir(), 'botark-local-vault-fresh-'))
    try {
      const fresh = new LocalVaultProvider({
        filePath: join(freshDir, 'vault.json'),
        keychain: keychain.adapter,
        pbkdf2Iterations: 2_000
      })
      await expect(fresh.setup('another-master-password', { enableKeychainUnlock: true })).rejects.toMatchObject({
        code: 'keychain_unavailable'
      })
    } finally {
      rmSync(freshDir, { recursive: true, force: true })
    }
  })

  it('detects ciphertext tampering instead of returning corrupted secrets', async () => {
    const provider = makeProvider()
    const { dek } = await provider.setup('correct-horse-battery')
    await provider.saveEntries(dek, [
      {
        id: 'entry-1',
        provider: 'local',
        name: 'Portal',
        username: 'alice',
        domains: ['example.com'],
        matchMode: 'etld1',
        hasTotp: false,
        scope: { botIds: ['bot-1'], accountIds: [], roomIds: [] },
        password: Buffer.from('secret-pw'),
        readOnly: false,
        updatedAtMs: 1
      }
    ])
    const disk = JSON.parse(readFileSync(filePath, 'utf8'))
    const buf = Buffer.from(disk.entries[0].box.ciphertext, 'base64')
    buf[0] = (buf[0] ?? 0) ^ 0xff
    disk.entries[0].box.ciphertext = buf.toString('base64')
    const fs = await import('node:fs')
    fs.writeFileSync(filePath, JSON.stringify(disk))

    await expect(makeProvider().unlockWithPassword('correct-horse-battery')).rejects.toThrow()
  })

  it('zeroizes plaintext buffers on lock', () => {
    const password = Buffer.from('sensitive-password', 'utf8')
    const totp = Buffer.from('JBSWY3DPEHPK3PXP', 'utf8')
    const entry = {
      id: 'e1',
      provider: 'local' as const,
      name: 'Site',
      username: 'u',
      domains: ['example.com'],
      matchMode: 'exact' as const,
      hasTotp: true,
      scope: { botIds: [], accountIds: [], roomIds: [] },
      password,
      totp,
      readOnly: false,
      updatedAtMs: 1
    }
    const spy = vi.spyOn(password, 'fill')
    zeroizeEntry(entry)
    expect(spy).toHaveBeenCalledWith(0)
    expect(password.every((b) => b === 0)).toBe(true)
    expect(totp.every((b) => b === 0)).toBe(true)
  })
})
