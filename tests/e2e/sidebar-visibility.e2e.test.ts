import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import {
  SIDEBAR_VISIBILITY_CHANGED_CHANNEL,
  SIDEBAR_VISIBILITY_CHANNEL,
  SIDEBAR_VISIBILITY_FILE,
  defaultSidebarVisibility,
  type SidebarVisibilityPreferences
} from '@shared/sidebarVisibility'
import { SidebarVisibilityStore } from '@main/sidebarVisibility/sidebarVisibilityStore'
import { registerSidebarVisibilityIpc, resetSidebarVisibilityForTests } from '@main/sidebarVisibility/sidebarVisibilityIpc'
import { startSidebarVisibilityBridge } from '@/services/sidebarVisibilityBridge'
import {
  SIDEBAR_VISIBILITY_WEB_STORAGE_KEY,
  resetSidebarVisibilityStoreForTests,
  useSidebarVisibilityStore
} from '@/store/sidebarVisibilityStore'

function request(raw: unknown): Promise<SidebarVisibilityPreferences> {
  return electronHarness.invokeIpc<SidebarVisibilityPreferences>(SIDEBAR_VISIBILITY_CHANNEL, raw)
}

describe('E2E: sidebar entry visibility preferences', () => {
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let storage: Map<string, string>
  let stopRenderer: (() => void) | undefined

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetSidebarVisibilityForTests()
    registerSidebarVisibilityIpc(() => win as unknown as Electron.BrowserWindow)

    storage = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    resetSidebarVisibilityStoreForTests()
  })

  afterEach(() => {
    stopRenderer?.()
    stopRenderer = undefined
    resetSidebarVisibilityForTests()
    vi.unstubAllGlobals()
    resetSidebarVisibilityStoreForTests()
    electronHarness.cleanup()
  })

  it('hydrates decluttered defaults, persists toggles atomically at 0600, and broadcasts to the renderer', async () => {
    const filePath = join(electronHarness.userDataDir, SIDEBAR_VISIBILITY_FILE)
    stopRenderer = startSidebarVisibilityBridge()
    await vi.waitFor(() => {
      expect(useSidebarVisibilityStore.getState().hydrated).toBe(true)
    })
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
    expect(existsSync(filePath)).toBe(false)

    await useSidebarVisibilityStore.getState().setEntryVisible('connectors', true)
    await useSidebarVisibilityStore.getState().setEntryVisible('museMemory', true)

    expect(existsSync(filePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(electronHarness.userDataDir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    // Desktop persistence lives in the main-process file, never in renderer localStorage.
    expect(storage.has(SIDEBAR_VISIBILITY_WEB_STORAGE_KEY)).toBe(false)

    const expected: SidebarVisibilityPreferences = {
      showAllAdvanced: false,
      entries: { connectors: true, goals: false, suggestions: false, museMemory: true, museSkills: false },
      hintDismissed: true
    }
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(expected)
    expect(new SidebarVisibilityStore(filePath).get()).toEqual(expected)

    // A mutation from main broadcasts the new snapshot to the subscribed renderer.
    await request({ op: 'setShowAll', showAll: true })
    await vi.waitFor(() => {
      expect(useSidebarVisibilityStore.getState().prefs.showAllAdvanced).toBe(true)
    })
    const broadcasts = win.webContents.sentMessages.filter((msg) => msg.channel === SIDEBAR_VISIBILITY_CHANGED_CHANNEL)
    expect(broadcasts.length).toBeGreaterThan(0)
  })

  it('persists master switch, single-entry override, and reset-to-defaults across a restart', async () => {
    await request({ op: 'setShowAll', showAll: true })
    const overridden = await request({ op: 'setEntry', entry: 'museSkills', visible: false })
    expect(overridden).toEqual({
      showAllAdvanced: false,
      entries: { connectors: true, goals: true, suggestions: true, museMemory: true, museSkills: false },
      hintDismissed: true
    })

    // Simulate an app restart: fresh IPC registration + store reading the same userData file.
    resetSidebarVisibilityForTests()
    registerSidebarVisibilityIpc(() => win as unknown as Electron.BrowserWindow)
    expect(await request({ op: 'get' })).toEqual(overridden)

    const reset = await request({ op: 'reset' })
    expect(reset).toEqual(defaultSidebarVisibility())
    resetSidebarVisibilityForTests()
    registerSidebarVisibilityIpc(() => win as unknown as Electron.BrowserWindow)
    expect(await request({ op: 'get' })).toEqual(defaultSidebarVisibility())
  })

  it('rejects forged senders, subframes, unknown ops, and wrongly typed payloads without touching disk', async () => {
    const filePath = join(electronHarness.userDataDir, SIDEBAR_VISIBILITY_FILE)
    await expect(request({ op: 'nuke' })).rejects.toThrow(TypeError)
    await expect(request({ op: 'setEntry', entry: 'not-an-entry', visible: true })).rejects.toThrow(TypeError)
    await expect(request({ op: 'setEntry', entry: 'goals', visible: 'yes' })).rejects.toThrow(TypeError)
    await expect(request({ op: 'setShowAll', showAll: 1 })).rejects.toThrow(TypeError)
    await expect(request(null)).rejects.toThrow(TypeError)
    expect(existsSync(filePath)).toBe(false)

    const handler = electronHarness.ipcHandlers.get(SIDEBAR_VISIBILITY_CHANNEL)!
    await expect(
      Promise.resolve(handler({ sender: {}, senderFrame: win.webContents.mainFrame }, { op: 'get' }))
    ).rejects.toThrow('Desktop window required')
    await expect(
      Promise.resolve(handler({ sender: win.webContents, senderFrame: { id: 'subframe' } }, { op: 'get' }))
    ).rejects.toThrow('Desktop window required')
  })

  it('recovers from corrupt or wrongly typed files and ignores unknown fields', async () => {
    const filePath = join(electronHarness.userDataDir, SIDEBAR_VISIBILITY_FILE)
    writeFileSync(filePath, '{not-json')
    resetSidebarVisibilityForTests()
    registerSidebarVisibilityIpc(() => win as unknown as Electron.BrowserWindow)
    expect(await request({ op: 'get' })).toEqual(defaultSidebarVisibility())
    expect(readdirSync(electronHarness.userDataDir).some((name) => name.includes('.corrupt-'))).toBe(true)

    writeFileSync(filePath, JSON.stringify({ showAllAdvanced: 'nope', entries: { goals: 1 } }))
    resetSidebarVisibilityForTests()
    registerSidebarVisibilityIpc(() => win as unknown as Electron.BrowserWindow)
    expect(await request({ op: 'get' })).toEqual(defaultSidebarVisibility())

    writeFileSync(filePath, JSON.stringify({ version: 1, entries: { suggestions: true, futureEntry: true }, extra: 1 }))
    resetSidebarVisibilityForTests()
    registerSidebarVisibilityIpc(() => win as unknown as Electron.BrowserWindow)
    expect(await request({ op: 'get' })).toEqual({
      ...defaultSidebarVisibility(),
      entries: { ...defaultSidebarVisibility().entries, suggestions: true }
    })
  })

  it('never touches unrelated user data files when hiding or resetting entries', async () => {
    const unrelated = join(electronHarness.userDataDir, 'botark-prompt-templates.json')
    writeFileSync(unrelated, JSON.stringify({ version: 1, seeded: true, templates: [{ id: 'keep' }] }))
    await request({ op: 'setShowAll', showAll: true })
    await request({ op: 'setEntry', entry: 'goals', visible: false })
    await request({ op: 'reset' })
    expect(JSON.parse(readFileSync(unrelated, 'utf8'))).toEqual({
      version: 1,
      seeded: true,
      templates: [{ id: 'keep' }]
    })
  })
})
