import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  CREDENTIAL_VAULT_CHANNEL,
  CREDENTIAL_VAULT_DECISIONS_CHANGED_CHANNEL,
  CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL,
  type CredentialOpenWebSessionEvent,
  type CredentialVaultBridge,
  type CredentialVaultRequest,
  type CredentialVaultStateView
} from '@shared/credentialVault'
import type { WorkspaceTool } from '@shared/workspace'
import { resolveAutofillWebContents } from '../webViewIpc'
import { CredentialBroker, type CredentialBrokerOptions } from './credentialBroker'

export const CREDENTIAL_LIST_ENTRIES_TOOL = 'vault_list_entries'
export const CREDENTIAL_AUTOFILL_TOOL = 'vault_autofill'
export const CREDENTIAL_STORE_CREDENTIAL_TOOL = 'vault_store_credential'

const CREDENTIAL_WORKSPACE_TOOLS: readonly WorkspaceTool[] = [
  {
    name: CREDENTIAL_LIST_ENTRIES_TOOL,
    description:
      'List metadata (id, name, domains, username) of BotArk credential vault entries shared with this bot/room. ' +
      'Passwords and TOTP secrets are never returned.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: CREDENTIAL_AUTOFILL_TOOL,
    description:
      'Request human-approved autofill of a BotArk credential vault entry into the bot\'s isolated web session. ' +
      'Requires entry_id from vault_list_entries and an HTTPS url matching the entry\'s allowed domain. ' +
      'A person must approve in Decision Inbox. Returns fill status only, never the password.',
    inputSchema: {
      type: 'object',
      properties: {
        entry_id: { type: 'string', description: 'The id of an entry returned by vault_list_entries.' },
        url: { type: 'string', description: 'The HTTPS login URL on an allowed domain for the entry.' },
        bot_id: { type: 'string', description: 'Target BotArk bot ID (optional inside a room turn).' },
        account_id: { type: 'string', description: 'Target BotArk account ID (optional inside a room turn).' },
        submit: { type: 'boolean', description: 'Submit the login form after filling (default false).' }
      },
      required: ['entry_id', 'url'],
      additionalProperties: false
    }
  }
]

const CREDENTIAL_STORE_WORKSPACE_TOOL: WorkspaceTool = {
  name: CREDENTIAL_STORE_CREDENTIAL_TOOL,
  description:
    'Request human-approved storage of a login credential into the user\'s unlocked local KeePass .kdbx database ' +
    '(only available when the user enabled approved writes for that database). Use mode="create" to add a new entry ' +
    'or mode="update" with entry_id from vault_list_entries to update one. A person must approve every write in ' +
    'Decision Inbox; BotArk backs up, verifies, and writes the file atomically. Returns status and entry id only, never the password.',
  inputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['create', 'update'], description: '"create" adds a new entry; "update" modifies an existing entry.' },
      entry_id: { type: 'string', description: 'Required for mode="update": the kdbx:<uuid> id from vault_list_entries.' },
      group: { type: 'string', description: 'Optional existing KeePass group path relative to the root group (e.g. "Accounts/Web").' },
      title: { type: 'string', description: 'Entry title (required for mode="create").' },
      username: { type: 'string', description: 'Login username or email.' },
      url: { type: 'string', description: 'HTTPS login URL for the account.' },
      password: {
        type: 'string',
        description: 'Write-only new password. Required for mode="create"; omit on mode="update" to keep the current password. Never echoed back.'
      },
      bot_id: { type: 'string', description: 'Target BotArk bot ID (optional inside a room turn).' },
      account_id: { type: 'string', description: 'Target BotArk account ID (optional inside a room turn).' }
    },
    required: ['mode'],
    additionalProperties: false
  }
}

let broker: CredentialBroker | undefined
let registered = false
let testOverrides: Partial<CredentialBrokerOptions> | undefined
let currentOwner: (() => BrowserWindow | null) | null = null

function broadcast(channel: string, payload?: unknown): void {
  for (const win of BrowserWindow?.getAllWindows?.() ?? []) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      if (payload === undefined) win.webContents.send(channel)
      else win.webContents.send(channel, payload)
    } catch {
      /* renderer may be reloading */
    }
  }
}

