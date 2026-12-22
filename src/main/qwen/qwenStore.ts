import { randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app } from 'electron'
import {
  QWEN_MODEL, QWEN_MODELS, type QwenConfig, type QwenDraft, type QwenMessage,
  type QwenModel, type QwenRegion, type QwenSession
} from '@shared/qwen'
import { createMutex } from '@shared/proxyPool'
import { deleteVaultSecret, getVaultSecret, listVaultKeys, setVaultSecret } from '../securityVault'

const prefix = 'internal.qwen.'
const withConfigLock = createMutex()
type Credentials = QwenConfig & { apiKey: string }
export const fallbackModels: QwenModel[] = QWEN_MODELS.map((model) => ({ ...model }))

function vaultKey(accountId: string) {
  if (typeof accountId !== 'string' || !/^[\w-]{1,100}$/.test(accountId)) throw new Error('Invalid Qwen account ID')
  return prefix + accountId
}

export function listAccounts() {
  return listVaultKeys(prefix).map((key) => key.slice(prefix.length))
}

export async function credentials(accountId: string): Promise<Credentials | null> {
  const key = vaultKey(accountId)
  const value = await getVaultSecret(key)
  if (!value && listVaultKeys(key).includes(key)) throw new Error('无法解密 Qwen 凭据')
  return value ? JSON.parse(value) : null
}

export function publicConfig({ apiKey: _secret, ...config }: Credentials): QwenConfig {
  return config
}

function asRegion(value: unknown): QwenRegion {
  if (value === 'intl' || value === 'cn') return value
  throw new Error('Qwen region must be cn or intl')
}

export function resolveDraft(current: Credentials | null, draft: QwenDraft = {}): Credentials {
  if ('baseUrl' in draft) throw new Error('Qwen does not accept a custom API address')
  const region = asRegion(draft.region ?? current?.region ?? 'cn')
  const apiKey = draft.apiKey?.trim() || current?.apiKey
  if (apiKey && /[^!-~]/.test(apiKey)) throw new Error('Invalid Qwen API key format')
  if (!apiKey || (current && region !== current.region && !draft.apiKey?.trim())) {
    throw new Error('请为此 Qwen 区域输入 API Key')
  }
  const model = draft.model ?? current?.model ?? QWEN_MODEL
  if (!/^[\w.-]+$/.test(model) || model === '.' || model === '..') throw new Error('Invalid Qwen model')
  if (!fallbackModels.some((item) => item.id === model) && !(current?.models ?? []).some((item) => item.id === model)) {
    throw new Error('所选 Qwen 模型不可用')
  }
  const temperature = draft.temperature ?? current?.temperature
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error('Qwen temperature must be between 0 and 2')
  }
  return {
    region,
    apiKey,
    model,
    temperature,
    systemInstruction: draft.systemInstruction ?? current?.systemInstruction ?? '',
    models: current?.models ?? fallbackModels
  }
}

export function configure(accountId: string, draft: QwenDraft, verify?: (config: Credentials) => Promise<QwenModel[]>) {
  return withConfigLock(async () => {
    const config = resolveDraft(await credentials(accountId), draft)
    if (verify && (draft.apiKey || draft.region !== undefined)) {
      config.models = await verify(config)
      if (!config.models.some((model) => model.id === config.model)) throw new Error('所选 Qwen 模型不可用')
    }
    await setVaultSecret(vaultKey(accountId), JSON.stringify(config))
    return publicConfig(config)
  })
}

export function clearAuth(accountId: string) {
  return withConfigLock(async () => {
    const keys = accountId === '*' ? listVaultKeys(prefix) : [vaultKey(accountId)]
    for (const key of keys) await deleteVaultSecret(key)
    return { signedIn: false as const }
  })
}

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
}

let database: DatabaseSync | undefined
function historyDb() {
  if (!database) {
    const path = join(app.getPath('userData'), 'qwen-sessions.sqlite')
    const db = new DatabaseSync(path)
    try {
      if (process.platform !== 'win32') chmodSync(path, 0o600)
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, account TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL, usage TEXT
        );
        CREATE INDEX IF NOT EXISTS sessions_by_account ON sessions(account, updated);
        CREATE TABLE IF NOT EXISTS messages (
          session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, message TEXT NOT NULL, content TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_by_session ON messages(session);
      `)
      database = db
    } catch (error) {
      db.close()
      throw error
    }
  }
  return database
}

export function closeHistory() {
  database?.close()
  database = undefined
}

export function createSession(accountId: string, title = 'Qwen'): QwenSession {
  vaultKey(accountId)
  const session = { id: randomUUID(), title, updatedAt: Date.now() }
  historyDb().prepare('INSERT INTO sessions(id, account, title, updated) VALUES(?, ?, ?, ?)')
    .run(session.id, accountId, title, session.updatedAt)
  return session
}

export function listSessions(accountId: string): QwenSession[] {
  return historyDb().prepare('SELECT id, title, updated, usage FROM sessions WHERE account = ? ORDER BY updated DESC, rowid DESC')
    .all(accountId).map((row) => ({
      id: String(row.id), title: String(row.title), updatedAt: Number(row.updated),
      ...(row.usage ? { usage: JSON.parse(String(row.usage)) } : {})
    }))
}

function requireSession(accountId: string, sessionId: string) {
  if (!historyDb().prepare('SELECT 1 FROM sessions WHERE account = ? AND id = ?').get(accountId, sessionId)) {
    throw new Error('Qwen session not found')
  }
}

export function getHistory(accountId: string, sessionId: string): QwenMessage[] {
  requireSession(accountId, sessionId)
  return historyDb().prepare('SELECT message FROM messages WHERE session = ? ORDER BY rowid').all(sessionId)
    .map((row) => JSON.parse(String(row.message)))
}

export function getContents(accountId: string, sessionId: string): ChatTurn[] {
  requireSession(accountId, sessionId)
  return historyDb().prepare('SELECT content FROM messages WHERE session = ? ORDER BY rowid').all(sessionId)
    .map((row) => JSON.parse(String(row.content)))
}

export function renameSession(accountId: string, sessionId: string, title: string) {
  if (!title.trim()) throw new Error('Qwen session title required')
  requireSession(accountId, sessionId)
  historyDb().prepare('UPDATE sessions SET title = ? WHERE account = ? AND id = ?').run(title.trim(), accountId, sessionId)
}

export function clearHistory(accountId: string) {
  if (accountId === '*') historyDb().exec('DELETE FROM sessions')
  else historyDb().prepare('DELETE FROM sessions WHERE account = ?').run(accountId)
}

export function deleteSession(accountId: string, sessionId: string) {
  historyDb().prepare('DELETE FROM sessions WHERE account = ? AND id = ?').run(accountId, sessionId)
}

export function appendTurn(accountId: string, sessionId: string, turn: { message: QwenMessage; content: ChatTurn }[]) {
  requireSession(accountId, sessionId)
  const db = historyDb()
  db.exec('BEGIN')
  try {
    const insert = db.prepare('INSERT INTO messages(session, message, content) VALUES(?, ?, ?)')
    for (const { message, content } of turn) insert.run(sessionId, JSON.stringify(message), JSON.stringify(content))
    db.prepare('UPDATE sessions SET updated = ?, usage = ? WHERE id = ?')
      .run(Date.now(), JSON.stringify(turn.at(-1)?.message.usage ?? null), sessionId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
