import { nativeDisplayCopy } from '../nativeDisplayCopy'
/**
 * Interactive Gemini Web login via BrowserWindow + isolated persist partition.
 *
 * Opens https://gemini.google.com/app (redirects to Google Sign-In when signed out).
 * Success is verified via BardChatUi bootstrap (`SNlM0e` session token).
 * Never prints cookie or auth-header values.
 */

import { BrowserWindow, session as electronSession, shell, type WebContents } from 'electron'
import { getAppWindowIcon } from '../appIcon'
import { isGoogleSessionCookie, isGoogleSigningCookie } from '../googleFirstPartyAuth'
import {
  attachGoogleOAuthWebContentsGuard,
  buildGoogleFallbackBannerScript,
  buildGoogleFirefoxCompatUa,
  cleanChromeUserAgentForGoogle,
  GOOGLE_BLOCK_CHECK_SCRIPT,
  installGoogleOAuthHeaderGuard,
  isGoogleAuthHostUrl,
  isGoogleBlockedOrPasskeyText,
  isGoogleFirefoxCompatMode,
  setGoogleFirefoxCompatMode
} from '../googleOAuthUaGuard'
import { applyProxyToPartition } from '../muse/accountProxy'
import { partitionForAccount } from '../webContentsViewManager'
import { listGeminiWebCookieNames, probeGeminiWebSession } from './geminiWebClient'
import { withGeminiWebCredentials } from './geminiWebCredentials'
import {
  GEMINI_WEB_APP_URL,
  GEMINI_WEB_ORIGIN,
  geminiWebAuthUserFromUrl,
  isAllowedGeminiWebUrl,
  isGeminiWebAppUrl,
  type GeminiWebUserProfile
} from './geminiWebProtocol'

const loginWindows = new Map<string, BrowserWindow>()
const loginAttempts = new Map<string, symbol>()

export type GeminiWebLoginSuccess = {
  accountId: string
  signedIn: true
  handle?: string
  displayName: string
  planDisplayName?: string
  sessionCookieNames: string[]
}

export type GeminiWebLoginEvent =
  | GeminiWebLoginSuccess
  | { accountId: string; signedIn: false; windowClosed?: boolean }

export type GeminiWebLoginListener = (event: GeminiWebLoginEvent) => void

let loginListener: GeminiWebLoginListener | undefined

export function onGeminiWebLoginEvent(listener: GeminiWebLoginListener): () => void {
  loginListener = listener
  return () => {
    if (loginListener === listener) loginListener = undefined
  }
}

function emit(event: GeminiWebLoginEvent): void {
  try {
    loginListener?.(event)
  } catch (error) {
    console.error('[gemini-web] login listener failed', error)
  }
}

function isAuthTriggerCookie(name: string): boolean {
  return isGoogleSigningCookie(name) || isGoogleSessionCookie(name) ||
    name === 'OSID' || name === '__Secure-OSID' || name === '__Secure-1PSIDTS'
}

function signedInEvent(accountId: string, profile: GeminiWebUserProfile, sessionCookieNames: string[]): GeminiWebLoginSuccess {
  return {
    accountId,
    signedIn: true,
    handle: profile.email,
    displayName: profile.displayName || profile.email?.split('@')[0] || 'Gemini Web',
    planDisplayName: profile.planDisplayName,
    sessionCookieNames
  }
}

export async function completeGeminiWebCredentialImport(
  accountId: string,
  profile: GeminiWebUserProfile
): Promise<GeminiWebLoginSuccess> {
  const cookieNames = await listGeminiWebCookieNames(accountId).catch(() => [])
  closeGeminiWebLoginWindow(accountId)
  const event = signedInEvent(accountId, profile, cookieNames)
  emit(event)
  return event
}

