import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DotTurnEvent, DotTurnRequest } from '@shared/dotTarget'
import { DotAdapter } from './DotAdapter'

function setupDot(rpc: (req: DotTurnRequest) => Promise<unknown>) {
  let emit: (event: DotTurnEvent) => void = () => undefined
  vi.stubGlobal('window', { electron: { dot: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    rpc: vi.fn(rpc)
  } } })
  const adapter = new DotAdapter()
  return { adapter, emit: (event: DotTurnEvent) => emit(event) }
}

afterEach(() => vi.unstubAllGlobals())

describe('DotAdapter post-acceptance error classification', () => {
  it('classifies reply-wait failures after sent as no-reply so room turns do not double-send', async () => {
    let rejectRpc!: (error: Error) => void
    const { adapter, emit } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise((_resolve, reject) => { rejectRpc = reject })
      : Promise.resolve({ ok: true, data: null }))
    const onAccepted = vi.fn()
    const sending = adapter.sendMessage({ accountId: 'acc', conversationId: 'room-turn-1', text: 'hi', onAccepted })
    await vi.waitFor(() => expect(rejectRpc).toBeTypeOf('function'))
    const turnId = (adapter as unknown as { pendingTurns: Map<string, { id: string }> }).pendingTurns.get('acc')!.id
    emit({ type: 'sent', accountId: 'acc', turnId })
    expect(onAccepted).toHaveBeenCalledOnce()
    rejectRpc(new Error('socket closed'))
    await expect(sending).rejects.toMatchObject({ code: 'no-reply' })
  })

  it('preserves AbortError name with no-reply code when aborted after acceptance, and network before acceptance', async () => {
    const controller = new AbortController()
    let rejectRpc!: (error: Error) => void
    const { adapter, emit } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise((_resolve, reject) => { rejectRpc = reject })
      : Promise.resolve({ ok: true, data: null }))
    const sending = adapter.sendMessage({ accountId: 'acc', conversationId: 'room-turn-2', text: 'hi', signal: controller.signal })
    await vi.waitFor(() => expect(rejectRpc).toBeTypeOf('function'))
    const turnId = (adapter as unknown as { pendingTurns: Map<string, { id: string }> }).pendingTurns.get('acc')!.id
    emit({ type: 'sent', accountId: 'acc', turnId })
    controller.abort()
    await expect(sending).rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })

    const preAbort = new AbortController()
    const { adapter: early } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise(() => undefined)
      : Promise.resolve({ ok: true, data: null }))
    const earlySend = early.sendMessage({ accountId: 'acc', conversationId: 'bot', text: 'hi', signal: preAbort.signal })
    preAbort.abort()
    await expect(earlySend).rejects.toMatchObject({ name: 'AbortError', code: 'network' })
  })
})

describe('DotAdapter openLogin status consistency (#269)', () => {
  it('keeps online status when a confirmed login event arrives before a late openLogin IPC rejection', async () => {
    let emit: (event: DotTurnEvent) => void = () => undefined
    const openLogin = vi.fn(async () => {
      emit({
        type: 'login',
        accountId: 'acc_269',
        signedIn: true,
        handle: 'dot@example.com',
        displayName: 'Dot'
      })
      throw new Error("Error invoking remote method 'bothub:dot:open-login': Error: ERR_FAILED (-2) loading 'https://chatgpt.com/dots'")
    })
    vi.stubGlobal('window', { electron: { dot: {
      onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
      openLogin
    } } })
    const adapter = new DotAdapter()

    await expect(adapter.openLogin('acc_269')).resolves.toBe('online')
    expect(adapter.getStatus('acc_269')).toBe('online')
  })
})
