import { mkdtempSync, rmSync } from 'node:fs'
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
  isLoadingMainFrame: () => true,
  send: (channel: string, payload: unknown) => {
    sent.push({ channel, payload })
  }
}
const win = {
  isDestroyed: () => false,
  webContents
}

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return userDataDir.current
      return userDataDir.current
    }
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) => {
      handlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    }
  },
  powerMonitor: undefined
}))

import {
  SCHEDULES_CHANNEL,
  SCHEDULES_CHANGED_CHANNEL,
  SCHEDULES_DISPATCH_CHANNEL,
  SCHEDULE_PROMPT_MAX,
  type SchedulesStateView
} from '@shared/schedules'
import {
  notifySchedulesRendererUnavailable,
  registerSchedulesIpc,
  resetSchedulesForTests,
  startSchedules,
  stopSchedules
} from './schedulesIpc'

function invoke(raw: unknown, event: unknown = { sender: webContents, senderFrame: mainFrame }): Promise<SchedulesStateView> {
  return Promise.resolve(handlers.get(SCHEDULES_CHANNEL)!(event, raw) as SchedulesStateView)
}

describe('schedulesIpc', () => {
  beforeEach(() => {
    userDataDir.current = mkdtempSync(join(tmpdir(), 'botark-sched-ipc-'))
    handlers.clear()
    sent.length = 0
    resetSchedulesForTests()
    registerSchedulesIpc(() => win as never)
  })

  afterEach(() => {
    stopSchedules()
    resetSchedulesForTests()
    rmSync(userDataDir.current, { recursive: true, force: true })
  })

  it('requires the main desktop window and main frame on every call', async () => {
    await expect(invoke({ op: 'list' }, { sender: {}, senderFrame: mainFrame })).rejects.toThrow('Desktop window required')
    await expect(invoke({ op: 'list' }, { sender: webContents, senderFrame: {} })).rejects.toThrow('Desktop window required')
    await expect(invoke({ op: 'list' }, { sender: webContents, senderFrame: undefined })).rejects.toThrow('Desktop window required')
  })

  it('validates inputs, caps prompt length, and rejects unknown operations', async () => {
    await expect(invoke({ op: 'exec', command: 'echo hi' })).rejects.toThrow(TypeError)
    await expect(
      invoke({
        op: 'create',
        draft: {
          name: 'Bad',
          target: { kind: 'bot', id: 'b1' },
          prompt: 'x'.repeat(SCHEDULE_PROMPT_MAX + 1),
          schedule: { kind: 'daily', time: '09:00' },
          timezone: 'UTC'
        }
      })
    ).rejects.toThrow(/Prompt/)
    await expect(
      invoke({
        op: 'create',
        draft: {
          name: 'Bad TZ',
          target: { kind: 'bot', id: 'b1' },
          prompt: 'hi',
          schedule: { kind: 'daily', time: '09:00' },
          timezone: 'Fake/Zone'
        }
      })
    ).rejects.toThrow(/IANA/)
    await expect(
      invoke({
        op: 'create',
        draft: {
          name: 'Bad cron',
          target: { kind: 'bot', id: 'b1' },
          prompt: 'hi',
          schedule: { kind: 'cron', expression: '99 * * * *' },
          timezone: 'UTC'
        }
      })
    ).rejects.toThrow(/cron/i)
  })

  it('supports CRUD, broadcasts state changes, and dispatches due runs to the renderer', async () => {
    startSchedules()
    const empty = await invoke({ op: 'list' })
    expect(empty.schedules).toEqual([])

    const created = await invoke({
      op: 'create',
      draft: {
        name: 'Soon',
        target: { kind: 'bot', id: 'bot-1' },
        prompt: 'Ping',
        schedule: { kind: 'once', at: new Date(Date.now() + 30_000).toISOString() },
        timezone: 'UTC'
      }
    })
    expect(created.schedules).toHaveLength(1)
    const id = created.schedules[0]!.id
    expect(sent.some((m) => m.channel === SCHEDULES_CHANGED_CHANNEL)).toBe(true)

    await invoke({ op: 'rendererReady' })
    const due = await invoke({
      op: 'update',
      id,
      draft: {
        name: 'Due now',
        target: { kind: 'bot', id: 'bot-1' },
        prompt: 'Ping now',
        schedule: { kind: 'once', at: new Date(Date.now() - 5_000).toISOString() },
        timezone: 'UTC',
        missedRunPolicy: 'catch-up',
        graceMinutes: 15
      }
    })
    await Promise.resolve()
    expect(due.schedules[0]!.enabled).toBe(false)

    const dispatchMsg = sent.find((m) => m.channel === SCHEDULES_DISPATCH_CHANNEL)
    expect(dispatchMsg).toBeTruthy()
    const payload = dispatchMsg!.payload as { scheduleId: string; runId: string }
    await invoke({
      op: 'completeRun',
      result: { scheduleId: payload.scheduleId, runId: payload.runId, status: 'ok' }
    })
    const after = await invoke({ op: 'list' })
    expect(after.history[id]![0]!.status).toBe('ok')

    notifySchedulesRendererUnavailable()
    await invoke({ op: 'setEnabled', id, enabled: false })
    await invoke({ op: 'delete', id })
    expect((await invoke({ op: 'list' })).schedules).toHaveLength(0)
  })
})