function notifyDecisionsChanged(): void {
  broadcast(CREDENTIAL_VAULT_DECISIONS_CHANGED_CHANNEL)
}

function notifyOpenWebSession(event: CredentialOpenWebSessionEvent): void {
  const win = currentOwner?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try {
    win.webContents.send(CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL, event)
  } catch {
    /* renderer may be reloading */
  }
}

export function getCredentialBroker(): CredentialBroker {
  if (!broker) {
    broker = new CredentialBroker({
      ...testOverrides,
      resolveTarget:
        testOverrides?.resolveTarget ??
        (async ({ botId, accountId, url }) => resolveAutofillWebContents(botId, accountId, url)),
      onDecisionsChanged: notifyDecisionsChanged,
      onStateChanged: notifyDecisionsChanged,
      onOpenWebSession: notifyOpenWebSession
    })
  }
  return broker
}

export function disposeCredentialBroker(): void {
  broker?.dispose()
}

export function resetCredentialVaultForTests(overrides?: Partial<CredentialBrokerOptions>): void {
  broker?.dispose()
  broker = undefined
  testOverrides = overrides
  registered = false
  ipcMain?.removeHandler?.(CREDENTIAL_VAULT_CHANNEL)
}

export function getCredentialWorkspaceTools(): WorkspaceTool[] {
  const active = getCredentialBroker()
  const tools = active.hasConfiguredEntries() ? CREDENTIAL_WORKSPACE_TOOLS.map((tool) => ({ ...tool })) : []
  // Advertised only while a KeePass database is unlocked with the per-database write opt-in enabled.
  if (active.canWriteKdbx()) tools.push({ ...CREDENTIAL_STORE_WORKSPACE_TOOL })
  return tools
}

function optionalString(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

/**
 * Handles non-plaintext credential tools for BotArk collaboration rooms ([TOOL]) and
 * the loopback workspace MCP server. Never returns secret material to callers.
 */
export async function runCredentialWorkspaceTool(
  scopeId: string,
  tool: string,
  args: Record<string, unknown>,
  caller: { botId?: string; accountId?: string } | undefined,
  recipient: string
): Promise<string | undefined> {
  if (
    tool !== CREDENTIAL_LIST_ENTRIES_TOOL &&
    tool !== CREDENTIAL_AUTOFILL_TOOL &&
    tool !== CREDENTIAL_STORE_CREDENTIAL_TOOL
  ) {
    return undefined
  }
  const active = getCredentialBroker()
  const roomId = scopeId && scopeId !== '__global__' ? scopeId : undefined
  if (tool === CREDENTIAL_LIST_ENTRIES_TOOL) {
    const result = active.listScopedEntriesForCaller({
      ...(caller?.botId ? { botId: caller.botId } : {}),
      ...(caller?.accountId ? { accountId: caller.accountId } : {}),
      ...(roomId ? { roomId } : {})
    })
    return JSON.stringify({
      locked: result.locked,
      entries: result.entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        username: entry.username,
        domains: entry.domains,
        matchMode: entry.matchMode,
        ...(entry.loginUrl ? { loginUrl: entry.loginUrl } : {})
      }))
    })
  }
  if (tool === CREDENTIAL_STORE_CREDENTIAL_TOOL) {
    const botId = caller?.botId ?? optionalString(args['bot_id']) ?? ''
    const accountId = caller?.accountId ?? optionalString(args['account_id']) ?? ''
    if (!botId || !accountId) {
      return JSON.stringify({
        ok: false,
        code: 'scope_denied',
        message: 'KeePass writes require a target BotArk bot and account.'
      })
    }
    const rawMode = args['mode']
    if (rawMode !== 'create' && rawMode !== 'update') {
      return JSON.stringify({
        ok: false,
        code: 'invalid_request',
        message: 'KeePass write mode must be "create" or "update".'
      })
    }
    // Write-only secret: read raw (never trimmed) and scrubbed from any error before returning.
    const rawPassword = typeof args['password'] === 'string' ? args['password'] : undefined
    try {
      const result = await active.requestKdbxWrite({
        mode: rawMode,
        ...(optionalString(args['entry_id']) ? { entryId: optionalString(args['entry_id'])! } : {}),
        ...(optionalString(args['group']) ? { groupPath: optionalString(args['group'])! } : {}),
        ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
        ...(typeof args['username'] === 'string' ? { username: args['username'] } : {}),
        ...(typeof args['url'] === 'string' ? { url: args['url'] } : {}),
        ...(rawPassword !== undefined ? { password: rawPassword } : {}),
        botId,
        accountId,
        ...(roomId ? { roomId } : {}),
        callerLabel: recipient
      })
      return JSON.stringify(result)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'KeePass write failed'
      return JSON.stringify({
        ok: false,
        code: 'kdbx_write_failed',
        message: scrubSecrets(message, rawPassword ? [rawPassword] : [])
      })
    }
  }
  const entryId = optionalString(args['entry_id']) ?? ''
  const url = optionalString(args['url']) ?? ''
  const botId = caller?.botId ?? optionalString(args['bot_id']) ?? ''
  const accountId = caller?.accountId ?? optionalString(args['account_id']) ?? ''
  if (!botId || !accountId) {
    return JSON.stringify({
      ok: false,
      code: 'scope_denied',
      message: 'Credential autofill requires a target BotArk bot and account.'
    })
  }
  const result = await active.requestAutofill({
    entryId,
    url,
    botId,
    accountId,
    ...(roomId ? { roomId } : {}),
    callerLabel: recipient,
    submit: args['submit'] === true
  })
  return JSON.stringify(result)
}

