import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeAllLocalProxyBridges } from '../localProxyBridge'
import { partitionForAccount } from '../webContentsViewManager'
import type { DotLoginEvent } from './dotLogin'

const harness = vi.hoisted(() => {
  class MiniEmitter {
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()

    on(event: string, fn: (...args: any[]) => void): this {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set())
      this.listeners.get(event)!.add(fn)
      return this
    }

    once(event: string, fn: (...args: any[]) => void): this {
      const wrapped = (...args: unknown[]) => {
        this.off(event, wrapped)
        fn(...args)
      }
      return this.on(event, wrapped)
    }

    off(event: string, fn: (...args: any[]) => void): this {
      this.listeners.get(event)?.delete(fn)
      return this
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event)
      if (!set) return false
      for (const fn of [...set]) fn(...args)
      return true
    }
  }

  const state = {
    dir: '',
    loadURLImpl: (_win: unknown, _url: string): Promise<void> => Promise.resolve(),
    sessionFetchImpl: (_url: string): Promise<Response> =>
      Promise.resolve(Response.json({}))
  }

  class FakeWebContents extends MiniEmitter {
    readonly session: FakeSession
    currentUrl = 'about:blank'
    destroyed = false
    windowOpenHandler?: (details: { url: string }) => { action: 'allow' | 'deny' }
    private readonly owner: FakeBrowserWindow

    constructor(owner: FakeBrowserWindow, session: FakeSession) {
      super()
      this.owner = owner
      this.session = session
    }

    getURL(): string {
      return this.currentUrl
    }

    getUserAgent(): string {
      return 'Mozilla/5.0 Chrome/147.0.0.0 Safari/537.36'
    }

    setUserAgent(_ua: string): void {}

    isDestroyed(): boolean {
      return this.destroyed || this.owner.isDestroyed()
    }

    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'allow' | 'deny' }): void {
      this.windowOpenHandler = handler
    }

    async executeJavaScript(): Promise<unknown> {
      return false
    }

    loadURL(url: string): Promise<void> {
      return state.loadURLImpl(this.owner, url)
    }

    reload(): void {}
  }

  class FakeBrowserWindow extends MiniEmitter {
    static windows: FakeBrowserWindow[] = []
    readonly options: Record<string, unknown>
    readonly webContents: FakeWebContents
    destroyed = false

    constructor(options: Record<string, unknown> = {}) {
      super()
      this.options = options
      const prefs = (options.webPreferences ?? {}) as { partition?: string }
      this.webContents = new FakeWebContents(this, getSession(prefs.partition ?? 'persist:default'))
      FakeBrowserWindow.windows.push(this)
    }

    static getAllWindows(): FakeBrowserWindow[] {
      return FakeBrowserWindow.windows.filter((w) => !w.destroyed)
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    show(): void {}
    focus(): void {}

    loadURL(url: string): Promise<void> {
      return this.webContents.loadURL(url)
    }

    close(): void {
      this.destroy()
    }

    destroy(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.webContents.destroyed = true
      this.emit('closed')
    }
  }

  class FakeSession {
    readonly partition: string
    readonly setProxy = vi.fn(async (_cfg: unknown) => undefined)
    readonly closeAllConnections = vi.fn(async () => undefined)
    readonly clearStorageData = vi.fn(async () => undefined)
    readonly cookies = Object.assign(new MiniEmitter(), {
      get: vi.fn(async () => []),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined)
    })

    constructor(partition: string) {
      this.partition = partition
    }

    fetch(url: string): Promise<Response> {
      return state.sessionFetchImpl(url)
    }
  }

  const sessions = new Map<string, FakeSession>()
  const getSession = (partition: string): FakeSession => {
    let ses = sessions.get(partition)
    if (!ses) {
      ses = new FakeSession(partition)
      sessions.set(partition, ses)
    }
    return ses
  }

  const electronMock = {
    app: { getPath: () => state.dir, isReady: () => false },
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: class {},
    shell: { openExternal: vi.fn(async () => undefined) },
    safeStorage: {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        const raw = buf.toString('utf8')
        if (!raw.startsWith('enc:')) throw new Error('bad ciphertext')
        return raw.slice(4)
      },
      encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptStringAsync: async (buf: Buffer) => {
        const raw = buf.toString('utf8')
        if (!raw.startsWith('enc:')) throw new Error('bad ciphertext')
        return { result: raw.slice(4), shouldReEncrypt: false }
      }
    },
    session: { fromPartition: getSession }
  }

  return { state, FakeBrowserWindow, FakeSession, getSession, electronMock }
})

vi.mock('electron', () => harness.electronMock)
vi.mock('../appIcon', () => ({ getAppWindowIcon: () => undefined }))
vi.mock('../googleOAuthUaGuard', () => ({
  attachGoogleOAuthWebContentsGuard: () => undefined,
  buildGoogleFallbackBannerScript: () => '',
  buildGoogleFirefoxCompatUa: () => 'Firefox',
  GOOGLE_BLOCK_CHECK_SCRIPT: '',
  installGoogleOAuthHeaderGuard: () => undefined,
  isGoogleBlockedOrPasskeyText: () => false,
  setGoogleFirefoxCompatMode: () => undefined
}))

const { cancelDotLogin, onDotLoginEvent, openDotLoginWindow } = await import('./dotLogin')
const { clearAllStoredDotAccounts, importDotCredentialsFromRaw } = await import('./dotAuth')

