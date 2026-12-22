import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const userDataDir = { current: '' }
const handlers = new Map<string, (event: unknown, raw: unknown) => unknown>()
const sent: Array<{ channel: string; payload: unknown }> = []
const mainFrame = { id: 1 }
const webContents = {
  mainFrame,
  isDestroyed: () => false,
  send: (channel: string, payload: unknown) => {
    sent.push({ channel, payload })
  }
}
const win = { isDestroyed: () => false, webContents }

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir.current },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) => {
      handlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    }
  }
}))

import { OUTBOX_CHANNEL, OUTBOX_CHANGED_CHANNEL, type OutboxStateView } from '@shared/outbox'
import { notifyOutboxRendererUnavailable, registerOutboxIpc, resetOutboxForTests } from './outboxIpc'

function invoke(raw: unknown, event: unknown = { sender: webContents, senderFrame: mainFrame }): Promise<OutboxStateView> {
  return Promise.resolve(handlers.get(OUTBOX_CHANNEL)!(event, raw) as OutboxStateView)
}

describe('outboxIpc', () => {
  beforeEach(() => {
    userDataDir.current = mkdtempSync(join(tmpdir(), 'botark-outbox-ipc-'))
    handlers.clear()
    sent.length = 0
    resetOutboxForTests()
    registerOutboxIpc(() => win as never)
  })

  afterEach(() => {
    resetOutboxForTests()
    rmSync(userDataDir.current, { recursive: true, force: true })
  })

  it('requires the primary desktop window main frame on every request', async () => {
    await expect(invoke({ op: 'list' }, { sender: {}, senderFrame: mainFrame })).rejects.toThrow('Desktop window required')
    await expect(invoke({ op: 'list' }, { sender: webContents, senderFrame: {} })).rejects.toThrow('Desktop window required')
    await expect(invoke({ op: 'list' }, { sender: webContents, senderFrame: undefined })).rejects.toThrow('Desktop window required')
  })

  it('validates requests, persists to userData/outbox.json, and broadcasts changes', async () => {
    await expect(invoke({ op: 'nuke' })).rejects.toThrow(TypeError)
    const view = await invoke({
      op: 'enqueue',
      draft: { id: 'out_ipc_1', target: { kind: 'bot', botId: 'b1', accountId: 'a1' }, text: 'Queued hello' }
    })
    expect(view.queues[0]?.items[0]?.text).toBe('Queued hello')
    expect(statSync(join(userDataDir.current, 'outbox.json'))).toBeDefined()
    expect(sent.some((entry) => entry.channel === OUTBOX_CHANGED_CHANNEL)).toBe(true)

    await invoke({ op: 'claim', id: 'out_ipc_1' })
    notifyOutboxRendererUnavailable()
    const afterReload = await invoke({ op: 'rendererReady' })
    expect(afterReload.queues[0]?.paused?.reason).toBe('interrupted')
    expect(afterReload.queues[0]?.items[0]?.status).toBe('paused')
  })
})
