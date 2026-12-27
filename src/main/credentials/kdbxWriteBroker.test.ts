import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CREDENTIAL_PASSWORD_MASK } from '@shared/credentialVault'
import { CredentialApprovalCoordinator } from './credentialApprovals'
import { CredentialBroker, type CredentialBrokerOptions } from './credentialBroker'
import {
  CREDENTIAL_STORE_CREDENTIAL_TOOL,
  getCredentialWorkspaceTools,
  resetCredentialVaultForTests,
  runCredentialWorkspaceTool
} from './credentialIpc'
import { buildKdbx4Fixture, type KdbxFixtureOptions } from './kdbxTestFixture'
import { parseKdbx4Database } from './kdbxProvider'
import { listKdbxBackups } from './kdbxWriter'
import { zeroizeEntries, type KeychainSecretAdapter } from './localVaultProvider'

const MASTER = 'Broker-Kdbx-Master!42'
const EXISTING_SECRET = 'Existing-Entry-Secret!111'
const CANARY = 'CANARY-NEVER-LEAK-SECRET!9f8e7d6c'
const ENTRY_UUID = '11111111-2222-4333-8444-555555555555'

function createMemoryKeychain(): KeychainSecretAdapter {
  const store = new Map<string, string>()
  return {
    isAvailable: async () => true,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value) },
    delete: async (key) => { store.delete(key) }
  }
}

function fixtureOptions(overrides: KdbxFixtureOptions = {}): KdbxFixtureOptions {
  return {
    password: MASTER,
    kdf: 'aes',
    kdfOverrides: { rounds: 200 },
    entries: [
      {
        uuid: ENTRY_UUID,
        title: 'Existing Portal',
        username: 'alice@example.com',
        password: EXISTING_SECRET,
        url: 'https://portal.example.com/login'
      }
    ],
    ...overrides
  }
}

async function readPasswords(dbPath: string): Promise<Record<string, string>> {
  const entries = await parseKdbx4Database(readFileSync(dbPath), { masterPassword: MASTER })
  try {
    return Object.fromEntries(entries.map((e) => [e.name, e.password.toString('utf8')]))
  } finally {
    zeroizeEntries(entries)
  }
}

