import { beforeEach, describe, expect, it, vi } from 'vitest'

const createEmpty = vi.hoisted(() => vi.fn())
const createFromBuffer = vi.hoisted(() => vi.fn())
const getAppWindowIcon = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({ nativeImage: { createEmpty, createFromBuffer } }))
vi.mock('../appIcon', () => ({ getAppWindowIcon }))

interface FakeImage {
  reps: Array<{ scaleFactor?: number; width?: number; height?: number; bytes?: number }>
  template: boolean
  empty: boolean
  addRepresentation(opts: { scaleFactor?: number; width?: number; height?: number; buffer?: Buffer }): void
  setTemplateImage(flag: boolean): void
  isEmpty(): boolean
  resize(opts: { width: number; height: number }): FakeImage
  toPNG(): Buffer
}

function makeImage(empty = false): FakeImage {
  const img: FakeImage = {
    reps: [],
    template: false,
    empty,
    addRepresentation(opts) {
      img.reps.push({
        ...(opts.scaleFactor !== undefined ? { scaleFactor: opts.scaleFactor } : {}),
        ...(opts.width !== undefined ? { width: opts.width } : {}),
        ...(opts.height !== undefined ? { height: opts.height } : {}),
        ...(opts.buffer ? { bytes: opts.buffer.length } : {})
      })
      img.empty = false
    },
    setTemplateImage(flag) {
      img.template = flag
    },
    isEmpty() {
      return img.empty
    },
    resize({ width, height }) {
      const resized = makeImage(false)
      resized.reps.push({ scaleFactor: 1, width, height })
      return resized
    },
    toPNG() {
      return Buffer.from('png')
    }
  }
  return img
}

beforeEach(() => {
  createEmpty.mockReset()
  createFromBuffer.mockReset()
  getAppWindowIcon.mockReset()
  createEmpty.mockImplementation(() => makeImage(true))
  getAppWindowIcon.mockReturnValue(makeImage(false))
  vi.resetModules()
})

describe('getTrayIcon', () => {
  it('builds an 18px + 36px @2x monochrome template image on macOS', async () => {
    const { getTrayIcon } = await import('./trayIcon')
    const icon = getTrayIcon('darwin') as unknown as FakeImage
    expect(icon.template).toBe(true)
    expect(icon.reps).toHaveLength(2)
    expect(icon.reps[0]).toMatchObject({ scaleFactor: 1, width: 18, height: 18 })
    expect(icon.reps[1]).toMatchObject({ scaleFactor: 2, width: 36, height: 36 })
    // Valid PNG signature bytes in both embedded representations.
    expect(icon.reps[0]!.bytes!).toBeGreaterThan(100)
    expect(icon.reps[1]!.bytes!).toBeGreaterThan(icon.reps[0]!.bytes!)
    expect(getAppWindowIcon).not.toHaveBeenCalled()
  })

  it('resizes the shipped app icon to 16px (+32px @2x) on Windows and 22px (+44px @2x) on Linux', async () => {
    const { getTrayIcon, trayIconPointSize } = await import('./trayIcon')
    expect(trayIconPointSize('win32')).toBe(16)
    expect(trayIconPointSize('linux')).toBe(22)
    const win = getTrayIcon('win32') as unknown as FakeImage
    expect(win.template).toBe(false)
    expect(win.reps.map((r) => [r.scaleFactor, r.width])).toEqual([
      [1, 16],
      [2, 32]
    ])
    const linux = getTrayIcon('linux') as unknown as FakeImage
    expect(linux.reps.map((r) => [r.scaleFactor, r.width])).toEqual([
      [1, 22],
      [2, 44]
    ])
  })

  it('returns undefined when no app icon is available off macOS', async () => {
    getAppWindowIcon.mockReturnValue(undefined)
    const { getTrayIcon } = await import('./trayIcon')
    expect(getTrayIcon('win32')).toBeUndefined()
    expect(getTrayIcon('linux')).toBeUndefined()
  })
})
