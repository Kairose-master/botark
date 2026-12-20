import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { autofillIntoWebContents, buildAutofillScript } from './autofill'
import { CredentialBroker } from './credentialBroker'
import { CREDENTIAL_PASSWORD_MASK } from '@shared/credentialVault'
import type { KeychainSecretAdapter } from './localVaultProvider'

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

function createMockWebContents(initialUrl: string) {
  let currentUrl = initialUrl
  let domState: { protocol: string; hostname: string; usernameValue: string; passwordValue: string; submitted: boolean } | undefined
  const executeJavaScript = vi.fn(async (script: string) => {
    const configMatch = /const CFG = (\{.*\});/.exec(script)
    if (!configMatch) throw new Error('Missing CFG in autofill script')
    const cfg = JSON.parse(configMatch[1]!)
    const parsed = new URL(currentUrl)
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '')
    if (parsed.protocol !== cfg.expectedProtocol || bareHost !== cfg.expectedHostname) {
      return { ok: false, error: 'origin_mismatch' }
    }
    domState = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      usernameValue: cfg.username,
      passwordValue: cfg.password,
      submitted: cfg.submit
    }
    return { ok: true, filled: ['username', 'password'], submitted: cfg.submit }
  })
  return {
    contents: {
      isDestroyed: () => false,
      getURL: () => currentUrl,
      setURL: (next: string) => { currentUrl = next },
      loadURL: async (next: string) => { currentUrl = next },
      executeJavaScript
    },
    executeJavaScript,
    getDomState: () => domState
  }
}

describe('credential autofill script & origin guard', () => {
  it('serializes hostile password characters safely without breaking out of the JS literal', () => {
    const password = `</script>";alert(1);//\` \${process.exit(1)} \u2028 \\ '`
    const script = buildAutofillScript({
      username: 'alice@example.com',
      password,
      allowedDomains: ['example.com'],
      matchMode: 'exact',
      expectedProtocol: 'https:',
      expectedHostname: 'example.com',
      allowLoopbackHttp: false,
      submit: false
    })
    expect(script).not.toContain('</script>')
    expect(script).not.toContain('\u2028')
    const match = /const CFG = (\{.*\});/.exec(script)
    expect(match).toBeTruthy()
    expect(JSON.parse(match![1]!).password).toBe(password)
  })

  it('refuses to execute JavaScript when top-frame origin does not match the allowed domain', async () => {
    const mock = createMockWebContents('https://login.example.com.evil.com/phish')
    await expect(
      autofillIntoWebContents(mock.contents, {
        username: 'alice',
        password: Buffer.from('never-inject-me'),
        allowedDomains: ['login.example.com'],
        matchMode: 'exact',
        submit: false
      })
    ).rejects.toMatchObject({ code: 'origin_mismatch' })
    expect(mock.executeJavaScript).not.toHaveBeenCalled()
    expect(mock.getDomState()).toBeUndefined()
  })

  it('allows sibling subdomains under eTLD+1 when an entry stores a specific login subdomain', async () => {
    const mock = createMockWebContents('https://sso.example.com/login')
    const result = await autofillIntoWebContents(mock.contents, {
      username: 'alice',
      password: Buffer.from('etld-secret'),
      allowedDomains: ['login.example.com'],
      matchMode: 'etld1',
      submit: false
    })
    expect(result).toMatchObject({
      origin: 'https://sso.example.com',
      filled: ['username', 'password'],
      submitted: false
    })
  })

  it('autofills canonicalized IPv6 HTTPS origins matching uncompressed entry domains', async () => {
    const mock = createMockWebContents('https://[2001:db8::1]:8443/login')
    const result = await autofillIntoWebContents(mock.contents, {
      username: 'alice',
      password: Buffer.from('ipv6-secret'),
      allowedDomains: ['[2001:0db8:0000:0000:0000:0000:0000:0001]'],
      matchMode: 'exact',
      submit: false
    })
    expect(result).toMatchObject({
      origin: 'https://[2001:db8::1]:8443',
      filled: ['username', 'password'],
      submitted: false
    })
  })

  it('refuses non-HTTPS pages even if hostname matches', async () => {
    const mock = createMockWebContents('http://login.example.com/login')
    await expect(
      autofillIntoWebContents(mock.contents, {
        username: 'alice',
        password: Buffer.from('never-inject-me'),
        allowedDomains: ['login.example.com'],
        matchMode: 'exact',
        submit: false
      })
    ).rejects.toMatchObject({ code: 'invalid_url' })
    expect(mock.executeJavaScript).not.toHaveBeenCalled()
  })
})

