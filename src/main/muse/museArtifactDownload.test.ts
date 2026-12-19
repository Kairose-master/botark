import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { WebContentsViewManager } from '../webContentsViewManager'
import { MuseSessionManager } from './museSessionManager'

const mocks = vi.hoisted(() => ({
  applyProxy: vi.fn(),
  getCookies: vi.fn(),
  removeCookie: vi.fn(),
  fetch: vi.fn(),
  partition: vi.fn(),
  showSaveDialog: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  Notification: { isSupported: () => false },
  session: { fromPartition: mocks.partition },
  shell: {},
  dialog: { showSaveDialog: mocks.showSaveDialog }
}))
vi.mock('./accountProxy', () => ({
  applyProxyToPartition: mocks.applyProxy,
  createProxyAgent: vi.fn(),
  releaseProxyPoolAccount: vi.fn()
}))
vi.mock('../webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:${id}`,
  webViewId: (botId: string, accountId: string) => `${botId}::${accountId}`,
  WebContentsViewManager: vi.fn()
}))
vi.mock('../googleOAuthUaGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../googleOAuthUaGuard')>()),
  installGoogleOAuthHeaderGuard: vi.fn()
}))

describe('MuseSessionManager artifact download with native save dialog (#166)', () => {
  let manager: MuseSessionManager
  let dir: string
  const content = 'http://127.0.0.1:17901 | 节点A\n'

  beforeEach(async () => {
    vi.resetAllMocks()
    dir = await mkdtemp(join(tmpdir(), 'botark-artifact-'))
    const cookies = Object.assign(new EventEmitter(), { get: mocks.getCookies, remove: mocks.removeCookie })
    mocks.getCookies.mockResolvedValue([{ name: 'hatch_sess', value: 'sess', domain: 'muse.ai', path: '/' }])
    mocks.partition.mockReturnValue({ cookies, fetch: mocks.fetch, getUserAgent: () => 'Chrome/136.0' })
    mocks.applyProxy.mockResolvedValue(undefined)
    const view = {
      webContents: Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        getURL: () => 'https://muse.ai',
        setWindowOpenHandler: vi.fn(),
        executeJavaScript: vi.fn().mockResolvedValue({ ready: true, hook: 'gateway' })
      })
    }
    manager = new MuseSessionManager(
      { isDestroyed: () => false } as unknown as BrowserWindow,
      {
        getView: () => view,
        create: vi.fn(({ botId, accountId }) => ({ viewId: `${botId}::${accountId}` })),
        destroy: vi.fn(),
        destroyAccountViews: vi.fn(),
        clearPartition: vi.fn(),
        setPinned: vi.fn()
      } as unknown as WebContentsViewManager
    )
    const internals = manager as unknown as {
      prepareSession: () => Promise<void>
      native: { get: () => unknown }
    }
    internals.prepareSession = vi.fn().mockResolvedValue(undefined)
    internals.native.get = () => ({
      gateway: {
        connect: vi.fn().mockResolvedValue(undefined),
        request: vi.fn(async (method: string) => {
          if (method === 'artifacts.fetch_url') throw new Error('HTTP 404')
          if (method === 'artifacts.list') {
            return { artifacts: [{ id: 'art_123', name: '节点列表.txt', path: 'workspace/节点列表.txt' }] }
          }
          return {}
        }),
        requestBinary: vi.fn(async () => ({
          status: 200,
          contentType: 'text/plain',
          body: Buffer.from(content, 'utf8'),
          contentLength: Buffer.byteLength(content),
          truncated: false
        }))
      }
    })
  })

  afterEach(async () => {
    manager.destroyAll()
    await rm(dir, { recursive: true, force: true })
  })

  it('resolves a pathless artifact and saves it via Electron save dialog with a safe filename', async () => {
    const target = join(dir, '节点列表.txt')
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })

    const result = await manager.downloadWorkspaceFile('acc_1', {
      path: 'muse-artifact://art_123',
      artifactId: 'art_123',
      name: '../节点列表',
      mimeType: 'text/plain'
    })

    expect(mocks.showSaveDialog).toHaveBeenCalledOnce()
    expect(mocks.showSaveDialog.mock.calls[0]?.[1]).toMatchObject({ defaultPath: '节点列表.txt' })
    expect(result).toEqual({
      ok: true,
      canceled: false,
      filePath: target,
      filename: '节点列表.txt',
      byteLength: Buffer.byteLength(content)
    })
    expect(await readFile(target, 'utf8')).toBe(content)
  })

  it('returns canceled without writing when the user dismisses the save dialog', async () => {
    mocks.showSaveDialog.mockResolvedValue({ canceled: true })
    const result = await manager.downloadWorkspaceFile('acc_1', {
      path: 'muse-artifact://art_123',
      artifactId: 'art_123',
      name: '节点列表'
    })
    expect(result).toEqual({ ok: true, canceled: true })
  })
})