function collectSecretsFromRequest(request: CredentialVaultRequest): string[] {
  const secrets: string[] = []
  if (request.op === 'setupLocal' || request.op === 'unlockBitwarden') {
    if (request.masterPassword) secrets.push(request.masterPassword)
  } else if ((request.op === 'unlockLocal' || request.op === 'unlockKdbx') && request.masterPassword) {
    secrets.push(request.masterPassword)
  } else if (request.op === 'configureBitwarden' && request.clientSecret) {
    secrets.push(request.clientSecret)
  } else if (request.op === 'upsertLocalEntry' && request.entry.password) {
    secrets.push(request.entry.password)
  } else if (request.op === 'requestKdbxWrite' && request.request?.password) {
    secrets.push(request.request.password)
  }
  return secrets.filter((s) => s.length > 0)
}

function scrubSecrets(message: string, secrets: readonly string[]): string {
  let out = message
  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED]')
  }
  return out.slice(0, 300)
}

async function pickLocalFileInMain(win: BrowserWindow, kind: 'database' | 'keyFile'): Promise<string | undefined> {
  const result = await dialog.showOpenDialog(win, {
    title: kind === 'database' ? 'Choose KeePass .kdbx database' : 'Choose KeePass key file',
    properties: ['openFile'],
    filters:
      kind === 'database'
        ? [{ name: 'KeePass Database', extensions: ['kdbx'] }]
        : [
            { name: 'KeePass Key File', extensions: ['key', 'keyx', 'xml'] },
            { name: 'All Files', extensions: ['*'] }
          ]
  })
  if (result.canceled || !result.filePaths[0]) return undefined
  return result.filePaths[0]
}

