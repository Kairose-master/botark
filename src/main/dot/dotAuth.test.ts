import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { partitionForAccount } from '../webContentsViewManager'

const { state, electronMock } = vi.hoisted(() => {
  const state = {
    dir: '',
    backend: 'gnome_libsecret' as string,
    fromPartition: vi.fn(),
    encrypt: vi.fn((plain: string) => Buffer.from(`enc:${plain}`, 'utf8'))
  }
  const electronMock = {
    app: { getPath: () => state.dir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => state.backend,
      encryptString: state.encrypt,
      decryptString: (buf: Buffer) => {
        const raw = buf.toString('utf8')
        if (!raw.startsWith('enc:')) throw new Error('bad ciphertext')
        return raw.slice(4)
      }
    },
    session: {
      fromPartition: state.fromPartition
    }
  }
  return { state, electronMock }
})

vi.mock('electron', () => electronMock)

vi.mock('../muse/accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined,
  applyProxyToPartition: async () => undefined,
  ProxyConfigUnreadableError: class ProxyConfigUnreadableError extends Error {}
}))

vi.mock('../proxyTransport', () => ({
  proxyFetch: vi.fn(),
  proxyWsAgent: () => undefined
}))

const {
  clearAllStoredDotAccounts,
  importDotCredentialsFromRaw,
  listStoredDotAccounts,
  trySyncFromElectronPartition,
  upsertDotCredentials
} = await import('./dotAuth')

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'dot-auth-test-'))
  state.backend = 'gnome_libsecret'
  state.fromPartition.mockReset()
  state.encrypt.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  clearAllStoredDotAccounts()
  rmSync(state.dir, { recursive: true, force: true })
})

describe('dotAuth partition isolation', () => {
  it.each([
    ['alice@example.com', 'persist:bothub-account-v2.'],
    ['org:team.alice@example.com', 'persist:bothub-account-v2.'],
    ['用户@example.com', 'persist:bothub-account-v2.'],
    ['legacy_acc-1', 'persist:bothub-account-legacy_acc-1']
  ])('reads the web session from partitionForAccount(%s)', async (accountId, expectedPrefix) => {
    const sessionFetch = vi.fn(async () => Response.json({
      accessToken: 'session-access-token-fixture',
      user: { email: 'alice@example.com', name: 'Alice' },
      account: { id: 'acct_partition', planType: 'plus' }
    }))
    state.fromPartition.mockReturnValue({ fetch: sessionFetch })

    const synced = await trySyncFromElectronPartition(accountId, () => true)

    const expectedPartition = partitionForAccount(accountId)
    expect(expectedPartition.startsWith(expectedPrefix)).toBe(true)
    expect(state.fromPartition).toHaveBeenCalledWith(expectedPartition)
    expect(sessionFetch).toHaveBeenCalledWith(
      'https://chatgpt.com/api/auth/session',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(synced?.chatgptAccountId).toBe('acct_partition')
  })
})

describe('dotAuth safeStorage backend guard', () => {
  it('fails closed with Secret Service guidance and writes no weak ciphertext on Linux basic_text', async () => {
    state.backend = 'basic_text'
    await expect(importDotCredentialsFromRaw('dot-linux', JSON.stringify({
      access_token: 'DOT_BASIC_TEXT_PLAINTEXT_TOKEN',
      chatgpt_account_id: 'acct_linux'
    }))).rejects.toThrow(/Secret Service|gnome-keyring|KWallet/)

    expect(state.encrypt).not.toHaveBeenCalled()
    const file = join(state.dir, 'dot-accounts.json')
    const raw = existsSync(file) ? readFileSync(file, 'utf8') : '{}'
    expect(raw).not.toContain('DOT_BASIC_TEXT_PLAINTEXT_TOKEN')
    expect(JSON.parse(raw)).not.toHaveProperty('dot-linux')
  })

  it('still encrypts and persists Dot tokens when a real keyring backend is selected', () => {
    upsertDotCredentials('dot-keyring', {
      accessToken: 'keyring-dot-token',
      chatgptAccountId: 'acct_keyring'
    })
    expect(state.encrypt).toHaveBeenCalledOnce()
    const disk = JSON.parse(readFileSync(join(state.dir, 'dot-accounts.json'), 'utf8'))
    expect(disk['dot-keyring']?.encTokens).toBeTruthy()
    expect(disk['dot-keyring']?.accessToken).toBeUndefined()
  })
})

describe('dotAuth Vitest store isolation guard', () => {
  it('persists accounts only inside the mocked mkdtemp userData directory', () => {
    upsertDotCredentials('dot-isolated', {
      accessToken: 'isolated-fixture-token',
      chatgptAccountId: 'acct_isolated'
    })
    const file = join(state.dir, 'dot-accounts.json')
    expect(state.dir.startsWith(tmpdir())).toBe(true)
    expect(existsSync(file)).toBe(true)
    expect(listStoredDotAccounts().map((a) => a.accountId)).toEqual(['dot-isolated'])
  })

  it('fails closed under Vitest instead of falling back to the real OS Application Support store', async () => {
    vi.spyOn(electronMock.app, 'getPath').mockReturnValue('')
    vi.resetModules()
    const fresh = await import('./dotAuth')

    expect(() => fresh.upsertDotCredentials('dot-unisolated', {
      accessToken: 'fixture-token',
      chatgptAccountId: 'acct_unisolated'
    })).toThrow(fresh.DotTestStoreIsolationError)
    expect(() => fresh.listStoredDotAccounts()).toThrow(/Refusing to fall back to the real OS Dot account store under Vitest/)
  })

  it('rejects a mocked userData path pointing at the real OS Dot store under Vitest', async () => {
    const realUserData = process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'botark')
      : join(homedir(), '.botark')
    vi.spyOn(electronMock.app, 'getPath').mockReturnValue(realUserData)
    vi.resetModules()
    const fresh = await import('./dotAuth')

    expect(() => fresh.upsertDotCredentials('dot-real-store', {
      accessToken: 'fixture-token',
      chatgptAccountId: 'acct_real_store'
    })).toThrow(/Refusing to access the real OS Dot account store under Vitest/)
  })

  it('honors BOTARK_TEST_USER_DATA when electron userData is unavailable under Vitest', async () => {
    const overrideDir = mkdtempSync(join(tmpdir(), 'dot-env-test-'))
    try {
      vi.spyOn(electronMock.app, 'getPath').mockReturnValue('')
      vi.stubEnv('BOTARK_TEST_USER_DATA', overrideDir)
      vi.resetModules()
      const fresh = await import('./dotAuth')

      fresh.upsertDotCredentials('dot-env-isolated', {
        accessToken: 'env-fixture-token',
        chatgptAccountId: 'acct_env_isolated'
      })
      const file = join(overrideDir, 'dot-accounts.json')
      expect(existsSync(file)).toBe(true)
      const disk = JSON.parse(readFileSync(file, 'utf8'))
      expect(disk['dot-env-isolated']?.encTokens).toBeTruthy()
      fresh.clearAllStoredDotAccounts()
    } finally {
      rmSync(overrideDir, { recursive: true, force: true })
    }
  })
})