describe('CredentialBroker', () => {
  let dir: string
  let nowMs: number
  let keychain: ReturnType<typeof createMemoryKeychain>
  let mockView: ReturnType<typeof createMockWebContents>
  let broker: CredentialBroker

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-broker-'))
    nowMs = 1_700_000_000_000
    keychain = createMemoryKeychain()
    mockView = createMockWebContents('https://login.example.com/signin')
    broker = new CredentialBroker({
      userDataDir: dir,
      keychain: keychain.adapter,
      pbkdf2Iterations: 2_000,
      approvalTimeoutMs: 5_000,
      now: () => nowMs,
      resolveTarget: async () => mockView.contents
    })
    const setup = await broker.setupLocal('correct-horse-battery', { idleTimeoutMinutes: 5 })
    expect(setup.ok).toBe(true)
    const saved = await broker.upsertLocalEntry({
      name: 'Acme Portal',
      username: 'alice@example.com',
      password: 'BrokerSecret!987',
      domains: ['login.example.com'],
      matchMode: 'exact',
      loginUrl: 'https://login.example.com/signin',
      scope: { botIds: ['bot-research'], accountIds: ['acc-1'], roomIds: ['room-1'] }
    })
    expect(saved.ok).toBe(true)
  })

  afterEach(() => {
    broker.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('never exposes plaintext passwords in state views or entry metadata', async () => {
    const state = await broker.getStateView()
    expect(state.lockState).toBe('unlocked')
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]).toMatchObject({
      name: 'Acme Portal',
      username: 'alice@example.com',
      hasPassword: true,
      scope: { botIds: ['bot-research'], accountIds: ['acc-1'], roomIds: ['room-1'] }
    })
    expect(JSON.stringify(state)).not.toContain('BrokerSecret!987')
    expect(JSON.stringify(state)).not.toContain('correct-horse-battery')
  })

  it('auto-locks on idle expiry (even before timer fires) and zeroizes plaintext buffers', async () => {
    const internalEntry = broker.debugUnlockedEntryForTest('local:missing')
    expect(internalEntry).toBeUndefined()
    const liveEntry = broker.debugFirstEntryBufferForTest()!
    expect(liveEntry.toString('utf8')).toBe('BrokerSecret!987')

    nowMs += 5 * 60 * 1000 + 1
    const state = await broker.getStateView()
    expect(state.lockState).toBe('locked')
    expect(state.entries).toEqual([])
    expect(liveEntry.every((b) => b === 0)).toBe(true)

    const autofill = await broker.requestAutofill({
      entryId: 'local:any',
      url: 'https://login.example.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    expect(autofill).toMatchObject({ ok: false, code: 'vault_locked' })
  })

  it('enforces bot/account/room scope and domain allowlist before creating an approval', async () => {
    const entryId = (await broker.getStateView()).entries[0]!.id
    const deniedBot = await broker.requestAutofill({
      entryId,
      url: 'https://login.example.com/signin',
      botId: 'bot-other',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    expect(deniedBot).toMatchObject({ ok: false, code: 'scope_denied' })

    const deniedRoom = await broker.requestAutofill({
      entryId,
      url: 'https://login.example.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-2'
    })
    expect(deniedRoom).toMatchObject({ ok: false, code: 'scope_denied' })

    const spoofed = await broker.requestAutofill({
      entryId,
      url: 'https://login.example.com.evil.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    expect(spoofed).toMatchObject({ ok: false, code: 'domain_not_allowed' })
    expect(broker.listPendingDecisions()).toHaveLength(0)
  })

  it('gates autofill behind Decision Inbox approval and returns only redacted fill status', async () => {
    const entryId = (await broker.getStateView()).entries[0]!.id
    const pending = broker.requestAutofill({
      entryId,
      url: 'https://login.example.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1',
      callerLabel: 'Room · Research'
    })
    await vi.waitFor(() => expect(broker.listPendingDecisions()).toHaveLength(1))
    const card = broker.listPendingDecisions()[0]!
    expect(card).toMatchObject({
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1',
      entryName: 'Acme Portal',
      username: 'alice@example.com',
      passwordMasked: CREDENTIAL_PASSWORD_MASK,
      targetDomain: 'login.example.com',
      targetOrigin: 'https://login.example.com'
    })
    expect(JSON.stringify(card)).not.toContain('BrokerSecret!987')

    const decided = await broker.decideApproval(card.id, 'allow_once')
    expect(decided.ok).toBe(true)
    const result = await pending
    expect(result).toMatchObject({
      ok: true,
      filled: ['username', 'password'],
      submitted: false,
      targetOrigin: 'https://login.example.com'
    })
    expect(JSON.stringify(result)).not.toContain('BrokerSecret!987')
    expect(mockView.getDomState()?.passwordValue).toBe('BrokerSecret!987')
  })

  it('fails closed if the page redirects to a spoofed domain while awaiting approval', async () => {
    const entryId = (await broker.getStateView()).entries[0]!.id
    const pending = broker.requestAutofill({
      entryId,
      url: 'https://login.example.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    await vi.waitFor(() => expect(broker.listPendingDecisions()).toHaveLength(1))
    const card = broker.listPendingDecisions()[0]!
    mockView.contents.setURL('https://evil.com/phish')
    await broker.decideApproval(card.id, 'allow_once')
    const result = await pending
    expect(result).toMatchObject({ ok: false, code: 'origin_mismatch' })
    expect(mockView.executeJavaScript).not.toHaveBeenCalled()
    const auditRaw = readFileSync(join(dir, 'botark-credential-audit.json'), 'utf8')
    expect(auditRaw).not.toContain('BrokerSecret!987')
    expect(auditRaw).toContain('origin_mismatch')
  })

  it('auto-denies on approval timeout and cancels pending approvals when vault locks', async () => {
    const shortBroker = new CredentialBroker({
      userDataDir: dir,
      keychain: keychain.adapter,
      pbkdf2Iterations: 2_000,
      approvalTimeoutMs: 30,
      now: () => Date.now(),
      resolveTarget: async () => mockView.contents
    })
    await shortBroker.unlockLocal({ masterPassword: 'correct-horse-battery' })
    const entryId = (await shortBroker.getStateView()).entries[0]!.id
    const timedOut = await shortBroker.requestAutofill({
      entryId,
      url: 'https://login.example.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    expect(timedOut).toMatchObject({ ok: false, code: 'approval_timeout' })

    const pending = shortBroker.requestAutofill({
      entryId,
      url: 'https://login.example.com/signin',
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    await vi.waitFor(() => expect(shortBroker.listPendingDecisions()).toHaveLength(1))
    shortBroker.lock('manual')
    const lockedResult = await pending
    expect(lockedResult).toMatchObject({ ok: false, code: 'approval_denied' })
    shortBroker.dispose()
  })

  it('enforces accountIds and roomIds when listing scoped entry metadata for vault_list_entries', async () => {
    const entries = (await broker.getStateView()).entries
    expect(entries).toHaveLength(1)
    expect(
      broker.listScopedEntriesForCaller({ botId: 'bot-research', accountId: 'acc-2', roomId: 'room-1' }).entries
    ).toEqual([])
    expect(
      broker.listScopedEntriesForCaller({ botId: 'bot-research', accountId: 'acc-1', roomId: 'room-2' }).entries
    ).toEqual([])
    expect(
      broker.listScopedEntriesForCaller({ botId: 'bot-research', accountId: 'acc-1' }).entries
    ).toEqual([])
    const allowed = broker.listScopedEntriesForCaller({
      botId: 'bot-research',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    expect(allowed.entries).toHaveLength(1)
    expect(allowed.entries[0]!.name).toBe('Acme Portal')
  })

  it('purges local vault, Bitwarden connection and keychain secrets, policies, audit log, and zeroizes memory', async () => {
    const liveBuffer = broker.debugFirstEntryBufferForTest()!
    expect(liveBuffer.toString('utf8')).toBe('BrokerSecret!987')
    await broker.configureBitwarden({
      serverUrl: 'https://vault.bitwarden.com',
      email: 'alice@example.com',
      clientId: 'user.1234',
      clientSecret: 'purge-bw-secret'
    })
    keychain.store.set('internal.credentials.bitwarden.client-secret', 'purge-bw-secret')
    expect(keychain.store.size).toBeGreaterThan(0)

    const result = await broker.purge()
    expect(result).toEqual({ ok: true })
    expect(liveBuffer.every((b) => b === 0)).toBe(true)
    const state = await broker.getStateView()
    expect(state.lockState).toBe('unconfigured')
    expect(state.localConfigured).toBe(false)
    expect(state.localEntryCount).toBe(0)
    expect(state.bitwarden.configured).toBe(false)
    expect(state.bitwarden.email).toBe('')
    expect(state.entries).toEqual([])
    expect(broker.listPendingDecisions()).toEqual([])
    expect(broker.listAuditLog()).toEqual([])
    expect([...keychain.store.keys()].filter((k) => k.startsWith('internal.credentials.'))).toEqual([])
    expect(readFileSync(join(dir, 'botark-credential-policies.json'), 'utf8')).not.toContain('bot-research')
    expect(readFileSync(join(dir, 'botark-credential-audit.json'), 'utf8')).not.toContain('Acme Portal')
  })
})
