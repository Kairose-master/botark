import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { AdapterListener, OutgoingMessage, PlatformAdapter } from '@adapters/types'
import { AdapterError } from '@adapters/types'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { addRoom, submitBrief, useRooms } from './roomStore'

const originalWindow = (globalThis as { window?: unknown }).window

function restoreWindow() {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = originalWindow
}

describe('Hermes adapter acceptance', () => {
  afterEach(restoreWindow)

  it('passes the accepted session id to onAccepted', async () => {
    let emit!: (event: HermesTurnEvent) => void
    ;(globalThis as { window?: unknown }).window = { electron: { hermes: {
      onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
      rpc: async (request: { accountId: string; requestId?: string }) => {
        emit({ type: 'accepted', accountId: request.accountId, requestId: request.requestId!, sessionId: 'sess_accepted' })
        return { ok: false, status: 502, message: 'Fixture stream disconnected' }
      }
    } } }
    const accepted = vi.fn()
    await expect(new HermesAdapter().sendMessage({
      accountId: 'acc', conversationId: 'room-turn-1', text: 'hi', onAccepted: accepted
    })).rejects.toThrow('Fixture stream disconnected')
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(accepted).toHaveBeenCalledWith('sess_accepted')
  })
})

describe('Collaboration room Hermes session from acceptance', () => {
  // The registry rejects duplicates, so the fakes are registered once and steered per test.
  let acceptedSessionId = ''
  let sent: OutgoingMessage[] = []
  const listeners = new Set<AdapterListener>()
  const base = {
    listAccounts: async () => [],
    connect: async () => 'online' as const,
    disconnect: async () => undefined,
    getStatus: () => 'online' as const,
    subscribe: (l: AdapterListener) => { listeners.add(l); return () => { listeners.delete(l) } },
    onMessage: () => () => undefined
  }
  // Hermes accepts the turn (with its session id) but the stream fails before any reply.
  if (!adapterRegistry.has('hermes')) adapterRegistry.register({
    ...base,
    id: 'hermes',
    name: 'Hermes',
    sendMessage: async (msg) => {
      sent.push(msg)
      msg.onAccepted?.(acceptedSessionId)
      throw new AdapterError('network', 'Fixture stream disconnected')
    }
  } satisfies PlatformAdapter)
  if (!adapterRegistry.has('hark')) adapterRegistry.register({
    ...base,
    id: 'hark',
    name: 'Hark',
    sendMessage: async () => { throw new AdapterError('network', 'unused') }
  } satisfies PlatformAdapter)

  beforeEach(() => {
    useRooms.setState({ rooms: [], speakers: {}, turnProgress: {}, errors: {}, externalAudiences: {} })
    ;(globalThis as { window?: unknown }).window = { electron: {} }
  })

  afterEach(restoreWindow)

  function setup(sessionId: string) {
    acceptedSessionId = sessionId
    sent = []
    useBotStore.setState({
      bots: [
        { id: 'bot_hermes', name: 'Hermes', platformId: 'hermes', accountIds: ['acc_he'], activeAccountId: 'acc_he' } as Bot,
        { id: 'bot_hark', name: 'Hark 1', platformId: 'hark', accountIds: ['acc_h1'], activeAccountId: 'acc_h1' } as Bot
      ],
      accounts: {
        acc_he: { id: 'acc_he', platformId: 'hermes', displayName: 'Hermes', handle: 'he', status: 'online' },
        acc_h1: { id: 'acc_h1', platformId: 'hark', displayName: 'Hark 1', handle: 'h', status: 'online' }
      }
    })
  }

  const hermesMember = (roomId: string) =>
    useRooms.getState().rooms.find((r) => r.id === roomId)!.members.find((m) => m.botId === 'bot_hermes')!

  it('remembers the accepted Hermes session id even when no reply completes', async () => {
    setup('sess_accepted')
    const room = addRoom('Hermes room', ['bot_hermes', 'bot_hark'], 'auto', 2)
    await submitBrief(room.id, '@Hermes hi')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.sessionId).toBeUndefined()
    expect(hermesMember(room.id).sessionId).toBe('sess_accepted')
  })

  it('resets context framing when acceptance reports a rotated session', async () => {
    setup('sess_rotated')
    const room = addRoom('Hermes room', ['bot_hermes', 'bot_hark'], 'auto', 2)
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === room.id ? {
        ...r,
        members: r.members.map((m) => m.botId === 'bot_hermes'
          ? { ...m, sessionId: 'sess_old', cursor: 3, briefKey: 'stale' }
          : m)
      } : r)
    }))
    await submitBrief(room.id, '@Hermes hi')
    expect(sent[0]?.sessionId).toBe('sess_old')
    const member = hermesMember(room.id)
    expect(member.sessionId).toBe('sess_rotated')
    expect(member.cursor).toBe(0)
    expect(member.briefKey).toBeUndefined()
  })
})