export async function openGeminiWebLoginWindow(accountId: string, parent?: BrowserWindow): Promise<void> {
  const existing = loginWindows.get(accountId)
  if (existing && !existing.isDestroyed()) {
    existing.show()
    existing.focus()
    return
  }

  const attempt = Symbol()
  loginAttempts.set(accountId, attempt)
  const ownsAttempt = () => loginAttempts.get(accountId) === attempt
  const finishAttempt = () => { if (ownsAttempt()) loginAttempts.delete(accountId) }
  try {
    await applyProxyToPartition(accountId)
  } catch (error) {
    finishAttempt()
    throw error
  }
  if (!ownsAttempt()) return

  const partition = partitionForAccount(accountId)
  const ses = electronSession.fromPartition(partition)
  const cleanUa = cleanChromeUserAgentForGoogle(ses.getUserAgent())
  setGoogleFirefoxCompatMode(ses, false)
  installGoogleOAuthHeaderGuard(ses)

  const already = await withGeminiWebCredentials(accountId, () => probeGeminiWebSession(accountId, undefined, 'open-login'))
  if (!ownsAttempt()) return
  if (already.signedIn) {
    const cookieNames = await listGeminiWebCookieNames(accountId)
    if (!ownsAttempt()) return
    finishAttempt()
    emit(signedInEvent(accountId, already.profile, cookieNames))
    return
  }

  const windowIcon = getAppWindowIcon()
  const win = new BrowserWindow({
    width: 1080,
    height: 780,
    minWidth: 720,
    minHeight: 560,
    title: nativeDisplayCopy("使用 Google 账号登录 Gemini 网页版", "Sign in to Gemini Web"),
    backgroundColor: '#1f1f1f',
    autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  win.webContents.setUserAgent(cleanUa)
  loginWindows.set(accountId, win)

  const childPopups = new Set<BrowserWindow>()
  const closeChildPopups = () => {
    for (const child of childPopups) {
      try {
        if (!child.isDestroyed()) child.close()
      } catch {
        /* ignore */
      }
    }
    childPopups.clear()
  }

  const attachNavigationGuards = (wc: WebContents, parentForChild: BrowserWindow) => {
    attachGoogleOAuthWebContentsGuard(wc, ses, { allowGlobalCleanUa: true })

    const clearGoogleRejectionCookies = async (): Promise<void> => {
      if (typeof ses.cookies?.remove !== 'function') return
      const urls = ['https://accounts.google.com/', 'https://accounts.youtube.com/']
      const names = ['__Host-GAPS', 'GAPS', 'OTZ']
      await Promise.allSettled(
        urls.flatMap((url) => names.map((name) => ses.cookies.remove(url, name)))
      )
    }

    const retryWithFirefoxUa = () => {
      setGoogleFirefoxCompatMode(ses, true)
      const mainContents = win.webContents
      closeChildPopups()
      if (!mainContents.isDestroyed()) {
        mainContents.setUserAgent(buildGoogleFirefoxCompatUa())
        void clearGoogleRejectionCookies().finally(() => {
          if (!mainContents.isDestroyed()) {
            void mainContents.loadURL(GEMINI_WEB_APP_URL).catch(() => undefined)
          }
        })
      }
    }

    wc.setWindowOpenHandler(({ url }) => {
      if (url === 'botark-external://open') {
        void shell.openExternal(GEMINI_WEB_APP_URL)
        return { action: 'deny' }
      }
      if (url === 'botark-action://retry-firefox-ua') {
        retryWithFirefoxUa()
        return { action: 'deny' }
      }
      if (isAllowedGeminiWebUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 700,
            title: nativeDisplayCopy("Google 登录", "Google sign-in"),
            autoHideMenuBar: true,
            ...(windowIcon ? { icon: windowIcon } : {}),
            parent: parentForChild.isDestroyed() ? undefined : parentForChild,
            webPreferences: {
              partition,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false
            }
          }
        }
      }
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })

    wc.on('will-navigate', (event, url) => {
      if (url === 'botark-external://open') {
        event.preventDefault()
        void shell.openExternal(GEMINI_WEB_APP_URL)
        return
      }
      if (url === 'botark-action://retry-firefox-ua') {
        event.preventDefault()
        retryWithFirefoxUa()
        return
      }
      if (!isAllowedGeminiWebUrl(url) && /^https?:\/\//i.test(url)) {
        event.preventDefault()
        void shell.openExternal(url)
      }
    })
  }

  attachNavigationGuards(win.webContents, win)

  let settling = false
  let checking = false
  let preferredAuthUser: string | undefined
  let shownProbeMessage: string | undefined

  const showProbeFailure = async (message: string): Promise<void> => {
    const wc = win.webContents
    if (!isGeminiWebAppUrl(wc.getURL()) || shownProbeMessage === message) return
    const id = 'botark-gemini-web-session-banner'
    const banner = buildGoogleFallbackBannerScript({
      id,
      title: nativeDisplayCopy("BotArk 尚未验证 Gemini 网页版会话", "BotArk hasn’t verified the Gemini Web session yet."),
      detail: message + nativeDisplayCopy(" 也可在系统浏览器登录 gemini.google.com 后，将 Cookie 或「Copy as cURL」粘贴到 BotArk 的「添加 Bot」窗口。", " You can also sign in at gemini.google.com in your browser and paste credentials in Add Bot."),
      buttonLabel: nativeDisplayCopy("在系统浏览器打开", "Open in browser"),
      actionUrl: 'botark-external://open'
    })
    try {
      const shown = await wc.executeJavaScript(`(() => {
        if (location.origin !== ${JSON.stringify(GEMINI_WEB_ORIGIN)} || !document.body) return false;
        document.getElementById(${JSON.stringify(id)})?.remove();
        ${banner};
        return Boolean(document.getElementById(${JSON.stringify(id)}));
      })()`, true)
      if (shown) shownProbeMessage = message
    } catch {
      /* The page may have navigated while the probe was running. */
    }
  }

  const finishIfSignedIn = async (): Promise<void> => {
    if (settling || checking || win.isDestroyed() || !ownsAttempt()) return
    checking = true
    try {
      await withGeminiWebCredentials(accountId, async () => {
        if (!ownsAttempt() || win.isDestroyed()) return
        const authUser = preferredAuthUser
        const probe = await probeGeminiWebSession(accountId, authUser, 'login-probe')
        if (authUser !== preferredAuthUser || win.isDestroyed() || !ownsAttempt()) return
        if (!probe.signedIn) {
          if (probe.reason !== 'no-cookies') await showProbeFailure(probe.message)
          return
        }
        const cookieNames = await listGeminiWebCookieNames(accountId)
        if (authUser !== preferredAuthUser || win.isDestroyed() || !ownsAttempt()) return
        settling = true
        closeGeminiWebLoginWindow(accountId)
        emit(signedInEvent(accountId, probe.profile, cookieNames))
      })
    } finally {
      checking = false
    }
  }

  let handedOffToBrowser = false
  let lastBlockCheckAt = 0
  const maybeShowGoogleFallbackBanner = async (wc: WebContents): Promise<void> => {
    if (settling || wc.isDestroyed()) return
    try {
      const currentUrl = wc.getURL()
      if (!/^https:\/\/accounts\.(?:google|youtube)\.com\//i.test(currentUrl)) return
      const now = Date.now()
      if (now - lastBlockCheckAt < 150) return
      lastBlockCheckAt = now
      const bodyText = await wc.executeJavaScript(GOOGLE_BLOCK_CHECK_SCRIPT, true)
      if (!isGoogleBlockedOrPasskeyText(bodyText, currentUrl)) return
      if (!handedOffToBrowser) {
        handedOffToBrowser = true
        void shell.openExternal(GEMINI_WEB_APP_URL)
      }
      await wc.executeJavaScript(
        buildGoogleFallbackBannerScript({
          title: nativeDisplayCopy("Google 登录受限或需要通行密钥", "Google sign-in is restricted or requires a passkey."),
          detail: nativeDisplayCopy("可点击「兼容模式重试」，也可在系统浏览器登录 gemini.google.com，再将请求的 Cookie 或「Copy as cURL」粘贴到 BotArk 的「添加 Bot」窗口。", "Retry in compatibility mode, or sign in to gemini.google.com in your browser and paste credentials in Add Bot."),
          buttonLabel: nativeDisplayCopy("在系统浏览器打开", "Open in browser"),
          actionUrl: 'botark-external://open',
          secondaryActions: [{ label: nativeDisplayCopy("兼容模式重试", "Retry in compatibility mode"), actionUrl: 'botark-action://retry-firefox-ua' }]
        }),
        true
      )
    } catch {
      /* ignore transient navigation states */
    }
  }

  const onNav = (wc: WebContents, url = wc.getURL()) => {
    const authUser = geminiWebAuthUserFromUrl(url)
    if (authUser !== undefined) preferredAuthUser = authUser
    else if (isGoogleAuthHostUrl(url)) preferredAuthUser = undefined
    void finishIfSignedIn()
    void maybeShowGoogleFallbackBanner(wc)
  }
  win.webContents.on('did-finish-load', () => {
    shownProbeMessage = undefined
    onNav(win.webContents)
  })
  win.webContents.on('did-navigate', () => onNav(win.webContents))
  win.webContents.on('did-navigate-in-page', () => onNav(win.webContents))
  win.webContents.on('did-redirect-navigation', (details) => {
    if (details.isMainFrame) onNav(win.webContents, details.url)
  })

  const trackChildWindow = (childWin: BrowserWindow) => {
    childPopups.add(childWin)
    if (!childWin.webContents.isDestroyed()) {
      childWin.webContents.setUserAgent(isGoogleFirefoxCompatMode(ses) ? buildGoogleFirefoxCompatUa() : cleanUa)
    }
    attachNavigationGuards(childWin.webContents, childWin)
    childWin.webContents.on('did-finish-load', () => onNav(childWin.webContents))
    childWin.webContents.on('did-navigate', () => onNav(childWin.webContents))
    childWin.webContents.on('did-navigate-in-page', () => onNav(childWin.webContents))
    childWin.webContents.on('did-redirect-navigation', (details) => {
      if (details.isMainFrame) onNav(childWin.webContents, details.url)
    })
    childWin.webContents.on('did-create-window', (nested) => trackChildWindow(nested))
    childWin.on('closed', () => {
      childPopups.delete(childWin)
      void finishIfSignedIn()
    })
  }
  win.webContents.on('did-create-window', trackChildWindow)

  const onCookie = (
    _event: unknown,
    cookie: { name: string },
    _cause: string,
    removed: boolean
  ) => {
    if (!removed && isAuthTriggerCookie(cookie.name)) {
      void finishIfSignedIn()
    }
  }
  ses.cookies.on('changed', onCookie)

  const poll = setInterval(() => {
    if (win.isDestroyed() || settling) {
      clearInterval(poll)
      return
    }
    void finishIfSignedIn()
  }, 2500)

  win.on('closed', () => {
    clearInterval(poll)
    ses.cookies.off('changed', onCookie)
    const wasTracked = loginWindows.get(accountId) === win
    if (wasTracked) {
      loginWindows.delete(accountId)
      setGoogleFirefoxCompatMode(ses, false)
    }
    closeChildPopups()
    if (!wasTracked || settling || !ownsAttempt()) return
    void withGeminiWebCredentials(accountId, async () => {
      if (!ownsAttempt()) return
      const probe = await probeGeminiWebSession(accountId, preferredAuthUser, 'login-close')
      if (!ownsAttempt()) return
      if (probe.signedIn) {
        const cookieNames = await listGeminiWebCookieNames(accountId)
        if (!ownsAttempt()) return
        finishAttempt()
        emit(signedInEvent(accountId, probe.profile, cookieNames))
        return
      }
      finishAttempt()
      emit({ accountId, signedIn: false, windowClosed: true })
    })
  })

  try {
    await win.loadURL(GEMINI_WEB_APP_URL)
  } catch (error) {
    const code = (error as { errno?: number })?.errno
    if (code !== -3) {
      console.error('[gemini-web] openLogin load failed', error)
    }
  }
}

export function closeGeminiWebLoginWindow(accountId: string): void {
  loginAttempts.delete(accountId)
  const win = loginWindows.get(accountId)
  loginWindows.delete(accountId)
  setGoogleFirefoxCompatMode(electronSession.fromPartition(partitionForAccount(accountId)), false)
  if (win && !win.isDestroyed()) win.destroy()
}