describe('CredentialBroker authorized KeePass writes (#326)', () => {
  let dir: string
  let dbPath: string
  let brokers: CredentialBroker[]

  function makeBroker(opts: Partial<CredentialBrokerOptions> = {}): CredentialBroker {
    const broker = new CredentialBroker({
      userDataDir: dir,
      keychain: createMemoryKeychain(),
      approvalTimeoutMs: 5_000,
      ...opts
    })
    brokers.push(broker)
    return broker
  }

  async function setupUnlocked(broker: CredentialBroker, enableWrites = false): Promise<void> {
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)
    expect((await broker.unlockKdbx({ masterPassword: MASTER })).ok).toBe(true)
    if (enableWrites) expect((await broker.setKdbxWritesEnabled(true)).ok).toBe(true)
  }

  async function waitForPending(broker: CredentialBroker, count = 1) {
    let pending = broker.listPendingDecisions()
    await vi.waitFor(() => {
      pending = broker.listPendingDecisions()
      expect(pending).toHaveLength(count)
    })
    return pending
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-kdbx-broker-write-'))
    dbPath = join(dir, 'Team Vault.kdbx')
    writeFileSync(dbPath, buildKdbx4Fixture(fixtureOptions()).bytes)
    brokers = []
  })

  afterEach(() => {
    for (const broker of brokers) broker.dispose()
    resetCredentialVaultForTests()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps writes disabled by default, requires unlock to enable, persists 0600, and resets on path switch / clear / purge', async () => {
    const broker = makeBroker()
    const originalBytes = readFileSync(dbPath)

    // Cannot enable before a database is configured / unlocked.
    expect((await broker.setKdbxWritesEnabled(true))).toMatchObject({ ok: false, code: 'vault_locked' })
    expect((await broker.selectKdbxDatabase(dbPath)).ok).toBe(true)
    expect((await broker.getStateView()).kdbx.writesEnabled).toBe(false)
    expect((await broker.setKdbxWritesEnabled(true))).toMatchObject({ ok: false, code: 'vault_locked' })

    expect((await broker.unlockKdbx({ masterPassword: MASTER })).ok).toBe(true)
    expect((await broker.getStateView()).kdbx.writesEnabled).toBe(false)
    expect(broker.canWriteKdbx()).toBe(false)

    // Write request while disabled: refused before creating any Decision Inbox card.
    const disabled = await broker.requestKdbxWrite({
      mode: 'create',
      title: 'Blocked',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    expect(disabled).toMatchObject({ ok: false, code: 'kdbx_write_disabled' })
    expect(broker.listPendingDecisions()).toEqual([])
    expect(readFileSync(dbPath)).toEqual(originalBytes)
    expect(broker.listAuditLog().some((e) => e.action === 'kdbx_write' && e.errorCode === 'kdbx_write_disabled')).toBe(true)

    // Enable writes: persisted atomically at 0600, survives lock/re-unlock and broker restart.
    expect((await broker.setKdbxWritesEnabled(true)).ok).toBe(true)
    expect(broker.canWriteKdbx()).toBe(true)
    const configPath = join(dir, 'botark-credential-kdbx.json')
    const configText = readFileSync(configPath, 'utf8')
    expect(configText).toContain('"allowWrites": true')
    expect(configText).not.toContain(MASTER)
    expect(configText).not.toContain(CANARY)
    if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600)

    const restarted = makeBroker()
    expect((await restarted.getStateView()).kdbx.writesEnabled).toBe(true)
    expect(restarted.canWriteKdbx()).toBe(false)

    // Switching to a different database resets the per-database opt-in to off.
    const otherPath = join(dir, 'Other.kdbx')
    writeFileSync(otherPath, buildKdbx4Fixture(fixtureOptions()).bytes)
    expect((await broker.selectKdbxDatabase(otherPath)).ok).toBe(true)
    expect((await broker.getStateView()).kdbx.writesEnabled).toBe(false)
    expect((await broker.unlockKdbx({ masterPassword: MASTER })).ok).toBe(true)
    expect(broker.canWriteKdbx()).toBe(false)

    // Factory reset / purge clears the write-enable flag from disk.
    expect((await broker.setKdbxWritesEnabled(true)).ok).toBe(true)
    expect((await broker.purge()).ok).toBe(true)
    expect((await broker.getStateView()).kdbx).toEqual({ configured: false, hasKeyFile: false, writesEnabled: false })
    const afterPurge = makeBroker()
    expect((await afterPurge.getStateView()).kdbx.writesEnabled).toBe(false)
  })

  it('gates each create/update behind Decision Inbox approval with redacted metadata and writes + verifies + backs up on approval', async () => {
    const broker = makeBroker()
    await setupUnlocked(broker, true)
    await broker.updateEntryScope({
      entryId: `kdbx:${ENTRY_UUID}`,
      provider: 'kdbx',
      scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: ['room-1'] }
    })
    const originalBytes = readFileSync(dbPath)

    // 1. Create.
    const pendingCreate = broker.requestKdbxWrite({
      mode: 'create',
      title: 'Registered SaaS',
      username: 'agent@saas.example',
      url: 'https://saas.example.com/login?token=secret-query',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1',
      roomId: 'room-1',
      callerLabel: 'Room · Onboarding'
    })
    const cards = await waitForPending(broker)
    expect(readFileSync(dbPath)).toEqual(originalBytes)
    expect(cards[0]).toMatchObject({
      kind: 'kdbx_write',
      botId: 'bot-1',
      accountId: 'acc-1',
      roomId: 'room-1',
      entryName: 'Registered SaaS',
      username: 'agent@saas.example',
      passwordMasked: CREDENTIAL_PASSWORD_MASK,
      kdbxWrite: {
        mode: 'create',
        databaseFileName: 'Team Vault.kdbx',
        groupPath: 'Root',
        changedFields: ['Title', 'UserName', 'Password', 'URL'],
        passwordChanged: true
      }
    })
    const cardsJson = JSON.stringify(cards)
    expect(cardsJson).not.toContain(CANARY)
    expect(cardsJson).not.toContain(MASTER)
    expect(cardsJson).not.toContain(dir)
    expect(JSON.stringify(await broker.getStateView())).not.toContain(CANARY)

    // Deny first: file stays untouched.
    expect((await broker.decideApproval(cards[0]!.id, 'deny')).ok).toBe(true)
    expect(await pendingCreate).toMatchObject({ ok: false, code: 'approval_denied' })
    expect(readFileSync(dbPath)).toEqual(originalBytes)

    // Request again and approve.
    const approvedCreate = broker.requestKdbxWrite({
      mode: 'create',
      title: 'Registered SaaS',
      username: 'agent@saas.example',
      url: 'https://saas.example.com/login',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    const approveCards = await waitForPending(broker)
    const decisionId = approveCards[0]!.id
    expect((await broker.decideApproval(decisionId, 'allow_once')).ok).toBe(true)
    // Replaying the same approval cannot trigger a second write (single-use nonce + idempotent decide).
    const replay = await broker.decideApproval(decisionId, 'allow_once')
    expect(replay).toMatchObject({ ok: true, alreadyResolved: true })

    const createResult = await approvedCreate
    expect(createResult.ok).toBe(true)
    expect(createResult.mode).toBe('create')
    expect(createResult.entryId).toMatch(/^kdbx:[0-9a-f-]{36}$/)
    expect(createResult.backupFileName).toMatch(/^Team Vault\.kdbx\.botark-backup-/)
    expect(JSON.stringify(createResult)).not.toContain(CANARY)
    expect(listKdbxBackups(dbPath)).toHaveLength(1)
    expect(readFileSync(listKdbxBackups(dbPath)[0]!)).toEqual(originalBytes)

    const passwordsAfterCreate = await readPasswords(dbPath)
    expect(passwordsAfterCreate).toEqual({
      'Existing Portal': EXISTING_SECRET,
      'Registered SaaS': CANARY
    })

    // Newly created entries start fail-closed with an empty scope; the user must grant bot scope before updates.
    expect(
      await broker.requestKdbxWrite({
        mode: 'update',
        entryId: createResult.entryId,
        password: `${CANARY}-UNSCOPED`,
        botId: 'bot-1',
        accountId: 'acc-1',
        roomId: 'room-1'
      })
    ).toMatchObject({ ok: false, code: 'scope_denied' })
    await broker.updateEntryScope({
      entryId: createResult.entryId!,
      provider: 'kdbx',
      scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: ['room-1'] }
    })

    // 2. Update the newly created entry's password (keep username/url).
    const rotated = `${CANARY}-ROTATED`
    const pendingUpdate = broker.requestKdbxWrite({
      mode: 'update',
      entryId: createResult.entryId,
      password: rotated,
      botId: 'bot-1',
      accountId: 'acc-1',
      roomId: 'room-1'
    })
    const updateCards = await waitForPending(broker)
    expect(updateCards[0]).toMatchObject({
      kind: 'kdbx_write',
      entryId: createResult.entryId,
      kdbxWrite: { mode: 'update', changedFields: ['Password'], passwordChanged: true }
    })
    expect(JSON.stringify(updateCards)).not.toContain(rotated)
    expect(JSON.stringify(updateCards)).not.toContain(CANARY)
    await broker.decideApproval(updateCards[0]!.id, 'allow_once')
    expect(await pendingUpdate).toMatchObject({ ok: true, mode: 'update', entryId: createResult.entryId })
    expect((await readPasswords(dbPath))['Registered SaaS']).toBe(rotated)

    // Audit log records denied + verified outcomes with redacted metadata only.
    const audit = broker.listAuditLog(50)
    const writeAudits = audit.filter((e) => e.action === 'kdbx_write')
    expect(writeAudits.map((e) => e.decision)).toEqual(expect.arrayContaining(['denied', 'verified']))
    const auditJson = JSON.stringify(audit)
    expect(auditJson).not.toContain(CANARY)
    expect(auditJson).not.toContain(rotated)
    expect(auditJson).not.toContain(MASTER)
    expect(auditJson).not.toContain(dir)
    const auditDisk = readFileSync(join(dir, 'botark-credential-audit.json'), 'utf8')
    expect(auditDisk).not.toContain(CANARY)
    expect(auditDisk).not.toContain(rotated)
    expect(auditDisk).not.toContain(MASTER)
  })

  it('auto-denies on approval timeout and enforces single-use approval nonces', async () => {
    const broker = makeBroker({ approvalTimeoutMs: 30 })
    await setupUnlocked(broker, true)
    const originalBytes = readFileSync(dbPath)
    const result = await broker.requestKdbxWrite({
      mode: 'create',
      title: 'Too Slow',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    expect(result).toMatchObject({ ok: false, code: 'approval_timeout' })
    expect(readFileSync(dbPath)).toEqual(originalBytes)
    expect(broker.listAuditLog().some((e) => e.action === 'kdbx_write' && e.decision === 'timeout')).toBe(true)

    const coordinator = new CredentialApprovalCoordinator({ timeoutMs: 5_000 })
    const first = coordinator.requestApproval({
      kind: 'kdbx_write',
      nonce: 'nonce-1',
      callerLabel: 'Bot',
      botId: 'b',
      accountId: 'a',
      entryId: '',
      entryName: 'T',
      username: '',
      targetOrigin: '',
      targetDomain: '',
      submit: false,
      kdbxWrite: { mode: 'create', databaseFileName: 'x.kdbx', groupPath: 'Root', changedFields: ['Password'], passwordChanged: true }
    })
    // A second request reusing an active nonce is rejected immediately.
    await expect(
      coordinator.requestApproval({
        kind: 'kdbx_write',
        nonce: 'nonce-1',
        callerLabel: 'Bot',
        botId: 'b',
        accountId: 'a',
        entryId: '',
        entryName: 'T',
        username: '',
        targetOrigin: '',
        targetDomain: '',
        submit: false
      })
    ).resolves.toBe('denied')
    const id = coordinator.list()[0]!.id
    await coordinator.decide(id, 'allow_once')
    await expect(first).resolves.toBe('approved')
    expect(coordinator.consumeApprovedNonce('nonce-1')).toBe(true)
    expect(coordinator.consumeApprovedNonce('nonce-1')).toBe(false)
    expect(coordinator.consumeApprovedNonce('never-approved')).toBe(false)
  })

  it('denies when the vault locks or writes are disabled mid-approval', async () => {
    const broker = makeBroker()
    await setupUnlocked(broker, true)
    const originalBytes = readFileSync(dbPath)

    const pendingLock = broker.requestKdbxWrite({
      mode: 'create',
      title: 'Lock Mid Approval',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    const lockCards = await waitForPending(broker)
    broker.lock('manual')
    expect((await broker.decideApproval(lockCards[0]!.id, 'allow_once')).ok).toBe(false)
    expect(await pendingLock).toMatchObject({ ok: false, code: 'approval_denied' })
    expect(readFileSync(dbPath)).toEqual(originalBytes)

    // Re-unlock (composite key re-derived), re-request, then disable writes mid-approval.
    expect((await broker.unlockKdbx({ masterPassword: MASTER })).ok).toBe(true)
    const pendingDisable = broker.requestKdbxWrite({
      mode: 'create',
      title: 'Disable Mid Approval',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    await waitForPending(broker)
    expect((await broker.setKdbxWritesEnabled(false)).ok).toBe(true)
    expect(await pendingDisable).toMatchObject({ ok: false, code: 'approval_denied' })
    expect(readFileSync(dbPath)).toEqual(originalBytes)
    expect(broker.canWriteKdbx()).toBe(false)
  })

  it('aborts with conflict when the database changes on disk before or during approval', async () => {
    const broker = makeBroker()
    await setupUnlocked(broker, true)
    const externalBytes = buildKdbx4Fixture(
      fixtureOptions({
        entries: [{ uuid: ENTRY_UUID, title: 'Edited Externally', username: 'ext@example.com', password: 'ext', url: 'https://ext.example.com' }]
      })
    ).bytes
    writeFileSync(dbPath, externalBytes)

    const result = await broker.requestKdbxWrite({
      mode: 'create',
      title: 'Should Abort',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    expect(result).toMatchObject({ ok: false, code: 'kdbx_conflict' })
    expect(readFileSync(dbPath)).toEqual(externalBytes)
    expect(broker.listAuditLog().some((e) => e.action === 'kdbx_write' && e.decision === 'conflict')).toBe(true)
  })

  it('rolls back from backup and audits rolled_back when a post-rename failure occurs', async () => {
    const broker = makeBroker({
      kdbxWriteHooks: {
        afterRename: () => {
          throw new Error('simulated crash after rename')
        }
      }
    })
    await setupUnlocked(broker, true)
    const originalBytes = readFileSync(dbPath)
    const pending = broker.requestKdbxWrite({
      mode: 'create',
      title: 'Rollback Me',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    const cards = await waitForPending(broker)
    await broker.decideApproval(cards[0]!.id, 'allow_once')
    expect(await pending).toMatchObject({ ok: false, code: 'kdbx_write_failed' })
    expect(readFileSync(dbPath)).toEqual(originalBytes)
    expect(broker.listAuditLog().some((e) => e.action === 'kdbx_write' && e.decision === 'rolled_back')).toBe(true)
  })

  it('enforces entry scope on updates', async () => {
    const broker = makeBroker()
    await setupUnlocked(broker, true)
    // Existing entry has empty scope (no bots authorized).
    const result = await broker.requestKdbxWrite({
      mode: 'update',
      entryId: `kdbx:${ENTRY_UUID}`,
      password: CANARY,
      botId: 'bot-unauthorized',
      accountId: 'acc-1'
    })
    expect(result).toMatchObject({ ok: false, code: 'scope_denied' })
    expect(broker.listPendingDecisions()).toEqual([])
  })

  it('exposes vault_store_credential to in-app bots only while writes are enabled and never echoes the canary secret', async () => {
    resetCredentialVaultForTests({ userDataDir: dir, keychain: createMemoryKeychain(), approvalTimeoutMs: 5_000 })
    const broker = (await import('./credentialIpc')).getCredentialBroker()
    brokers.push(broker)
    await setupUnlocked(broker, false)

    expect(getCredentialWorkspaceTools().map((t) => t.name)).not.toContain(CREDENTIAL_STORE_CREDENTIAL_TOOL)
    const disabledOut = await runCredentialWorkspaceTool(
      'room-1',
      CREDENTIAL_STORE_CREDENTIAL_TOOL,
      { mode: 'create', title: 'Tool Entry', password: CANARY },
      { botId: 'bot-1', accountId: 'acc-1' },
      'Room · Tool'
    )
    expect(JSON.parse(disabledOut!)).toMatchObject({ ok: false, code: 'kdbx_write_disabled' })
    expect(disabledOut).not.toContain(CANARY)

    expect((await broker.setKdbxWritesEnabled(true)).ok).toBe(true)
    expect(getCredentialWorkspaceTools().map((t) => t.name)).toContain(CREDENTIAL_STORE_CREDENTIAL_TOOL)

    const pendingTool = runCredentialWorkspaceTool(
      'room-1',
      CREDENTIAL_STORE_CREDENTIAL_TOOL,
      {
        mode: 'create',
        title: 'Tool Entry',
        username: 'tool@example.com',
        url: 'https://tool.example.com/login',
        password: CANARY
      },
      { botId: 'bot-1', accountId: 'acc-1' },
      'Room · Tool'
    )
    const cards = await waitForPending(broker)
    expect(JSON.stringify(cards)).not.toContain(CANARY)
    await broker.decideApproval(cards[0]!.id, 'allow_once')
    const toolOut = await pendingTool
    expect(JSON.parse(toolOut!)).toMatchObject({ ok: true, mode: 'create' })
    expect(toolOut).not.toContain(CANARY)
    expect((await readPasswords(dbPath))['Tool Entry']).toBe(CANARY)
  })

  it.each([
    { label: 'NUL', bad: 'Bad\x00Value' },
    { label: 'vertical tab', bad: 'Bad\x0BValue' },
    { label: 'U+FFFE', bad: 'Bad\uFFFEValue' },
    { label: 'U+FFFF', bad: 'Bad\uFFFFValue' },
    { label: 'lone surrogate', bad: 'Bad\uD800Value' }
  ])('rejects XML 1.0 illegal code points ($label) before creating a Decision Inbox card', async ({ bad }) => {
    const broker = makeBroker()
    await setupUnlocked(broker, true)
    const originalBytes = readFileSync(dbPath)

    expect(
      await broker.requestKdbxWrite({
        mode: 'create',
        title: bad,
        password: CANARY,
        botId: 'bot-1',
        accountId: 'acc-1'
      })
    ).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(
      await broker.requestKdbxWrite({
        mode: 'create',
        title: 'Valid',
        username: bad,
        password: CANARY,
        botId: 'bot-1',
        accountId: 'acc-1'
      })
    ).toMatchObject({ ok: false, code: 'invalid_request' })

    expect(broker.listPendingDecisions()).toEqual([])
    expect(readFileSync(dbPath)).toEqual(originalBytes)
    const audit = broker.listAuditLog().filter((e) => e.action === 'kdbx_write')
    expect(audit.every((e) => e.errorCode === 'invalid_request')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(CANARY)
  })

  it('refuses to enable writes for a symlinked .kdbx database path', async () => {
    const linkPath = join(dir, 'Linked Vault.kdbx')
    symlinkSync(dbPath, linkPath)
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(linkPath)).ok).toBe(true)
    expect((await broker.unlockKdbx({ masterPassword: MASTER })).ok).toBe(true)
    expect(await broker.setKdbxWritesEnabled(true)).toMatchObject({ ok: false, code: 'kdbx_conflict' })
    expect((await broker.getStateView()).kdbx.writesEnabled).toBe(false)
    expect(broker.canWriteKdbx()).toBe(false)
    expect(
      await broker.requestKdbxWrite({
        mode: 'create',
        title: 'Via Link',
        password: CANARY,
        botId: 'bot-1',
        accountId: 'acc-1'
      })
    ).toMatchObject({ ok: false, code: 'kdbx_write_disabled' })
    expect(broker.listPendingDecisions()).toEqual([])
  })

  it('shows the real KeePass root group name in Decision Inbox cards', async () => {
    const customRootPath = join(dir, 'CustomRoot.kdbx')
    writeFileSync(
      customRootPath,
      buildKdbx4Fixture(
        fixtureOptions({
          rootXml: ({ fieldXml }) =>
            `<Root><Group><UUID>${Buffer.alloc(16, 1).toString('base64')}</UUID><Name>Personal Vault</Name>` +
            `<Entry><UUID>${Buffer.from(ENTRY_UUID.replace(/-/g, ''), 'hex').toString('base64')}</UUID>` +
            fieldXml('Title', 'Existing Portal') +
            fieldXml('UserName', 'alice@example.com') +
            fieldXml('Password', EXISTING_SECRET, true) +
            '</Entry></Group></Root>'
        })
      ).bytes
    )
    const broker = makeBroker()
    expect((await broker.selectKdbxDatabase(customRootPath)).ok).toBe(true)
    expect((await broker.unlockKdbx({ masterPassword: MASTER })).ok).toBe(true)
    expect((await broker.setKdbxWritesEnabled(true)).ok).toBe(true)

    const pending = broker.requestKdbxWrite({
      mode: 'create',
      title: 'Root Entry',
      password: CANARY,
      botId: 'bot-1',
      accountId: 'acc-1'
    })
    const cards = await waitForPending(broker)
    expect(cards[0]!.kdbxWrite?.groupPath).toBe('Personal Vault')
    await broker.decideApproval(cards[0]!.id, 'deny')
    expect(await pending).toMatchObject({ ok: false, code: 'approval_denied' })
  })

  it('resets allowWrites and requires re-unlock when the key file changes on the same database', async () => {
    const broker = makeBroker()
    await setupUnlocked(broker, true)
    expect(broker.canWriteKdbx()).toBe(true)
    const keyPath = join(dir, 'Team.keyx')
    writeFileSync(keyPath, Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex'))

    expect((await broker.attachKdbxKeyFile(keyPath)).ok).toBe(true)
    const state = await broker.getStateView()
    expect(state.lockState).toBe('locked')
    expect(state.kdbx.writesEnabled).toBe(false)
    expect(broker.canWriteKdbx()).toBe(false)
    expect(readFileSync(join(dir, 'botark-credential-kdbx.json'), 'utf8')).not.toContain('"allowWrites": true')
    // Old composite key was wiped with the session: unlocking without the new key file now fails.
    expect(await broker.unlockKdbx({ masterPassword: MASTER })).toMatchObject({ ok: false, code: 'invalid_master_password' })
  })
})
