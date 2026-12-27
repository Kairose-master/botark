import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness, MockBrowserWindow } from './harness/electronMock'

const autoUpdaterMock = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  return Object.assign(new EventEmitter(), {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    logger: null as unknown,
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(async () => undefined),
    quitAndInstall: vi.fn()
  })
})

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})
vi.mock('electron-updater', () => ({ autoUpdater: autoUpdaterMock }))

import { UPDATE_CHANNELS } from '@shared/ipc'
import {
  RELEASE_NOTES_MAX_LENGTH,
  UPDATE_PREFERENCES_FILE,
  UPDATE_WINDOW_CHANNELS,
  type UpdatePromptInfo
} from '@shared/updatePrompt'
import { registerUpdaterIpc, resetUpdaterForTests, startAutoUpdater } from '@main/updater'
import { getUpdateWindow, resetUpdateWindowForTests } from '@main/updateWindow'

function popupCount(): number {
  return MockBrowserWindow.allWindows.filter((w) => !w.isDestroyed() && w !== electronHarness.primaryWindow).length
}

function latestPopup(): MockBrowserWindow {
  const popups = MockBrowserWindow.allWindows.filter((w) => !w.isDestroyed() && w !== electronHarness.primaryWindow)
  expect(popups.length).toBeGreaterThan(0)
  return popups.at(-1)!
}

async function invokePopup<T>(channel: string, popup = latestPopup()): Promise<T> {
  const handler = electronHarness.ipcHandlers.get(channel)
  if (!handler) throw new Error(`No handler for ${channel}`)
  return (await handler({ sender: popup.webContents, senderFrame: popup.webContents.mainFrame })) as T
}

function readPrefs(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(electronHarness.userDataDir, UPDATE_PREFERENCES_FILE), 'utf8'))
}