async function dispatchRequest(request: CredentialVaultRequest, win: BrowserWindow): Promise<CredentialVaultStateView> {
  if (!request || typeof request !== 'object' || typeof request.op !== 'string') {
    throw new Error('Invalid credential vault request')
  }
  const active = getCredentialBroker()
  const state = async () => active.getStateView()
  switch (request.op) {
    case 'getState':
      return state()
    case 'setupLocal': {
      const operationResult = await active.setupLocal(request.masterPassword, {
        ...(request.idleTimeoutMinutes !== undefined ? { idleTimeoutMinutes: request.idleTimeoutMinutes } : {}),
        ...(request.enableKeychainUnlock !== undefined ? { enableKeychainUnlock: request.enableKeychainUnlock } : {})
      })
      return { ...(await state()), operationResult }
    }
    case 'unlockLocal': {
      const operationResult = await active.unlockLocal({
        ...(request.masterPassword !== undefined ? { masterPassword: request.masterPassword } : {}),
        ...(request.useKeychain !== undefined ? { useKeychain: request.useKeychain } : {})
      })
      return { ...(await state()), operationResult }
    }
    case 'configureBitwarden': {
      const operationResult = await active.configureBitwarden({
        serverUrl: request.serverUrl,
        email: request.email,
        clientId: request.clientId,
        clientSecret: request.clientSecret
      })
      return { ...(await state()), operationResult }
    }
    case 'clearBitwarden': {
      const operationResult = await active.clearBitwarden()
      return { ...(await state()), operationResult }
    }
    case 'unlockBitwarden': {
      const operationResult = await active.unlockBitwarden(request.masterPassword)
      return { ...(await state()), operationResult }
    }
    case 'selectKdbxFile': {
      const picked = await pickLocalFileInMain(win, 'database')
      if (!picked) return state()
      const operationResult = await active.selectKdbxDatabase(picked)
      return { ...(await state()), operationResult }
    }
    case 'selectKdbxKeyFile': {
      const picked = await pickLocalFileInMain(win, 'keyFile')
      if (!picked) return state()
      const operationResult = await active.attachKdbxKeyFile(picked)
      return { ...(await state()), operationResult }
    }
    case 'configureKdbx': {
      const operationResult = await active.configureKdbx({
        databasePath: request.databasePath,
        ...(request.keyFilePath !== undefined ? { keyFilePath: request.keyFilePath } : {})
      })
      return { ...(await state()), operationResult }
    }
    case 'clearKdbx': {
      const operationResult = await active.clearKdbx()
      return { ...(await state()), operationResult }
    }
    case 'unlockKdbx': {
      const operationResult = await active.unlockKdbx({
        ...(request.masterPassword !== undefined ? { masterPassword: request.masterPassword } : {})
      })
      return { ...(await state()), operationResult }
    }
    case 'setKdbxWritesEnabled': {
      const operationResult = await active.setKdbxWritesEnabled(request.enabled === true)
      return { ...(await state()), operationResult }
    }
    case 'requestKdbxWrite': {
      const kdbxWriteResult = await active.requestKdbxWrite(request.request)
      return { ...(await state()), kdbxWriteResult }
    }
    case 'lock':
      active.lock('manual')
      return { ...(await state()), operationResult: { ok: true } }
    case 'purge': {
      const operationResult = await active.purge()
      return { ...(await state()), operationResult }
    }
    case 'setIdleTimeout': {
      const operationResult = await active.setIdleTimeout(request.idleTimeoutMinutes)
      return { ...(await state()), operationResult }
    }
    case 'setKeychainUnlock': {
      const operationResult = await active.setKeychainUnlock(request.enabled)
      return { ...(await state()), operationResult }
    }
    case 'upsertLocalEntry': {
      const operationResult = await active.upsertLocalEntry(request.entry)
      return { ...(await state()), operationResult }
    }
    case 'deleteLocalEntry': {
      const operationResult = await active.deleteLocalEntry(request.entryId)
      return { ...(await state()), operationResult }
    }
    case 'updateEntryScope': {
      const operationResult = await active.updateEntryScope(request.update)
      return { ...(await state()), operationResult }
    }
    case 'requestAutofill': {
      const autofillResult = await active.requestAutofill(request.request)
      return { ...(await state()), autofillResult }
    }
    case 'listAuditLog':
      return { ...(await state()), auditLog: active.listAuditLog(50) }
    case 'clearAuditLog':
      active.clearAuditLog()
      return { ...(await state()), auditLog: [] }
    case 'listPendingDecisions':
      return { ...(await state()), decisions: active.listPendingDecisions() }
    case 'decideApproval': {
      const decisionResult = await active.decideApproval(request.decisionId, request.optionId)
      return { ...(await state()), decisionResult }
    }
    default:
      throw new Error('Unknown credential vault operation')
  }
}

export function registerCredentialVaultIpc(owner: () => BrowserWindow | null): void {
  currentOwner = owner
  if (registered) return
  registered = true
  ipcMain.handle(
    CREDENTIAL_VAULT_CHANNEL,
    async (event, request: CredentialVaultRequest): Promise<CredentialVaultStateView> => {
      const win = owner()
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        throw new Error('Desktop window required')
      }
      const secrets = collectSecretsFromRequest(request)
      try {
        return await dispatchRequest(request, win)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Credential vault request failed'
        throw new Error(scrubSecrets(message, secrets))
      }
    }
  )
}

export type CredentialVaultRequestFn = CredentialVaultBridge['request']