function chromiumLoadError(code: string, errno: number, url: string): Error {
  return Object.assign(new Error(`${code} (${errno}) loading '${url}'`), { code, errno })
}

beforeEach(() => {
  harness.state.dir = mkdtempSync(join(tmpdir(), 'dot-login-test-'))
  harness.state.loadURLImpl = () => Promise.resolve()
  harness.state.sessionFetchImpl = async () => Response.json({})
  harness.FakeBrowserWindow.windows.length = 0
  vi.clearAllMocks()
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await cancelDotLogin('*')
  clearAllStoredDotAccounts()
  rmSync(harness.state.dir, { recursive: true, force: true })
})

afterAll(async () => {
  await closeAllLocalProxyBridges()
})

describe('openDotLoginWindow load lifecycle (#269)', () => {
  it('resolves instead of throwing ERR_FAILED (-2) when session capture closes the window mid-load', async () => {
    const accountId = 'dot_mid_load_capture'
    const events: DotLoginEvent[] = []
    const unsubscribe = onDotLoginEvent((event) => events.push(event))

    harness.state.sessionFetchImpl = async (url) => {
      if (url === 'https://chatgpt.com/api/auth/session') {
        return Response.json({
          accessToken: 'eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImRvdEBleGFtcGxlLmNvbSJ9.sig',
          user: { email: 'dot@example.com', name: 'Dot' },
          account: { id: 'acct_269', planType: 'pro' }
        })
      }
      return Response.json({})
    }

    let rejectLoad!: (err: Error) => void
    harness.state.loadURLImpl = (win, url) =>
      new Promise<void>((_resolve, reject) => {
        rejectLoad = reject
        const w = win as InstanceType<typeof harness.FakeBrowserWindow>
        w.once('closed', () => reject(chromiumLoadError('ERR_FAILED', -2, url)))
      })

    const opening = openDotLoginWindow(accountId)
    await vi.waitFor(() => expect(harness.FakeBrowserWindow.windows).toHaveLength(1))
    const win = harness.FakeBrowserWindow.windows[0]!
    win.webContents.emit('did-navigate', {}, 'https://chatgpt.com/dots')

    await expect(opening).resolves.toBeUndefined()
    expect(win.isDestroyed()).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ accountId, signedIn: true }))
    expect(typeof rejectLoad).toBe('function')
    unsubscribe()
  })

  it('resolves cleanly when the user closes a still-loading window for an existing account', async () => {
    const accountId = 'dot_manual_close'
    await importDotCredentialsFromRaw(
      accountId,
      JSON.stringify({ access_token: 'eyJhbGciOiJub25lIn0.eyJlbWFpbCI6Im9sZEBleGFtcGxlLmNvbSJ9.sig' })
    )
    const events: DotLoginEvent[] = []
    const unsubscribe = onDotLoginEvent((event) => events.push(event))

    harness.state.loadURLImpl = (win, url) =>
      new Promise<void>((_resolve, reject) => {
        const w = win as InstanceType<typeof harness.FakeBrowserWindow>
        w.once('closed', () => reject(chromiumLoadError('ERR_FAILED', -2, url)))
      })

    const opening = openDotLoginWindow(accountId)
    await vi.waitFor(() => expect(harness.FakeBrowserWindow.windows).toHaveLength(1))
    harness.FakeBrowserWindow.windows[0]!.close()

    await expect(opening).resolves.toBeUndefined()
    expect(events).toContainEqual(expect.objectContaining({ accountId, signedIn: true }))
    unsubscribe()
  })

  it('ignores ERR_ABORTED (-3) when a provisional navigation is superseded', async () => {
    const accountId = 'dot_aborted_nav'
    harness.state.loadURLImpl = async (_win, url) => {
      throw chromiumLoadError('ERR_ABORTED', -3, url)
    }

    await expect(openDotLoginWindow(accountId)).resolves.toBeUndefined()
    expect(harness.FakeBrowserWindow.windows[0]?.isDestroyed()).toBe(false)
  })

  it.each([
    [{ mode: 'http' as const, host: '127.0.0.1', port: 7890 }, 'http://127.0.0.1:7890'],
    [{ mode: 'socks5h' as const, host: '127.0.0.1', port: 7890 }, 'socks5://127.0.0.1:7890']
  ])('applies persisted $mode proxy to the login partition before loadURL', async (cfg, expectedRules) => {
    const accountId = `dot_proxy_${cfg.mode}`
    const enc = Buffer.from(`enc:${JSON.stringify(cfg)}`, 'utf8').toString('base64')
    writeFileSync(join(harness.state.dir, 'muse-account-proxy.json'), JSON.stringify({ [accountId]: { enc } }))
    const ses = harness.getSession(partitionForAccount(accountId))
    const callOrder: string[] = []
    ses.setProxy.mockImplementation(async () => {
      callOrder.push('setProxy')
    })
    harness.state.loadURLImpl = async () => {
      callOrder.push('loadURL')
    }

    await openDotLoginWindow(accountId)

    expect(ses.setProxy).toHaveBeenCalledWith({ proxyRules: expectedRules, proxyBypassRules: '<local>' })
    expect(callOrder).toEqual(['setProxy', 'loadURL'])
  })

  it('still surfaces genuine load failures when no session exists', async () => {
    const accountId = 'dot_real_failure'
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    harness.state.loadURLImpl = async (_win, url) => {
      throw chromiumLoadError('ERR_PROXY_CONNECTION_FAILED', -130, url)
    }

    await expect(openDotLoginWindow(accountId)).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/)
  })
})