describe('E2E: dedicated update popup window', () => {
  const originalFetch = globalThis.fetch
  let mainWin: MockBrowserWindow

  beforeEach(async () => {
    vi.useFakeTimers()
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 404 })) as unknown as typeof fetch
    electronHarness.reset()
    mainWin = electronHarness.ensurePrimaryWindow()
    autoUpdaterMock.removeAllListeners()
    autoUpdaterMock.checkForUpdates.mockReset()
    autoUpdaterMock.quitAndInstall.mockReset()
    resetUpdateWindowForTests()
    resetUpdaterForTests()
    registerUpdaterIpc(() => mainWin as unknown as Electron.BrowserWindow)
    startAutoUpdater()
    await vi.advanceTimersByTimeAsync(0)
  })

  afterEach(() => {
    resetUpdaterForTests()
    resetUpdateWindowForTests()
    vi.clearAllTimers()
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    electronHarness.cleanup()
  })

  it('opens a hardened child popup with sanitized notes, persists "Skip this version" at 0600, and still prompts for newer versions', async () => {
    const hostile =
      '<h2>Highlights</h2><script>alert(1)</script><img src=x onerror=alert(2)><ul><li>Dedicated popup</li></ul>' +
      '[bad](javascript:alert(3))\u202Espoof' +
      'x'.repeat(RELEASE_NOTES_MAX_LENGTH + 200)
    autoUpdaterMock.emit('update-available', { version: '0.28.0', releaseNotes: hostile })

    expect(popupCount()).toBe(1)
    const popup = latestPopup()
    expect(popup.options['parent']).toBe(mainWin)
    expect(popup.options['resizable']).toBe(false)
    expect(popup.options['modal']).toBe(false)
    expect(popup.options['webPreferences']).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true
    })
    expect(popup.visible).toBe(true)
    expect(popup.alwaysOnTop).toBe(false)

    const info = await invokePopup<UpdatePromptInfo>(UPDATE_WINDOW_CHANNELS.getInfo, popup)
    expect(info).toMatchObject({ appName: 'BotArk', currentVersion: '0.12.1', version: '0.28.0', releaseNotesTruncated: true })
    expect(info.releaseNotes.length).toBeLessThanOrEqual(RELEASE_NOTES_MAX_LENGTH)
    expect(info.releaseNotes).toContain('- Dedicated popup')
    expect(info.releaseNotes).not.toMatch(/<script|onerror|javascript:|\u202E/)

    await invokePopup(UPDATE_WINDOW_CHANNELS.skipVersion, popup)
    expect(popup.isDestroyed()).toBe(true)
    const prefsPath = join(electronHarness.userDataDir, UPDATE_PREFERENCES_FILE)
    expect(existsSync(prefsPath)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(prefsPath).mode & 0o777).toBe(0o600)
    expect(readPrefs()).toEqual({ skippedVersion: '0.28.0' })

    // Periodic background checks for the skipped (or an older) version stay quiet.
    autoUpdaterMock.emit('update-available', { version: '0.28.0' })
    autoUpdaterMock.emit('update-available', { version: 'v0.27.9' })
    expect(popupCount()).toBe(0)

    // A newer release still prompts.
    autoUpdaterMock.emit('update-available', { version: '0.29.0', releaseNotes: 'Next' })
    expect(popupCount()).toBe(1)
    expect((await invokePopup<UpdatePromptInfo>(UPDATE_WINDOW_CHANNELS.getInfo)).version).toBe('0.29.0')
  })

  it('treats the X button as "Remind me later", and a manual check reopens a skipped version and can unskip it', async () => {
    autoUpdaterMock.emit('update-available', { version: '0.28.0', releaseNotes: 'Notes' })
    const first = latestPopup()
    first.emit('close', { preventDefault: () => undefined })
    first.destroy()
    expect(readPrefs()).toMatchObject({ snoozedVersion: '0.28.0', snoozedUntil: expect.any(Number) })

    autoUpdaterMock.emit('update-available', { version: '0.28.0' })
    expect(popupCount()).toBe(0)

    // Skip via a fresh popup, then run a manual check from the main window.
    autoUpdaterMock.emit('update-available', { version: '0.29.0' })
    await invokePopup(UPDATE_WINDOW_CHANNELS.skipVersion)
    expect(readPrefs()).toMatchObject({ skippedVersion: '0.29.0' })

    // Unpackaged builds use the GitHub releases fallback for manual checks.
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ tag_name: 'v0.29.0', prerelease: false, draft: false, body: '<p>Notes 29</p>' }),
        { status: 200 }
      )
    ) as unknown as typeof fetch
    await electronHarness.invokeIpc(UPDATE_CHANNELS.check)
    expect(popupCount()).toBe(1)
    const reopened = await invokePopup<UpdatePromptInfo>(UPDATE_WINDOW_CHANNELS.getInfo)
    expect(reopened).toMatchObject({ version: '0.29.0', wasSkipped: true, releaseNotes: 'Notes 29' })

    await invokePopup(UPDATE_WINDOW_CHANNELS.remindLater)
    expect(readPrefs().skippedVersion).toBeUndefined()
    expect(readPrefs().snoozedVersion).toBe('0.29.0')
    expect(getUpdateWindow()).toBeNull()
  })

  it('runs the existing install fallback from "Update now" and reports it back to the popup', async () => {
    autoUpdaterMock.emit('update-available', { version: '0.28.0', releaseNotes: 'Notes' })
    const popup = latestPopup()
    await invokePopup(UPDATE_WINDOW_CHANNELS.updateNow, popup)
    expect(electronHarness.openExternalCalls).toEqual(['https://github.com/qybaihe/botark/releases/tag/v0.28.0'])
    expect((await invokePopup<UpdatePromptInfo>(UPDATE_WINDOW_CHANNELS.getInfo, popup)).phase).toBe('opened-release')
  })

  it('rejects forged frames and foreign windows on both primary and popup IPC channels', async () => {
    autoUpdaterMock.emit('update-available', { version: '0.28.0' })
    const popup = latestPopup()
    const primary = mainWin.webContents

    for (const channel of [UPDATE_CHANNELS.check, UPDATE_CHANNELS.install, UPDATE_CHANNELS.version, UPDATE_CHANNELS.openPrompt]) {
      const handler = electronHarness.ipcHandlers.get(channel)!
      await expect(Promise.resolve().then(() => handler({ sender: primary, senderFrame: { id: 999 } }))).rejects.toThrow(
        'Desktop window required'
      )
      await expect(Promise.resolve().then(() => handler({ sender: primary, senderFrame: undefined }))).rejects.toThrow(
        'Desktop window required'
      )
      // The popup itself must not be able to drive primary-window update IPC.
      await expect(
        Promise.resolve().then(() => handler({ sender: popup.webContents, senderFrame: popup.webContents.mainFrame }))
      ).rejects.toThrow('Desktop window required')
    }

    for (const channel of [
      UPDATE_WINDOW_CHANNELS.getInfo,
      UPDATE_WINDOW_CHANNELS.updateNow,
      UPDATE_WINDOW_CHANNELS.remindLater,
      UPDATE_WINDOW_CHANNELS.skipVersion
    ]) {
      const handler = electronHarness.ipcHandlers.get(channel)!
      await expect(
        Promise.resolve().then(() => handler({ sender: popup.webContents, senderFrame: { id: 999 } }))
      ).rejects.toThrow('Update window required')
      await expect(
        Promise.resolve().then(() => handler({ sender: popup.webContents, senderFrame: undefined }))
      ).rejects.toThrow('Update window required')
      // The primary window must not be able to invoke popup-only actions.
      await expect(
        Promise.resolve().then(() => handler({ sender: primary, senderFrame: primary.mainFrame }))
      ).rejects.toThrow('Update window required')
    }
    expect(popup.isDestroyed()).toBe(false)
  })
})
