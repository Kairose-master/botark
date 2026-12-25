import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { PROJECTS_CHANNEL } from '@shared/projects'

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  showOpenDialog: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  app: { getPath: () => tmpdir() }
}))

import { registerProjectsIpc, setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

const mainFrame = { name: 'main' }
const sender = { mainFrame }
let destroyed = false
const win = { webContents: sender, isDestroyed: () => destroyed }
let base: string
let folder: string
let store: ProjectStore

function handler(): (event: unknown, request: unknown) => Promise<unknown> {
  const call = mocks.handle.mock.calls.find((c) => c[0] === PROJECTS_CHANNEL)
  if (!call) throw new Error('projects IPC not registered')
  return call[1]
}

beforeEach(async () => {
  mocks.handle.mockReset()
  mocks.showOpenDialog.mockReset()
  destroyed = false
  base = await realpath(await mkdtemp(join(tmpdir(), 'project-ipc-')))
  folder = join(base, 'home', 'site')
  await mkdir(folder, { recursive: true })
  store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
  setProjectStoreForTests(store)
  registerProjectsIpc(() => win as unknown as BrowserWindow)
})
afterEach(async () => {
  setProjectStoreForTests(undefined)
  await rm(base, { recursive: true, force: true })
})

describe('projects IPC', () => {
  it('only answers the main window’s main frame', async () => {
    const list = { op: 'list' }
    await expect(handler()({ sender, senderFrame: mainFrame }, list)).resolves.toEqual(store.snapshot())
    for (const event of [
      { sender, senderFrame: { name: 'subframe' } },
      { sender, senderFrame: null },
      { sender },
      { sender: { mainFrame }, senderFrame: mainFrame },
      { sender: { mainFrame: {} }, senderFrame: {} }
    ]) {
      await expect(handler()(event, list)).rejects.toThrow('Desktop window required')
    }
    destroyed = true
    await expect(handler()({ sender, senderFrame: mainFrame }, list)).rejects.toThrow('Desktop window required')
  })

  it('refuses requests that are not objects', async () => {
    for (const request of [null, undefined, 'list', 42, ['list']]) {
      await expect(handler()({ sender, senderFrame: mainFrame }, request)).rejects.toThrow()
    }
  })

  it('adds a source only from the native dialog, never from a path the renderer sends', async () => {
    const project = store.create('P')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await handler()({ sender, senderFrame: mainFrame }, { op: 'addSource', id: project.id, kind: 'folder', path: '/etc' })
    expect(store.snapshot().projects[0]!.sources).toEqual([])

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [folder] })
    await handler()({ sender, senderFrame: mainFrame }, { op: 'addSource', id: project.id, kind: 'folder', path: '/etc' })
    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(win, expect.objectContaining({ properties: ['openDirectory'] }))
    expect(store.snapshot().projects[0]!.sources.map((s) => [s.path, s.kind])).toEqual([[folder, 'folder']])
  })

  it('treats an unknown source kind as a file pick', async () => {
    const project = store.create('P')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [folder] })
    await expect(handler()({ sender, senderFrame: mainFrame }, { op: 'addSource', id: project.id, kind: 'anything' }))
      .rejects.toThrow('Choose a file')
    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(win, expect.objectContaining({ properties: ['openFile'] }))
    expect(store.snapshot().projects[0]!.sources).toEqual([])
  })

  it('cannot set a source path through update', async () => {
    const project = store.create('P')
    await handler()({ sender, senderFrame: mainFrame }, {
      op: 'update', id: project.id, name: 'Q', sources: [{ id: 's', path: '/', kind: 'folder', label: 'root' }]
    })
    expect(store.snapshot().projects[0]).toMatchObject({ name: 'Q', sources: [] })
  })
})
