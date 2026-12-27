import { argon2Sync, createCipheriv, createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BitwardenVaultProvider } from './bitwardenProvider'
import { CredentialBroker } from './credentialBroker'
import { KdbxVaultProvider } from './kdbxProvider'
import { buildKdbx4Fixture } from './kdbxTestFixture'
import { LocalVaultProvider, type DecryptedCredentialEntry, type KeychainSecretAdapter } from './localVaultProvider'

const argon2Control = vi.hoisted(() => ({
  onDerive: undefined as ((derived: Buffer) => Promise<void>) | undefined
}))

vi.mock('./argon2Kdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./argon2Kdf')>()
  return {
    ...actual,
    deriveArgon2Key: async (input: Parameters<typeof actual.deriveArgon2Key>[0]) => {
      const derived = await actual.deriveArgon2Key(input)
      if (argon2Control.onDerive) await argon2Control.onDerive(derived)
      return derived
    }
  }
})

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMemoryKeychain() {
  const store = new Map<string, string>()
  const adapter: KeychainSecretAdapter = {
    isAvailable: async () => true,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value) },
    delete: async (key) => { store.delete(key) }
  }
  return { adapter, store }
}

function observeSecretZeroization(secrets: readonly string[]) {
  const wiped = new Map<string, Buffer[]>()
  const originalFill = Buffer.prototype.fill
  const spy = vi.spyOn(Buffer.prototype, 'fill').mockImplementation(function (
    this: Buffer,
    ...args: unknown[]
  ) {
    if (args[0] === 0 && this.length > 0) {
      const text = this.toString('utf8')
      if (secrets.includes(text)) {
        const list = wiped.get(text) ?? []
        list.push(this)
        wiped.set(text, list)
      }
    }
    return (originalFill as (...rest: unknown[]) => Buffer).apply(this, args)
  })
  return {
    wiped,
    restore: () => spy.mockRestore()
  }
}

function expectWiped(observer: ReturnType<typeof observeSecretZeroization>, secret: string): void {
  const buffers = observer.wiped.get(secret)
  expect(buffers, `expected Buffer.fill(0) on decrypted buffer containing ${secret}`).toBeDefined()
  expect(buffers!.length).toBeGreaterThan(0)
  for (const buf of buffers!) {
    expect(buf.every((b) => b === 0)).toBe(true)
  }
}

const BW_EMAIL = 'alice@example.com'
const BW_MASTER = 'bitwarden-race-master'
const BW_SECRET = 'BW-Race-Secret!987'
const BW_ARGON2_ITERATIONS = 2
const BW_ARGON2_MEMORY_MIB = 16
const BW_ARGON2_PARALLELISM = 2

