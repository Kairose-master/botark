import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const existsSync = vi.hoisted(() => vi.fn<(path: string) => boolean>())
const createFromPath = vi.hoisted(() => vi.fn())

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync }
})
vi.mock('electron', () => ({ nativeImage: { createFromPath } }))

const originalResourcesPath = process.resourcesPath

beforeEach(() => {
  existsSync.mockReset()
  createFromPath.mockReset()
  createFromPath.mockImplementation((path: string) => ({ path, isEmpty: () => false }))
  vi.resetModules()
})

afterEach(() => {
  Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true })
})

describe('getAppWindowIcon', () => {
  it('prefers the packaged extraResources icon under process.resourcesPath', async () => {
    const resourcesPath = '/tmp/BotArk.AppImage.resources'
    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true })
    existsSync.mockImplementation((path) => path === join(resourcesPath, 'icon.png'))

    const { getAppWindowIcon } = await import('./appIcon')
    const icon = getAppWindowIcon()

    expect(createFromPath).toHaveBeenCalledWith(join(resourcesPath, 'icon.png'))
    expect(icon).toEqual({ path: join(resourcesPath, 'icon.png'), isEmpty: expect.any(Function) })
    expect(getAppWindowIcon()).toBe(icon)
    expect(createFromPath).toHaveBeenCalledTimes(1)
  })

  it('falls back to the repository build/icon.png when running unpackaged', async () => {
    Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true })
    const devIcon = join(process.cwd(), 'build/icon.png')
    existsSync.mockImplementation((path) => path === devIcon)

    const { getAppWindowIcon } = await import('./appIcon')
    expect(getAppWindowIcon()).toEqual({ path: devIcon, isEmpty: expect.any(Function) })
  })

  it('degrades to undefined when no icon file exists', async () => {
    Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true })
    existsSync.mockReturnValue(false)

    const { getAppWindowIcon } = await import('./appIcon')
    expect(getAppWindowIcon()).toBeUndefined()
    expect(createFromPath).not.toHaveBeenCalled()
  })
})
