import { session as electronSession, type Cookie } from 'electron'
import { createMutex } from '@shared/proxyPool'
import {
  googleCookieIdentity,
  isGoogleCookieDomainForOrigins,
  parseGoogleCookieCredentials,
  toStoredGoogleCookieDetails
} from '../googleCookieImport'
import { parseGoogleAuthUser } from '../googleFirstPartyAuth'
import { partitionForAccount } from '../webContentsViewManager'
import {
  GEMINI_WEB_AUTH_USER_HOST,
  invalidateGeminiWebBootstrap,
  probeGeminiWebSession
} from './geminiWebClient'
import { logGeminiWebAuthDiagnostic, summarizeGeminiWebCookies } from './geminiWebDiagnostics'
import {
  GEMINI_WEB_COOKIE_ORIGINS,
  GEMINI_WEB_ORIGIN,
  geminiWebAuthUserFromUrl,
  type GeminiWebUserProfile
} from './geminiWebProtocol'

const invalidInput = '请粘贴 Gemini 网页版的 Cookie 请求标头、Copy as cURL 命令或 Cookie JSON。'

export class GeminiWebCredentialError extends Error {}

export function geminiWebCookieHostDefaults(name: string): { host: string; hostOnly?: boolean } {
  // Since Google's 2026-11 cookie contract, gemini.google.com requires its own
  // host-only OSID cookie; scoping OSID to .google.com sends Gemini's OSID to
  // accounts.google.com / www.google.com and can leave Gemini without a valid OSID.
  if (name === 'OSID' || name === '__Secure-OSID') return { host: 'gemini.google.com', hostOnly: true }
  if (name === 'LSID' || name === '__Host-1PLSID' || name === '__Host-3PLSID' || name === '__Host-GAPS' || name === 'ACCOUNT_CHOOSER') {
    return { host: 'accounts.google.com', hostOnly: name.startsWith('__Host-') }
  }
  return { host: 'google.com', hostOnly: false }
}

export function parseGeminiWebCredentials(
  rawInput: string,
  now = Date.now() / 1000
): { cookies: ReturnType<typeof parseGoogleCookieCredentials>['cookies']; authUser?: string } {
  return parseGoogleCookieCredentials(rawInput, {
    targetOrigin: GEMINI_WEB_ORIGIN,
    cookieOrigins: GEMINI_WEB_COOKIE_ORIGINS,
    invalidInputMessage: invalidInput,
    wrongOriginMessage: '请从 gemini.google.com 或其 Google 请求复制 cURL。',
    missingSigningCookieMessage: '缺少有效的 Google 登录 Cookie（SAPISID、__Secure-1PAPISID 或 __Secure-3PAPISID）。请从已登录的 gemini.google.com 请求重新复制。',
    authUserFromUrl: geminiWebAuthUserFromUrl,
    parseAuthUserHeader: parseGoogleAuthUser,
    cookieHostDefaults: geminiWebCookieHostDefaults,
    onError: (message) => new GeminiWebCredentialError(message)
  }, now)
}

const credentialLocks = new Map<string, { run: ReturnType<typeof createMutex>; pending: number }>()

export function withGeminiWebCredentials<T>(accountId: string, fn: () => Promise<T> | T): Promise<T> {
  let lock = credentialLocks.get(accountId)
  if (!lock) {
    lock = { run: createMutex(), pending: 0 }
    credentialLocks.set(accountId, lock)
  }
  const current = lock
  current.pending++
  return current.run(async () => {
    try {
      return await fn()
    } finally {
      if (--current.pending === 0) credentialLocks.delete(accountId)
    }
  })
}

/** Runs with the account's credential lock held. */
export async function importGeminiWebCredentials(accountId: string, rawInput: string): Promise<GeminiWebUserProfile> {
  let imported: ReturnType<typeof parseGeminiWebCredentials>
  try {
    imported = parseGeminiWebCredentials(rawInput)
  } catch (error) {
    logGeminiWebAuthDiagnostic({
      stage: 'import-verify',
      outcome: 'invalid-input',
      cookiePresence: summarizeGeminiWebCookies([])
    })
    throw error
  }
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const snapshot = async () => (await ses.cookies.get({}))
    .filter((cookie): cookie is Cookie & { domain: string } => {
      const host = cookie.domain?.replace(/^\./, '')
      return Boolean(host && (host === GEMINI_WEB_AUTH_USER_HOST || isGoogleCookieDomainForOrigins(host, GEMINI_WEB_COOKIE_ORIGINS)))
    })
    .map(toStoredGoogleCookieDetails)
  const before = await snapshot().catch(() => {
    throw new GeminiWebCredentialError('无法读取当前的 Google 会话，请重试。')
  })
  try {
    for (const cookie of before) await ses.cookies.set({ ...cookie, expirationDate: 1 })
    for (const cookie of imported.cookies) await ses.cookies.set(cookie)
    invalidateGeminiWebBootstrap(accountId)
    const probe = await probeGeminiWebSession(accountId, imported.authUser, 'import-verify')
    if (!probe.signedIn) {
      const failure = probe.reason === 'network'
        ? probe.message
        : probe.message + ' 请从已登录的 gemini.google.com 请求重新复制。'
      throw new GeminiWebCredentialError(failure)
    }
    await ses.cookies.flushStore()
    return probe.profile
  } catch (error) {
    invalidateGeminiWebBootstrap(accountId)
    let restoreFailed = false
    const restore = (details: typeof before[number]) => ses.cookies.set(details).catch(() => { restoreFailed = true })
    try {
      const current = await snapshot()
      const originalKeys = new Set(before.map(googleCookieIdentity))
      for (const cookie of current) {
        if (!originalKeys.has(googleCookieIdentity(cookie))) await restore({ ...cookie, expirationDate: 1 })
      }
    } catch {
      restoreFailed = true
    }
    for (const cookie of before) await restore(cookie)
    await ses.cookies.flushStore().catch(() => { restoreFailed = true })
    if (restoreFailed) throw new GeminiWebCredentialError('导入失败，且无法完整恢复之前的 Google Cookie。请重新登录 Gemini 网页版。')
    if (error instanceof GeminiWebCredentialError) throw error
    throw new GeminiWebCredentialError('无法写入 Gemini 网页版的 Google Cookie，请重新复制后重试。')
  }
}