function encryptBwCipherString(plaintext: Buffer, encKey: Buffer, macKey: Buffer): string {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', encKey, iv)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const mac = createHmac('sha256', macKey).update(Buffer.concat([iv, ct])).digest()
  return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`
}

function buildBwSyncPayload(kdfType: 0 | 1 = 1) {
  const masterKey =
    kdfType === 1
      ? argon2Sync('argon2id', {
          message: Buffer.from(BW_MASTER, 'utf8'),
          nonce: createHash('sha256').update(BW_EMAIL, 'utf8').digest(),
          parallelism: BW_ARGON2_PARALLELISM,
          tagLength: 32,
          memory: BW_ARGON2_MEMORY_MIB * 1024,
          passes: BW_ARGON2_ITERATIONS
        })
      : pbkdf2Sync(BW_MASTER, BW_EMAIL, 5_000, 32, 'sha256')
  const stretchedEnc = createHmac('sha256', masterKey).update(Buffer.from('enc\x01', 'utf8')).digest()
  const stretchedMac = createHmac('sha256', masterKey).update(Buffer.from('mac\x01', 'utf8')).digest()
  const userKey = randomBytes(64)
  const enc = (value: string) =>
    encryptBwCipherString(Buffer.from(value, 'utf8'), userKey.subarray(0, 32), userKey.subarray(32, 64))
  return {
    profile: {
      email: BW_EMAIL,
      kdfType,
      kdfIterations: kdfType === 1 ? BW_ARGON2_ITERATIONS : 5_000,
      ...(kdfType === 1 ? { kdfMemory: BW_ARGON2_MEMORY_MIB, kdfParallelism: BW_ARGON2_PARALLELISM } : {}),
      key: encryptBwCipherString(userKey, stretchedEnc, stretchedMac)
    },
    ciphers: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        type: 1,
        name: enc('Race Login'),
        login: {
          username: enc('alice@example.com'),
          password: enc(BW_SECRET),
          uris: [{ uri: enc('https://login.example.com/auth') }]
        }
      }
    ]
  }
}

function writeKdbx(path: string, password: string, secret: string, title = 'KeePass Race'): void {
  const { bytes } = buildKdbx4Fixture({
    kdf: 'argon2id',
    cipher: 'chacha20',
    password,
    entries: [
      {
        uuid: '22222222-3333-4444-8555-666666666666',
        title,
        username: 'vendor@example.com',
        password: secret,
        url: 'https://login.example.com/signin',
        totp: 'otpauth://totp/Race?secret=JBSWY3DPEHPK3PXP'
      }
    ]
  })
  writeFileSync(path, bytes)
}

describe('CredentialBroker async unlock / state-change races', () => {
  let dir: string
  let keychain: ReturnType<typeof createMemoryKeychain>
  let brokers: CredentialBroker[]
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-broker-race-'))
    keychain = createMemoryKeychain()
    brokers = []
    unhandled.length = 0
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(() => {
    argon2Control.onDerive = undefined
    vi.restoreAllMocks()
    for (const broker of brokers) broker.dispose()
    rmSync(dir, { recursive: true, force: true })
    process.off('unhandledRejection', onUnhandled)
    expect(unhandled).toEqual([])
  })

  function makeBroker(opts: { fetchImpl?: typeof fetch; keychainAdapter?: KeychainSecretAdapter } = {}): CredentialBroker {
    const broker = new CredentialBroker({
      userDataDir: dir,
      keychain: opts.keychainAdapter ?? keychain.adapter,
      pbkdf2Iterations: 2_000,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {})
    })
    brokers.push(broker)
    return broker
  }

  async function seedLocalVault(broker: CredentialBroker, secret = 'Local-Race-Secret!222'): Promise<void> {
    expect((await broker.setupLocal('correct-horse-battery')).ok).toBe(true)
    expect(
      (
        await broker.upsertLocalEntry({
          name: 'Local Race',
          username: 'alice@example.com',
          password: secret,
          domains: ['login.example.com'],
          matchMode: 'exact',
          scope: { botIds: ['bot-1'], accountIds: [], roomIds: [] }
        })
      ).ok
    ).toBe(true)
    broker.lock('manual')
  }

  it('lock() while unlockKdbx is awaiting Argon2id KDF cancels activation and zeroizes derived keys', async () => {
    const dbPath = join(dir, 'Vendor.kdbx')
    const kdbxSecret = 'Kdbx-Race-Secret!111'
    writeKdbx(dbPath, 'kdbx-master', kdbxSecret)
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)

    const kdfEntered = createDeferred()
    const releaseKdf = createDeferred()
    const derivedKeys: Buffer[] = []
    argon2Control.onDerive = async (derived) => {
      derivedKeys.push(derived)
      kdfEntered.resolve()
      await releaseKdf.promise
    }
    const observer = observeSecretZeroization([kdbxSecret])
    try {
      const pending = broker.unlockKdbx({ masterPassword: 'kdbx-master' })
      await kdfEntered.promise
      broker.lock('manual')
      releaseKdf.resolve()

      const result = await pending
      expect(result.ok).toBe(false)
      expect(result.code).toBe('operation_superseded')
      expect(result.message).toBeTruthy()
      const state = await broker.getStateView()
      expect(state.lockState).toBe('locked')
      expect(state.entries).toEqual([])
      expect(broker.debugFirstEntryBufferForTest()).toBeUndefined()
      expect(derivedKeys).toHaveLength(1)
      expect(derivedKeys[0]!.every((b) => b === 0)).toBe(true)
    } finally {
      observer.restore()
    }
  })

  it('lock() after KDBX decryption but before broker commit zeroizes stale plaintext entry buffers', async () => {
    const dbPath = join(dir, 'Vendor.kdbx')
    const kdbxSecret = 'Kdbx-Race-Secret!111'
    const totpSecret = 'otpauth://totp/Race?secret=JBSWY3DPEHPK3PXP'
    writeKdbx(dbPath, 'kdbx-master', kdbxSecret)
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)

    const originalUnlock = KdbxVaultProvider.prototype.unlockWithWriteContext
    const decrypted = createDeferred()
    const holdReturn = createDeferred()
    const observer = observeSecretZeroization([kdbxSecret, totpSecret])
    try {
      vi.spyOn(KdbxVaultProvider.prototype, 'unlockWithWriteContext').mockImplementation(async function (
        this: KdbxVaultProvider,
        input: { masterPassword?: string },
        nowMs?: number
      ) {
        const unlocked = await originalUnlock.call(this, input, nowMs)
        decrypted.resolve()
        await holdReturn.promise
        return unlocked
      })

      const pending = broker.unlockKdbx({ masterPassword: 'kdbx-master' })
      await decrypted.promise
      broker.lock('manual')
      holdReturn.resolve()

      const result = await pending
      expect(result.ok).toBe(false)
      expect(result.code).toBe('operation_superseded')
      expect((await broker.getStateView()).lockState).toBe('locked')
      expectWiped(observer, kdbxSecret)
      expectWiped(observer, totpSecret)
    } finally {
      observer.restore()
    }
  })

  it('lock() while unlockLocal is awaiting PBKDF2 KDF zeroizes stale DEK and decrypted entries', async () => {
    const broker = makeBroker()
    const localSecret = 'Local-Race-Secret!222'
    await seedLocalVault(broker, localSecret)

    const originalUnlock = LocalVaultProvider.prototype.unlockWithPassword
    let staleDek: Buffer | undefined
    let staleEntries: DecryptedCredentialEntry[] | undefined
    const observer = observeSecretZeroization([localSecret])
    try {
      vi.spyOn(LocalVaultProvider.prototype, 'unlockWithPassword').mockImplementation(async function (
        this: LocalVaultProvider,
        pwd: string
      ) {
        const unlocked = await originalUnlock.call(this, pwd)
        staleDek = unlocked.dek
        staleEntries = unlocked.entries
        return unlocked
      })

      // Start PBKDF2 on the libuv threadpool, then synchronously lock before it can resolve.
      const pending = broker.unlockLocal({ masterPassword: 'correct-horse-battery' })
      broker.lock('manual')
      const result = await pending

      expect(result.ok).toBe(false)
      expect(result.code).toBe('operation_superseded')
      expect((await broker.getStateView()).lockState).toBe('locked')
      expect(staleDek).toBeDefined()
      expect(staleDek!.every((b) => b === 0)).toBe(true)
      expect(staleEntries).toHaveLength(1)
      expect(staleEntries![0]!.password.every((b) => b === 0)).toBe(true)
      expectWiped(observer, localSecret)
    } finally {
      observer.restore()
    }
  })

  it('lock() while keychain-based unlockLocal is awaiting keychain read zeroizes the unwrapped DEK', async () => {
    const broker = makeBroker()
    expect((await broker.setupLocal('correct-horse-battery', { enableKeychainUnlock: true })).ok).toBe(true)
    broker.lock('manual')

    const getStarted = createDeferred()
    const releaseGet = createDeferred()
    const originalGet = keychain.adapter.get
    let capturedDek: Buffer | undefined
    const originalKeychainUnlock = LocalVaultProvider.prototype.unlockWithKeychain
    vi.spyOn(keychain.adapter, 'get').mockImplementation(async (key) => {
      getStarted.resolve()
      await releaseGet.promise
      return originalGet(key)
    })
    vi.spyOn(LocalVaultProvider.prototype, 'unlockWithKeychain').mockImplementation(async function (
      this: LocalVaultProvider
    ) {
      const unlocked = await originalKeychainUnlock.call(this)
      capturedDek = unlocked.dek
      return unlocked
    })

    const pending = broker.unlockLocal({ useKeychain: true })
    await getStarted.promise
    broker.lock('manual')
    releaseGet.resolve()

    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.code).toBe('operation_superseded')
    expect((await broker.getStateView()).lockState).toBe('locked')
    expect(capturedDek).toBeDefined()
    expect(capturedDek!.every((b) => b === 0)).toBe(true)
  })

  it('dispose() during an in-flight unlockKdbx prevents late session activation', async () => {
    const dbPath = join(dir, 'Vendor.kdbx')
    writeKdbx(dbPath, 'kdbx-master', 'Kdbx-Race-Secret!111')
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)

    const kdfEntered = createDeferred()
    const releaseKdf = createDeferred()
    argon2Control.onDerive = async () => {
      kdfEntered.resolve()
      await releaseKdf.promise
    }

    const pending = broker.unlockKdbx({ masterPassword: 'kdbx-master' })
    await kdfEntered.promise
    broker.dispose()
    releaseKdf.resolve()

    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.code).toBe('operation_superseded')
    expect((await broker.getStateView()).lockState).toBe('locked')
    expect(broker.debugFirstEntryBufferForTest()).toBeUndefined()
  })

  it('lock() while unlockBitwarden is awaiting network sync does not activate the vault', async () => {
    const syncRequested = createDeferred()
    const releaseSync = createDeferred()
    const payload = buildBwSyncPayload(1)
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.endsWith('/identity/connect/token')) {
        return Response.json({ access_token: 'tok' })
      }
      syncRequested.resolve()
      await releaseSync.promise
      return Response.json(payload)
    })
    const broker = makeBroker({ fetchImpl })
    expect(
      (
        await broker.configureBitwarden({
          serverUrl: 'https://vault.example.com',
          email: BW_EMAIL,
          clientId: 'user.1234',
          clientSecret: 'bw-api-secret'
        })
      ).ok
    ).toBe(true)

    const observer = observeSecretZeroization([BW_SECRET])
    try {
      const pending = broker.unlockBitwarden(BW_MASTER)
      await syncRequested.promise
      broker.lock('manual')
      releaseSync.resolve()

      const result = await pending
      expect(result.ok).toBe(false)
      expect(result.code).toBe('operation_superseded')
      const state = await broker.getStateView()
      expect(state.lockState).toBe('locked')
      expect(state.entries).toEqual([])
      expect(state.bitwardenEntryCount).toBe(0)
      expect(broker.debugFirstEntryBufferForTest()).toBeUndefined()
    } finally {
      observer.restore()
    }
  })

  it('lock() after Bitwarden sync decryption but before broker commit zeroizes stale entry buffers', async () => {
    const payload = buildBwSyncPayload(0)
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith('/identity/connect/token')
        ? Response.json({ access_token: 'tok' })
        : Response.json(payload)
    )
    const broker = makeBroker({ fetchImpl })
    await broker.configureBitwarden({
      serverUrl: 'https://vault.example.com',
      email: BW_EMAIL,
      clientId: 'user.1234',
      clientSecret: 'bw-api-secret'
    })

    const originalSync = BitwardenVaultProvider.prototype.unlockAndSync
    const syncFinished = createDeferred()
    const releaseReturn = createDeferred()
    const observer = observeSecretZeroization([BW_SECRET])
    try {
      vi.spyOn(BitwardenVaultProvider.prototype, 'unlockAndSync').mockImplementation(async function (
        this: BitwardenVaultProvider,
        masterPassword: string
      ) {
        const result = await originalSync.call(this, masterPassword)
        syncFinished.resolve()
        await releaseReturn.promise
        return result
      })

      const pending = broker.unlockBitwarden(BW_MASTER)
      await syncFinished.promise
      broker.lock('manual')
      releaseReturn.resolve()

      const result = await pending
      expect(result.ok).toBe(false)
      expect(result.code).toBe('operation_superseded')
      expect((await broker.getStateView()).lockState).toBe('locked')
      expectWiped(observer, BW_SECRET)
    } finally {
      observer.restore()
    }
  })

  it('configureKdbx path switch during an in-flight unlockKdbx discards stale entries and preserves new DB config and scopes', async () => {
    const firstPath = join(dir, 'First.kdbx')
    const secondPath = join(dir, 'Second.kdbx')
    const firstSecret = 'First-Kdbx-Secret!111'
    const secondSecret = 'Second-Kdbx-Secret!222'
    writeKdbx(firstPath, 'first-master', firstSecret, 'First Portal')
    writeKdbx(secondPath, 'second-master', secondSecret, 'Second Portal')
    const broker = makeBroker()

    expect((await broker.configureKdbx({ databasePath: firstPath })).ok).toBe(true)
    expect((await broker.unlockKdbx({ masterPassword: 'first-master' })).ok).toBe(true)
    expect(
      (
        await broker.updateEntryScope({
          entryId: 'kdbx:22222222-3333-4444-8555-666666666666',
          provider: 'kdbx',
          scope: { botIds: ['bot-legacy'], accountIds: [], roomIds: [] },
          domains: ['login.example.com'],
          matchMode: 'exact'
        })
      ).ok
    ).toBe(true)
    broker.lock('manual')

    const kdfEntered = createDeferred()
    const releaseKdf = createDeferred()
    argon2Control.onDerive = async () => {
      kdfEntered.resolve()
      await releaseKdf.promise
    }
    const observer = observeSecretZeroization([firstSecret])
    try {
      const staleUnlock = broker.unlockKdbx({ masterPassword: 'first-master' })
      await kdfEntered.promise

      expect((await broker.configureKdbx({ databasePath: secondPath })).ok).toBe(true)
      releaseKdf.resolve()

      const staleResult = await staleUnlock
      expect(staleResult.ok).toBe(false)
      expect(staleResult.code).toBe('operation_superseded')

      const state = await broker.getStateView()
      expect(state.lockState).toBe('locked')
      expect(state.entries).toEqual([])
      expect(state.kdbx.fileName).toBe('Second.kdbx')
      expect(state.kdbxEntryCount).toBe(0)
      const cfgOnDisk = JSON.parse(readFileSync(join(dir, 'botark-credential-kdbx.json'), 'utf8'))
      expect(cfgOnDisk.databasePath).toBe(secondPath)
      const policiesOnDisk = readFileSync(join(dir, 'botark-credential-policies.json'), 'utf8')
      expect(policiesOnDisk).not.toContain('bot-legacy')

      // The newly selected database unlocks cleanly with fresh (empty) scope overlays.
      argon2Control.onDerive = undefined
      expect((await broker.unlockKdbx({ masterPassword: 'second-master' })).ok).toBe(true)
      const unlocked = await broker.getStateView()
      expect(unlocked.entries).toHaveLength(1)
      expect(unlocked.entries[0]).toMatchObject({
        name: 'Second Portal',
        scope: { botIds: [], accountIds: [], roomIds: [] }
      })
    } finally {
      observer.restore()
    }
  })

  it('provider switch during an in-flight Bitwarden Argon2id unlock discards the stale result and zeroizes the derived master key', async () => {
    const payload = buildBwSyncPayload(1)
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith('/identity/connect/token')
        ? Response.json({ access_token: 'tok' })
        : Response.json(payload)
    )
    const broker = makeBroker({ fetchImpl })
    const localSecret = 'Local-Race-Secret!222'
    await seedLocalVault(broker, localSecret)
    await broker.configureBitwarden({
      serverUrl: 'https://vault.example.com',
      email: BW_EMAIL,
      clientId: 'user.1234',
      clientSecret: 'bw-api-secret'
    })

    const kdfEntered = createDeferred()
    const releaseKdf = createDeferred()
    const derivedKeys: Buffer[] = []
    argon2Control.onDerive = async (derived) => {
      derivedKeys.push(derived)
      kdfEntered.resolve()
      await releaseKdf.promise
    }

    const staleBw = broker.unlockBitwarden(BW_MASTER)
    await kdfEntered.promise

    // User switches to Local vault and unlocks it before the slow Bitwarden KDF finishes.
    const localResult = await broker.unlockLocal({ masterPassword: 'correct-horse-battery' })
    expect(localResult).toEqual({ ok: true })
    const localBuffer = broker.debugFirstEntryBufferForTest()!
    expect(localBuffer.toString('utf8')).toBe(localSecret)

    releaseKdf.resolve()
    const bwResult = await staleBw
    expect(bwResult.ok).toBe(false)
    expect(bwResult.code).toBe('operation_superseded')

    const state = await broker.getStateView()
    expect(state.lockState).toBe('unlocked')
    expect(state.activeProvider).toBe('local')
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]!.provider).toBe('local')
    expect(state.bitwardenEntryCount).toBe(0)
    // Stale Bitwarden completion must not have locked or wiped the active Local session.
    expect(localBuffer.toString('utf8')).toBe(localSecret)
    expect(derivedKeys).toHaveLength(1)
    expect(derivedKeys[0]!.every((b) => b === 0)).toBe(true)
  })

  it('purge() during an in-flight Bitwarden sync/KDF leaves vault purged with no rewritten config, policies, keychain, or audit entries', async () => {
    const payload = buildBwSyncPayload(1)
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith('/identity/connect/token')
        ? Response.json({ access_token: 'tok' })
        : Response.json(payload)
    )
    const broker = makeBroker({ fetchImpl })
    await broker.configureBitwarden({
      serverUrl: 'https://vault.example.com',
      email: BW_EMAIL,
      clientId: 'user.1234',
      clientSecret: 'bw-api-secret'
    })

    const kdfEntered = createDeferred()
    const releaseKdf = createDeferred()
    const derivedKeys: Buffer[] = []
    argon2Control.onDerive = async (derived) => {
      derivedKeys.push(derived)
      kdfEntered.resolve()
      await releaseKdf.promise
    }

    const pendingUnlock = broker.unlockBitwarden(BW_MASTER)
    await kdfEntered.promise

    const purged = await broker.purge()
    expect(purged).toEqual({ ok: true })
    releaseKdf.resolve()

    const unlockResult = await pendingUnlock
    expect(unlockResult.ok).toBe(false)
    expect(unlockResult.code).toBe('operation_superseded')

    const state = await broker.getStateView()
    expect(state.lockState).toBe('unconfigured')
    expect(state.entries).toEqual([])
    expect(state.bitwarden.configured).toBe(false)
    expect(state.bitwardenEntryCount).toBe(0)
    expect(existsSync(join(dir, 'botark-credential-bitwarden.json'))).toBe(false)
    expect([...keychain.store.keys()].filter((k) => k.startsWith('internal.credentials.'))).toEqual([])
    expect(broker.listAuditLog()).toEqual([])
    const policies = JSON.parse(readFileSync(join(dir, 'botark-credential-policies.json'), 'utf8'))
    expect(policies.bitwardenEntryCount).toBe(0)
    expect(derivedKeys).toHaveLength(1)
    expect(derivedKeys[0]!.every((b) => b === 0)).toBe(true)
  })

  it('purge() during an in-flight KDBX Argon2id unlock leaves vault purged without recreating KDBX config', async () => {
    const dbPath = join(dir, 'Vendor.kdbx')
    const kdbxSecret = 'Kdbx-Race-Secret!111'
    writeKdbx(dbPath, 'kdbx-master', kdbxSecret)
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)

    const kdfEntered = createDeferred()
    const releaseKdf = createDeferred()
    const derivedKeys: Buffer[] = []
    argon2Control.onDerive = async (derived) => {
      derivedKeys.push(derived)
      kdfEntered.resolve()
      await releaseKdf.promise
    }

    const pendingUnlock = broker.unlockKdbx({ masterPassword: 'kdbx-master' })
    await kdfEntered.promise

    expect(await broker.purge()).toEqual({ ok: true })
    releaseKdf.resolve()

    const unlockResult = await pendingUnlock
    expect(unlockResult.ok).toBe(false)
    expect(unlockResult.code).toBe('operation_superseded')

    const state = await broker.getStateView()
    expect(state.lockState).toBe('unconfigured')
    expect(state.entries).toEqual([])
    expect(state.kdbx).toEqual({ configured: false, hasKeyFile: false, writesEnabled: false })
    expect(state.kdbxEntryCount).toBe(0)
    expect(existsSync(join(dir, 'botark-credential-kdbx.json'))).toBe(false)
    expect(existsSync(dbPath)).toBe(true)
    expect(broker.listAuditLog()).toEqual([])
    expect(derivedKeys).toHaveLength(1)
    expect(derivedKeys[0]!.every((b) => b === 0)).toBe(true)
  })

  it('concurrent double-click unlocks supersede the older attempt without leaking buffers or unhandled rejections', async () => {
    const dbPath = join(dir, 'Vendor.kdbx')
    const kdbxSecret = 'Kdbx-Race-Secret!111'
    writeKdbx(dbPath, 'kdbx-master', kdbxSecret)
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)

    const firstEntered = createDeferred()
    const releaseFirst = createDeferred()
    let callCount = 0
    argon2Control.onDerive = async () => {
      callCount += 1
      if (callCount === 1) {
        firstEntered.resolve()
        await releaseFirst.promise
      }
    }

    const first = broker.unlockKdbx({ masterPassword: 'kdbx-master' })
    await firstEntered.promise
    const second = broker.unlockKdbx({ masterPassword: 'kdbx-master' })
    releaseFirst.resolve()

    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(secondResult).toEqual({ ok: true })
    expect(firstResult.ok).toBe(false)
    expect(firstResult.code).toBe('operation_superseded')

    const state = await broker.getStateView()
    expect(state.lockState).toBe('unlocked')
    expect(state.activeProvider).toBe('kdbx')
    expect(state.entries).toHaveLength(1)
    expect(broker.debugFirstEntryBufferForTest()!.toString('utf8')).toBe(kdbxSecret)
    const unlockAudits = broker.listAuditLog().filter((e) => e.action === 'unlock' && e.decision === 'ok')
    expect(unlockAudits).toHaveLength(1)
  })

  it('concurrent valid and invalid unlock attempts settle cleanly without corrupting state or unhandled rejections', async () => {
    const broker = makeBroker()
    const localSecret = 'Local-Race-Secret!222'
    await seedLocalVault(broker, localSecret)

    const [bad, good] = await Promise.all([
      broker.unlockLocal({ masterPassword: 'wrong-password' }),
      broker.unlockLocal({ masterPassword: 'correct-horse-battery' })
    ])
    expect(bad.ok).toBe(false)
    expect(good).toEqual({ ok: true })
    const state = await broker.getStateView()
    expect(state.lockState).toBe('unlocked')
    expect(broker.debugFirstEntryBufferForTest()!.toString('utf8')).toBe(localSecret)
  })

  it('rejects new unlock or setup attempts started while purge() is still awaiting keychain cleanup', async () => {
    let gateDeletes = false
    const deleteStarted = createDeferred()
    const releaseDelete = createDeferred()
    const gatedKeychain: KeychainSecretAdapter = {
      ...keychain.adapter,
      delete: async (key) => {
        if (gateDeletes) {
          deleteStarted.resolve()
          await releaseDelete.promise
        }
        keychain.store.delete(key)
      }
    }
    const broker = makeBroker({ keychainAdapter: gatedKeychain })
    await seedLocalVault(broker)

    gateDeletes = true
    const purging = broker.purge()
    await deleteStarted.promise
    const lateUnlock = await broker.unlockLocal({ masterPassword: 'correct-horse-battery' })
    expect(lateUnlock.ok).toBe(false)
    expect(lateUnlock.code).toBe('operation_superseded')

    releaseDelete.resolve()
    expect(await purging).toEqual({ ok: true })
    expect((await broker.getStateView()).lockState).toBe('unconfigured')
    expect(existsSync(join(dir, 'botark-credential-vault.json'))).toBe(false)
  })
})
