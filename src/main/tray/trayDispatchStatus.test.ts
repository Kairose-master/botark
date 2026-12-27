import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  userDataDir: '',
  runGrokRpc: vi.fn(),
  startTunnel: vi.fn()
}))

vi.mock('../mcp/cloudflaredTunnel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mcp/cloudflaredTunnel')>()),
  startCloudflaredQuickTunnel: mocks.startTunnel,
  startCloudflaredNamedTunnel: vi.fn(),
  stopCloudflaredTunnel: vi.fn((proc: { kill?: () => void }) => proc?.kill?.())
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: mocks.handle, on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US', isReady: () => false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8')
  }
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchConnectorStateListener,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '../mcp/dispatchIpc'
import { DesktopTrayManager, type TrayLike } from './trayManager'
import { createTrayCopyTranslator } from './trayMenu'
import { TrayPreferencesStore } from './trayPrefs'

const sender = { mainFrame: {} }
const win = { webContents: sender, isDestroyed: () => false }

class FakeTray implements TrayLike {
  menu: MenuItemConstructorOptions[] = []
  setToolTip(): void {}
  setContextMenu(menu: unknown): void {
    this.menu = menu as MenuItemConstructorOptions[]
  }
  on(): void {}
  destroy(): void {}
}

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  const handler = mocks.handle.mock.calls.find((call) => call[0] === DISPATCH_MCP_CHANNEL)?.[1]
  if (!handler) throw new Error('IPC handler not registered')
  return handler({ sender, senderFrame: sender.mainFrame }, request) as Promise<DispatchMcpStateView>
}

describe('tray Dispatch MCP status sync (#324 review)', () => {
  let tempDir = ''
  let tray: FakeTray
  let manager: DesktopTrayManager

  const statusLabel = (): string => String(tray.menu[2]?.label ?? '')

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-tray-dispatch-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.runGrokRpc.mockReset()
    mocks.runGrokRpc.mockResolvedValue({ ok: true, data: { agents: [{ agentId: 'agent-1', name: 'Bot' }] } })
    mocks.startTunnel.mockReset()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)

    tray = new FakeTray()
    const prefs = new TrayPreferencesStore({
      filePath: join(tempDir, 'tray.json'),
      platform: 'win32',
      isPackaged: true
    })
    manager = new DesktopTrayManager({
      platform: 'win32',
      argv: ['BotArk'],
      prefs,
      resolveIcon: () => 'icon' as never,
      createTray: () => tray,
      buildMenu: (template) => template,
      isWindowVisible: () => true,
      isWindowFocused: () => true,
      showWindow: () => undefined,
      hideWindow: () => undefined,
      emitOpenDecisionInbox: () => undefined,
      requestQuit: () => undefined,
      tr: createTrayCopyTranslator('en')
    })
    manager.init()
    setDispatchConnectorStateListener((running) => manager.updateStatus({ services: { dispatchMcp: running } }))
  })

  afterEach(async () => {
    setDispatchConnectorStateListener(null)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('updates the tray menu on connector start, failed start, and stop with zero pending approvals', async () => {
    expect(statusLabel()).toContain('MCP connector: Off')

    // Failed start (empty allowlist) keeps the status Off and never throws.
    const failed = await ipc({ op: 'start' })
    expect(failed.runtime.running).toBe(false)
    expect(statusLabel()).toContain('MCP connector: Off')

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(manager.getServices().dispatchMcp).toBe(true)
    expect(statusLabel()).toContain('MCP connector: On')
    // Decision Inbox badge stays absent: the update did not depend on pending approvals.
    expect(tray.menu[4]?.label).toBe('Decision Inbox')

    const stopped = await ipc({ op: 'stop' })
    expect(stopped.runtime.running).toBe(false)
    expect(manager.getServices().dispatchMcp).toBe(false)
    expect(statusLabel()).toContain('MCP connector: Off')
  })
})
