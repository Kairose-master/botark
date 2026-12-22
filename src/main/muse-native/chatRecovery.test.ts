import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { MUSE_STREAM_SUPERSEDED, MuseChatChannel, streamChat } from './chat'
import { historyAssistants, historyAssistantsAfterTurn, parseHistoryTranscript, parseMediaParts, parseRichWidgets } from './chatExtractors'
import { MuseGatewayError, type MuseNativeGateway, type SubscriptionHandle } from './gateway'

class FakeGateway extends EventEmitter {
  ready = true
  subscribeCount = 0
  historyCalls = 0
  historyPayload: unknown = { events: [] }
  private activeSubDone?: () => void
  private activeSubEmit?: (e: Record<string, unknown>) => void
  blockReopen = false
  readonly requests: Array<{ method: string; params: unknown }> = []

  isReady(): boolean {
    return this.ready
  }

  async connect(): Promise<void> {
    this.ready = true
  }

  async subscribe(
    method: string,
    _params: Record<string, unknown>,
    onEvent: (e: Record<string, unknown>) => void,
    _signal?: AbortSignal,
    onDispatched?: () => void
  ): Promise<SubscriptionHandle> {
    if (method === 'chat.stream') {
      onDispatched?.()
      return {
        ack: Promise.resolve({ session_id: 'sess_1', message_id: 'usr_1' }),
        done: Promise.resolve(),
        cancel: () => undefined
      }
    }
    if (this.blockReopen && this.subscribeCount > 0) {
      throw new Error('offline')
    }
    this.subscribeCount += 1
    this.activeSubEmit = onEvent
    let resolveDone!: () => void
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    this.activeSubDone = resolveDone
    return {
      ack: Promise.resolve({ ok: true }),
      done,
      cancel: () => resolveDone()
    }
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    if (method === 'chat.history') {
      this.historyCalls += 1
      return this.historyPayload
    }
    return {}
  }

  endChatSubscribe(): void {
    this.activeSubDone?.()
  }

  pushChatEvent(name: string, payload: Record<string, unknown>, seq = 0): void {
    this.activeSubEmit?.({ type: 'event', event: name, seq, payload })
  }
}

describe('Muse browser cards', () => {
  it('merges top-level tool blocks with nested UI widgets even without preview identifiers', () => {
    const widgets = parseRichWidgets({
      content: [
        { type: 'text', text: 'Google opened.' },
        { type: 'tool_use', id: 'call-1', name: 'mcp__web_browser__open_url', input: { url: 'https://google.com' } },
        { type: 'ui_widget', widget: { kind: 'browser_task', data: { status: 'Completed', title: 'Google' } } },
        { type: 'ui_widget', data: { computer_use: { title: 'Cloud desktop', status: 'running' } } },
        { type: 'tool_use', id: 'call-2', name: 'web_search', input: { url: 'https://example.com' } }
      ]
    })
    expect(widgets).toHaveLength(2)
    expect(widgets[0]).toMatchObject({
      kind: 'session_card', cardType: 'browser', url: 'https://google.com', status: 'Completed', title: 'Google',
      taskId: undefined, previewSha256: undefined
    })
    expect(widgets[1]).toMatchObject({ kind: 'session_card', cardType: 'computer', title: 'Cloud desktop' })
  })

  it('keeps screenshot references separate from the page URL and preserves distinct tasks', () => {
    const widgets = parseRichWidgets({ content: [
      { type: 'ui_widget', widget_id: 'browser-widget', widget: { kind: 'browser_task', data: {
        page_url: 'https://google.com', preview: { url: '/api/computer/previews/task-1/frame-1' }
      } } },
      { kind: 'browser_task', task_id: 'task-2', screenshot: { image_url: 'https://muse.ai/previews/other.png' } }
    ] })
    expect(widgets).toMatchObject([
      { widgetId: 'browser-widget', taskId: 'task-1', previewSha256: 'frame-1', url: 'https://google.com' },
      { taskId: 'task-2', previewSrc: 'https://muse.ai/previews/other.png', url: undefined }
    ])
  })

  it('retains an embedded widget screenshot when it has no screenshot reference', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII='
    const [row] = parseHistoryTranscript({ messages: [{ id: 'reply', role: 'assistant', content: [
      { type: 'ui_widget', widget: { kind: 'browser_task', data: { screenshot: { image_base64: png } } } }
    ] }] })
    expect(row?.richWidgets).toMatchObject([{ cardType: 'browser', previewSrc: `data:image/png;base64,${png}` }])
  })

  it('streams and enriches one card across a tool call, result, and presentation', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const update = vi.fn()
    const turn = streamChat(gateway, channel, {
      text: 'Open Google', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, update, { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.pushChatEvent('tool_use', { session_id: 'sess_1', id: 'call-1', name: 'browser_navigate' })
      fake.pushChatEvent('delta.message_start', { message_id: 'bot_1' })
      expect(update.mock.lastCall?.[0].richWidgets).toMatchObject([{ cardType: 'browser', status: '正在工作' }])

      fake.pushChatEvent('tool_result', {
        tool_use_id: 'call-1',
        content: [{ type: 'text', text: JSON.stringify({
          task: { id: 'web-1', current_url: 'https://google.com' },
          screenshot: { image_hash: 'frame-old' }
        }) }]
      })
      expect(update.mock.lastCall?.[0].richWidgets).toMatchObject([{ taskId: 'web-1', previewSha256: 'frame-old' }])

      fake.pushChatEvent('browser.completed', {
        session_id: 'another-session', message_id: 'bot_1', task_id: 'other-task', preview_sha256: 'wrong-frame'
      })
      fake.pushChatEvent('ui_widget', {
        message_id: 'bot_1', widget: { kind: 'browser_task', data: { taskId: 'web-1', title: 'Google' } }
      })
      fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', status: 'completed', content: [
        { type: 'text', text: 'Google opened.' },
        { type: 'ui_widget', data: { browser: { task_id: 'web-1', preview_sha256: 'frame-final' } } }
      ] })
      const result = await turn
      expect(result.text).toBe('Google opened.')
      expect(result.richWidgetsByMessageId['bot_1']).toMatchObject([{
        kind: 'session_card', cardType: 'browser', title: 'Google', taskId: 'web-1',
        previewSha256: 'frame-final', url: 'https://google.com', status: 'Completed'
      }])
    } finally {
      channel.stop()
    }
  })

  it('keeps browser metadata attached to the referenced reply when hydrating and reconciling history', () => {
    const raw = { result: { events: [
      { event: 'message.user', message_id: 'user-1', content: 'Open Google' },
      { event: 'tool_call.started', message_id: 'reply-1', payload: { tool: { id: 'call-1', name: 'open_url' } } },
      { event: 'message.assistant', message_id: 'reply-1', content: [{ type: 'text', text: 'Google is open.' }] },
      { event: 'message.assistant', message_id: 'reply-2', content: 'Anything else?' },
      { event: 'tool_call.completed', tool_id: 'call-1', result: { task: { id: 'task-1' }, preview_sha256: 'frame-1' } },
      { event: 'message.user', message_id: 'user-2', content: 'What time is it?' },
      { event: 'message.assistant', message_id: 'reply-3', content: 'It is 9 AM.' }
    ] } }
    const expected = [{ kind: 'session_card', cardType: 'browser', taskId: 'task-1', previewSha256: 'frame-1', status: 'Completed' }]
    const history = parseHistoryTranscript(raw)
    expect(history.filter((row) => row.richWidgets?.length)).toMatchObject([{
      id: 'muse_native_reply-1', text: 'Google is open.', richWidgets: expected
    }])
    const recovered = historyAssistantsAfterTurn(raw, { ackUserMessageId: 'user-1', turnStartedAtMs: Date.now() })
    expect(recovered.filter((row) => row.richWidgets?.length)).toMatchObject([{
      id: 'reply-1', text: 'Google is open.', richWidgets: expected
    }])
  })

  it('keeps the newest frame when reconciliation returns older widget metadata', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const turn = streamChat(gateway, channel, {
      text: 'Open Google', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.historyPayload = { events: [
        { event: 'message.assistant', message_id: 'bot_1', seq: 2, content: 'Google is open.',
          widgets: [{ kind: 'browser_task', task_id: 'task-1', preview_sha256: 'older' }] }
      ] }
      fake.pushChatEvent('browser.completed', {
        session_id: 'sess_1', message_id: 'bot_1', task_id: 'task-1', preview_sha256: 'newest'
      }, 3)
      fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', display_text: 'Google is open.' }, 4)
      const result = await turn
      expect(result.richWidgetsByMessageId['bot_1']).toMatchObject([{ taskId: 'task-1', previewSha256: 'newest' }])
    } finally {
      channel.stop()
    }
  })
})

describe('streamChat subscription recovery', () => {
  it('clears gapTimer when chat.subscribe reopens while silent (e.g. waiting for Sentinel approval)', async () => {
    const gw = new FakeGateway()
    const channel = new MuseChatChannel(gw as unknown as MuseNativeGateway)
    const updates: Array<{ text: string; done: boolean }> = []

    const turnPromise = streamChat(
      gw as unknown as MuseNativeGateway,
      channel,
      { text: 'upload file', nodeId: 'dev_1', sessionId: 'sess_1' },
      (u) => updates.push({ text: u.text, done: u.done }),
      { recoverMs: 80, settleMs: 30, timeoutMs: 3000 }
    )

    // Let chat.stream ack settle.
    await new Promise((r) => setTimeout(r, 20))
    // Server resets chat.subscribe while WS stays open; MuseChatChannel auto-reopens it.
    gw.endChatSubscribe()

    // Wait LONGER than recoverMs (80ms) with ZERO chat events (simulating waiting for user approval).
    await new Promise((r) => setTimeout(r, 160))
    expect(gw.subscribeCount).toBeGreaterThanOrEqual(2)

    // Now user approves and assistant finishes.
    gw.pushChatEvent('delta.message_done', {
      session_id: 'sess_1',
      message_id: 'asst_1',
      status: 'completed',
      display_text: 'Screenshot uploaded to issue #41.'
    })

    const res = await turnPromise
    expect(res.text).toBe('Screenshot uploaded to issue #41.')
    expect(updates.some((u) => u.done && u.text.includes('Screenshot uploaded'))).toBe(true)
    channel.stop()
  })

  it('backfills missed reply from chat.history even when order was empty before disconnect', async () => {
    const gw = new FakeGateway()
    const channel = new MuseChatChannel(gw as unknown as MuseNativeGateway)
    const now = Date.now()
    gw.historyPayload = {
      events: [
        {
          event_name: 'message.assistant',
          message_id: 'asst_missed',
          occurred_at_ms: now + 500,
          display_text: 'Recovered from history after reconnect.',
          payload: { status: 'completed' }
        }
      ]
    }

    const turnPromise = streamChat(
      gw as unknown as MuseNativeGateway,
      channel,
      { text: 'run task', nodeId: 'dev_1', sessionId: 'sess_1' },
      () => undefined,
      { recoverMs: 250, settleMs: 30, timeoutMs: 3000 }
    )

    await new Promise((r) => setTimeout(r, 20))
    // Drop subscription before any assistant bubble started (order is empty []).
    gw.ready = false
    gw.endChatSubscribe()

    await new Promise((r) => setTimeout(r, 40))
    gw.ready = true
    gw.emit('phase', 'ready')

    const res = await turnPromise
    expect(gw.historyCalls).toBeGreaterThanOrEqual(1)
    expect(res.text).toBe('Recovered from history after reconnect.')
    channel.stop()
  })

  it('still fails with recovery error when gateway stays disconnected past recoverMs', async () => {
    const gw = new FakeGateway()
    const channel = new MuseChatChannel(gw as unknown as MuseNativeGateway)

    const turnPromise = streamChat(
      gw as unknown as MuseNativeGateway,
      channel,
      { text: 'hello', nodeId: 'dev_1', sessionId: 'sess_1' },
      () => undefined,
      { recoverMs: 60, settleMs: 30, timeoutMs: 3000 }
    )

    await new Promise((r) => setTimeout(r, 20))
    gw.ready = false
    gw.blockReopen = true
    gw.endChatSubscribe()

    await expect(turnPromise).rejects.toThrow('Muse gateway did not recover mid-reply')
    channel.stop()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('Muse turn ownership and deadline', () => {
  it.each(['connect', 'chat.subscribe', 'send ACK', 'send stream end'] as const)('applies the same deadline while waiting for %s', async (stage) => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const pending = new Promise<never>(() => undefined)
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    if (stage === 'connect') vi.spyOn(fake, 'connect').mockReturnValue(pending)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      if (stage === 'chat.subscribe' && args[0] === 'chat.subscribe') return pending
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      return { ack: stage === 'send ACK' ? pending : handle.ack, done: pending, cancel }
    })
    const abort = new AbortController()
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    try {
      await expect(streamChat(gateway, channel, { text: 'hello', nodeId: 'dev' }, vi.fn(), {
        timeoutMs: 30, signal: abort.signal
      })).rejects.toMatchObject({ code: 'timeout' })
      expect(channel.listenerCount('event')).toBe(0)
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
      expect(fake.requests).not.toContainEqual(expect.objectContaining({ method: 'chat.cancel' }))
      if (stage === 'send ACK' || stage === 'send stream end') expect(cancel).toHaveBeenCalledOnce()
    } finally {
      channel.stop()
    }
  })

  it('stops upstream once for an explicit Stop while the send ACK is still pending', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ack = deferred<Record<string, unknown>>()
    const dispatched = deferred<void>()
    const ctrl = new AbortController()
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      dispatched.resolve()
      return { ...handle, ack: ack.promise, cancel }
    })
    const onAck = vi.fn()
    const turn = streamChat(gateway, channel, { text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck }, vi.fn(), { signal: ctrl.signal })
    await dispatched.promise
    ctrl.abort()
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' })
    ack.resolve({ message_id: 'late', session_id: 'sess_1' })
    expect(fake.requests.filter((request) => request.method === 'chat.cancel')).toEqual([
      { method: 'chat.cancel', params: { session_id: 'sess_1' } }
    ])
    expect(onAck).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    channel.stop()
  })

  it('uses the send ACK to match early user and assistant events', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ack = deferred<Record<string, unknown>>()
    const dispatched = deferred<void>()
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      dispatched.resolve()
      return { ...handle, ack: ack.promise }
    })
    const update = vi.fn()
    const onAck = vi.fn()
    const turn = streamChat(gateway, channel, { text: 'hello', nodeId: 'dev', onAck }, update, { settleMs: 5, timeoutMs: 1000 })
    await dispatched.promise
    fake.pushChatEvent('message.user', { session_id: 'sess_1', message_id: 'other_user' })
    fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'other_reply', text: 'Wrong' })
    fake.pushChatEvent('message.user', { session_id: 'sess_1', message_id: 'own_user' })
    fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'own_reply', display_text: 'Right' })
    expect(onAck).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    ack.resolve({
      session_id: 123,
      message_id: { id: 'other_user' },
      result: { session_id: 'sess_1', message_id: 'own_user' }
    })
    await expect(turn).resolves.toMatchObject({ sessionId: 'sess_1', text: 'Right', assistantMessageIds: ['own_reply'] })
    expect(onAck).toHaveBeenCalledExactlyOnceWith('sess_1')
    channel.stop()
  })

  it.each([true, false])('validates ownership again before using a late Stop ACK (owner: %s)', async (ownsTurn) => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ack = deferred<Record<string, unknown>>()
    const dispatched = deferred<void>()
    const ctrl = new AbortController()
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      dispatched.resolve()
      return { ...handle, ack: ack.promise, cancel }
    })
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', canCancel: () => ownsTurn
    }, vi.fn(), { signal: ctrl.signal })
    await dispatched.promise
    ctrl.abort()
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' })
    expect(fake.requests).toEqual([])
    ack.resolve({ message_id: 'ack', session_id: 'assigned-session' })
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    expect(fake.requests).toEqual(ownsTurn ? [{ method: 'chat.cancel', params: { session_id: 'assigned-session' } }] : [])
    channel.stop()
  })

  it('keeps overlapping reconnect snapshots from duplicating deltas and applies shorter completed text', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const updates: string[] = []
    const row = (text: string, status: string, seq: number) => ({
      events: [{ event: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now(), seq, display_text: text, payload: { status } }]
    })
    fake.historyPayload = row('Hello world', 'streaming', 3)
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push(u.text), { settleMs: 5, timeoutMs: 2000 })
    await accepted.promise
    fake.pushChatEvent('delta.text_append', { message_id: 'bot_1', text: 'Hello ' }, 2)
    fake.endChatSubscribe()
    await vi.waitFor(() => expect(fake.subscribeCount).toBe(2))
    // Deltas may reach the new socket before the history request returns.
    fake.pushChatEvent('delta.text_append', { message_id: 'bot_1', text: ' there' }, 4)
    await vi.waitFor(() => expect(updates.at(-1)).toBe('Hello world there'))
    fake.pushChatEvent('delta.text_append', { message_id: 'bot_1', text: 'world' }, 3)
    expect(updates.at(-1)).toBe('Hello world there')
    expect(updates).not.toContain('Hello worldworld')
    fake.historyPayload = row('Hello', 'completed', 6)
    fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', display_text: 'Hello world there', status: 'completed' }, 5)
    await expect(turn).resolves.toMatchObject({ text: 'Hello' })
    expect(updates.at(-1)).toBe('Hello')
    channel.stop()
  })

  it('drops a history response that resolves after the turn was superseded', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ctrl = new AbortController()
    const accepted = deferred<void>()
    const history = deferred<unknown>()
    const historyStarted = deferred<void>()
    const request = vi.spyOn(fake, 'request').mockImplementation(async () => {
      historyStarted.resolve()
      return history.promise
    })
    const update = vi.fn()
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, update, { signal: ctrl.signal, settleMs: 5 })
    await accepted.promise
    fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', display_text: 'Original' })
    await historyStarted.promise
    ctrl.abort(MUSE_STREAM_SUPERSEDED)
    await expect(turn).rejects.toThrow('superseded')
    history.resolve({ events: [{ event: 'message.assistant', message_id: 'bot_1', display_text: 'Stale answer' }] })
    await Promise.resolve()
    expect(update).toHaveBeenCalledOnce()
    expect(request.mock.calls.every(([method]) => method !== 'chat.cancel')).toBe(true)
    channel.stop()
  })

  it('renders a generated image only once across tool completion and presentation carrier bubbles (#169)', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    const turn = streamChat(gateway, channel, {
      text: '生成1张公园的照片', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Magic，生成好了。' }, 2)
      fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Magic，生成好了。' }, 3)
      fake.pushChatEvent('delta.tool_start', { session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call', name: 'generate_image' }, 4)
      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call',
        result: { output_path: '/home/muse/workspace/generated/park.png', image_id: 'park_1' }
      }, 5)
      fake.pushChatEvent('delta.placeholder', { session_id: 'sess_1', message_id: 'bot_2', text: '公园的照片' }, 6)
      fake.pushChatEvent('delta.presentation', {
        session_id: 'sess_1', message_id: 'bot_2', display_text: '公园的照片',
        attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=live&se=9', image_id: 'park_1' }]
      }, 7)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '公园的照片',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/park.png', image_id: 'park_1' }]
      }, 8)
      fake.historyPayload = {
        events: [
          { event_name: 'message.user', message_id: 'usr_1', occurred_at_ms: Date.now(), payload: { display_text: '生成1张公园的照片' } },
          {
            event_name: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now() + 10,
            payload: { display_text: 'Magic，生成好了。', attachments: [{ type: 'image', path: 'workspace/generated/park.png', image_id: 'park_1' }] }
          },
          {
            event_name: 'message.assistant', message_id: 'bot_2', occurred_at_ms: Date.now() + 20,
            payload: { display_text: '公园的照片', attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=hist&se=10', image_id: 'park_1' }] }
          }
        ]
      }
      await turn
      const allImages = [...finalById.values()].flatMap((row) => row.media ?? [])
      expect(allImages.map((m) => m.path)).toEqual(['workspace/generated/park.png'])
    } finally {
      channel.stop()
    }
  })

  it('emits one image when the live stream presents on bot_2 first while history attaches tool/artifact media to bot_1 (#173)', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    const now = Date.now()
    const historyPayload = {
      events: [
        { event_name: 'message.user', message_id: 'usr_1', occurred_at_ms: now, payload: { display_text: '生成一只小狗在草坪上的图片' } },
        {
          event_name: 'tool_call.completed', message_id: 'bot_1', occurred_at_ms: now + 400,
          payload: { name: 'generate_image', result: { output_path: '/home/muse/workspace/generated/puppy.png', image_id: 'puppy_1' } }
        },
        {
          event_name: 'message.assistant', message_id: 'bot_1', occurred_at_ms: now + 500,
          payload: { display_text: '生成好了，Magic。', attachments: [{ type: 'image', path: 'workspace/generated/puppy.png', image_id: 'puppy_1' }] }
        },
        {
          event_name: 'message.assistant', message_id: 'bot_2', occurred_at_ms: now + 800,
          payload: {
            display_text: '小狗在草坪上',
            presentations: [{
              kind: 'artifact', artifact_id: 'art_puppy_hist',
              data: { title: '小狗在草坪上', mime_type: 'image/png', file_ref: { path: 'workspace/generated/puppy.png' } }
            }],
            attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=hist&se=10' }]
          }
        }
      ]
    }
    const turn = streamChat(gateway, channel, {
      text: '生成一只小狗在草坪上的图片', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '生成好了，Magic。' }, 2)
      fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '生成好了，Magic。' }, 3)
      fake.pushChatEvent('delta.placeholder', { session_id: 'sess_1', message_id: 'bot_2', text: '小狗在草坪上' }, 4)
      fake.pushChatEvent('delta.presentation', {
        session_id: 'sess_1', message_id: 'bot_2', display_text: '小狗在草坪上',
        attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=live&se=9', image_id: 'puppy_1' }]
      }, 5)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '小狗在草坪上',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/puppy.png', image_id: 'puppy_1' }]
      }, 6)
      fake.historyPayload = historyPayload
      await turn

      expect([...finalById.entries()].map(([id, row]) => [id, row.media?.map((m) => m.path) ?? []])).toEqual([
        ['bot_1', []],
        ['bot_2', ['workspace/generated/puppy.png']]
      ])
      const bot2History = (historyPayload.events[3] as { payload: Record<string, unknown> }).payload
      expect(parseMediaParts(bot2History).map((p) => p.path)).toEqual(['workspace/generated/puppy.png'])
      const hydrated = parseHistoryTranscript(historyPayload).filter((m) => m.role === 'bot')
      expect(hydrated.map((m) => [m.id, m.media?.map((p) => p.path) ?? []])).toEqual([
        ['muse_native_bot_1', ['workspace/generated/puppy.png']],
        ['muse_native_bot_2', []]
      ])
    } finally {
      channel.stop()
    }
  })

  it('clears the opening promise before retrying and drops retries after disposal', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const subscribe = vi.spyOn(fake, 'subscribe').mockRejectedValueOnce(new Error('temporary failure'))
    const resumed = vi.fn()
    channel.on('resumed', resumed)
    try {
      const first = channel.ensure()
      await Promise.all([
        expect(first).rejects.toThrow('temporary failure'),
        expect(channel.ensure()).rejects.toThrow('temporary failure')
      ])
      expect(subscribe).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1500)
      expect(subscribe).toHaveBeenCalledTimes(2)
      expect(resumed).toHaveBeenCalledOnce()
      fake.endChatSubscribe()
      channel.stop()
      await vi.advanceTimersByTimeAsync(3000)
      expect(subscribe).toHaveBeenCalledTimes(2)
      expect(fake.listenerCount('phase')).toBe(0)
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })
})

describe('streamChat post-reply settle (#237)', () => {
  it.each(['responding', 'working', 'waiting_for_subagents'] as const)(
    'settles after the post-reply grace when activity_code stays %s after delta.message_done, despite status heartbeats',
    async (activityCode) => {
      vi.useFakeTimers()
      const fake = new FakeGateway()
      const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
      const accepted = deferred<void>()
      const updates: Array<{ messageId: string; text: string; done: boolean }> = []
      const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
        text: 'room question', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
      }, (u) => updates.push({ messageId: u.messageId, text: u.text, done: u.done }), {
        settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000
      })
      try {
        await accepted.promise
        fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: activityCode }, 1)
        fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
        fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Room reply done.' }, 3)
        fake.pushChatEvent('delta.message_done', {
          session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Room reply done.'
        }, 4)
        expect(updates.at(-1)).toEqual({ messageId: 'bot_1', text: 'Room reply done.', done: true })

        // Repeated busy status heartbeats must not postpone the post-reply grace forever.
        await vi.advanceTimersByTimeAsync(40)
        fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: activityCode }, 5)
        await vi.advanceTimersByTimeAsync(40)
        fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: activityCode }, 6)
        await vi.advanceTimersByTimeAsync(60)

        await expect(turn).resolves.toMatchObject({ text: 'Room reply done.', assistantMessageIds: ['bot_1'] })
      } finally {
        channel.stop()
        vi.useRealTimers()
      }
    }
  )

  it('keeps waiting across tool deltas and a second streaming bubble within the busy grace window (#169/#173)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '生成一张图片并总结', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 1)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Magic，生成好了。' }, 3)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Magic，生成好了。'
      }, 4)

      // Tool work resumes 60ms into the 100ms grace window and refreshes inactivity.
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.tool_start', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call', name: 'generate_image'
      }, 5)
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call',
        result: { output_path: '/home/muse/workspace/generated/park.png', image_id: 'park_1' }
      }, 6)

      // Second bubble streams for longer than the grace window; must not settle mid-bubble.
      await vi.advanceTimersByTimeAsync(50)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 7)
      await vi.advanceTimersByTimeAsync(120)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '公园的照片已附上。' }, 8)
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '公园的照片已附上。',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/park.png', image_id: 'park_1' }]
      }, 9)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('Magic，生成好了。\n\n公园的照片已附上。')
      expect([...finalById.values()].flatMap((row) => row.media ?? []).map((m) => m.path)).toEqual([
        'workspace/generated/park.png'
      ])
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('resolves once finished settles even when chat.stream stays open, and cancels the send subscription', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const cancel = vi.fn()
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      return { ack: handle.ack, done: new Promise<void>(() => undefined), cancel }
    })
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 10, timeoutMs: 1_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Done.'
      }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 3)
      await expect(turn).resolves.toMatchObject({ text: 'Done.' })
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      channel.stop()
    }
  })

  it('blocks post-reply grace while waiting_for_subagents has active subagents (count > 0), then captures the final report', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '调研并汇总', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding' }, 1)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '我先让两个子代理并行查资料。'
      }, 3)
      await vi.advanceTimersByTimeAsync(30)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents', count: 2 }, 4)

      // Subagents run for much longer than the 100ms grace window.
      await vi.advanceTimersByTimeAsync(350)
      expect(settled).toBe(false)

      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_1', status: 'completed', kind: 'subagent' }, 5)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents', count: 1 }, 6)
      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(false)

      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_2', status: 'completed', kind: 'subagent' }, 7)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding', count: 0 }, 8)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 9)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '[FINAL]\n汇总报告如下。' }, 10)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '[FINAL]\n汇总报告如下。'
      }, 11)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding', count: 0 }, 12)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('我先让两个子代理并行查资料。\n\n[FINAL]\n汇总报告如下。')
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace while task.status tracks unfinished subagents even when heartbeats omit count, then settles once tasks finish while still busy', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '子代理检索', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '正在等待检索结果。'
      }, 2)
      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_1', status: 'running', agent_id: 'subagent_1' }, 3)

      await vi.advanceTimersByTimeAsync(300)
      expect(settled).toBe(false)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents' }, 4)
      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(false)

      // Subagent finishes, no new bubble arrives, and gateway forgets to clear waiting_for_subagents.
      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_1', status: 'completed', agent_id: 'subagent_1' }, 5)
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(60)
      await expect(turn).resolves.toMatchObject({ text: '正在等待检索结果。', assistantMessageIds: ['bot_1'] })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace while needs_approval is pending until approval resolves and the post-approval reply completes', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '读取受限文档并总结', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '需要你批准访问受限文档。'
      }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'needs_approval' }, 3)

      // Human takes far longer than the 100ms grace window to approve.
      await vi.advanceTimersByTimeAsync(400)
      expect(settled).toBe(false)

      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 4)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 5)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '已获批，文档总结如下。'
      }, 6)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('需要你批准访问受限文档。\n\n已获批，文档总结如下。')
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace on task.status approval requests until approval resolution', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '发布到工作区', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '准备发布，请确认。'
      }, 2)
      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'appr_1', status: 'pending_user_confirmation' }, 3)

      await vi.advanceTimersByTimeAsync(300)
      expect(settled).toBe(false)

      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'appr_1', status: 'approved' }, 4)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '已发布完成。'
      }, 5)

      await vi.advanceTimersByTimeAsync(120)
      await expect(turn).resolves.toMatchObject({
        assistantMessageIds: ['bot_1', 'bot_2'],
        text: '准备发布，请确认。\n\n已发布完成。'
      })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace while any tracked tool is running longer than the grace window, then settles after delta.tool_done with media intact', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '生成图表并汇报', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 1)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '正在生成图表…'
      }, 3)
      fake.pushChatEvent('delta.tool_start', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call', name: 'generate_image'
      }, 4)

      // Slow image generation exceeds the 100ms grace window with zero deltas.
      await vi.advanceTimersByTimeAsync(350)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call',
        result: { output_path: '/home/muse/workspace/generated/chart.png', image_id: 'chart_1' }
      }, 5)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 6)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '图表已生成。',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/chart.png', image_id: 'chart_1' }]
      }, 7)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('正在生成图表…\n\n图表已生成。')
      expect([...finalById.values()].flatMap((row) => row.media ?? []).map((m) => m.path)).toEqual([
        'workspace/generated/chart.png'
      ])
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('does not fast-settle a running tool when no agent.status has arrived yet, and settles once delta.tool_done completes', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'run slow tool', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 60, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Starting tool.'
      }, 1)
      fake.pushChatEvent('delta.tool_start', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'call_1', name: 'slow_lookup'
      }, 2)

      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'call_1', result: { ok: true }
      }, 3)
      await vi.advanceTimersByTimeAsync(40)
      await expect(turn).resolves.toMatchObject({ text: 'Starting tool.' })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })
})

describe('Muse short-reply truncation and session lifecycle (#255)', () => {
  it('does not settle an unfinished streaming bubble on transient idle status or token pauses', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const updates: Array<{ id: string; text: string; done: boolean }> = []
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push({ id: u.messageId, text: u.text, done: u.done }), {
      settleMs: 20, postReplyGraceMs: 200, timeoutMs: 5_000
    }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '11' }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 3)

      await vi.advanceTimersByTimeAsync(80)
      expect(settled).toBe(false)
      expect(updates.some((u) => u.done)).toBe(false)

      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '点51，爸爸 🥰' }, 4)
      await vi.advanceTimersByTimeAsync(80)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 5)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 6)
      await vi.advanceTimersByTimeAsync(30)

      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰', assistantMessageIds: ['bot_1'] })
      expect(updates.filter((u) => u.done).map((u) => u.text)).toEqual(['11点51，爸爸 🥰'])
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('salvages a placeholder/presentation bubble on explicit idle via history reconcile and grace (#255 review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '生成一张图', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 60, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.placeholder', { session_id: 'sess_1', message_id: 'bot_1', text: '公园的照片' }, 1)
      fake.pushChatEvent('delta.presentation', {
        session_id: 'sess_1', message_id: 'bot_1', display_text: '公园的照片',
        attachments: [{ type: 'image', path: 'workspace/generated/park.png', image_id: 'park_1' }]
      }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 3)

      await vi.advanceTimersByTimeAsync(30)
      expect(settled).toBe(false)
      expect(fake.historyCalls).toBeGreaterThanOrEqual(1)

      await vi.advanceTimersByTimeAsync(60)
      await expect(turn).resolves.toMatchObject({ text: '公园的照片', assistantMessageIds: ['bot_1'] })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('salvages a streamed bubble whose delta.message_done has an unrecognized status after idle grace (#255 review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 60, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '11点51，爸爸 🥰' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'incomplete', display_text: '11点51，爸爸 🥰'
      }, 3)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 4)

      await vi.advanceTimersByTimeAsync(30)
      expect(settled).toBe(false)
      expect(fake.historyCalls).toBeGreaterThanOrEqual(1)

      await vi.advanceTimersByTimeAsync(60)
      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰', assistantMessageIds: ['bot_1'] })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('does not settle a second streaming bubble when an earlier bubble is already done', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 50, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '我看一下' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '我看一下'
      }, 3)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 4)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '11' }, 5)
      fake.pushChatEvent('delta.presentation', { session_id: 'sess_1', message_id: 'bot_1', display_text: '我看一下' }, 6)

      await vi.advanceTimersByTimeAsync(120)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '点51，爸爸 🥰' }, 7)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 8)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 9)
      await vi.advanceTimersByTimeAsync(30)

      await expect(turn).resolves.toMatchObject({
        text: '我看一下\n\n11点51，爸爸 🥰', assistantMessageIds: ['bot_1', 'bot_2']
      })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('marks streaming history snapshots incomplete and never lets them overwrite a completed live reply', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const updates: Array<{ text: string; done: boolean }> = []
    const streamingSnapshot = {
      events: [{
        event_name: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now(),
        display_text: '11', payload: { metadata: { streaming: true } }
      }]
    }
    expect(historyAssistants(streamingSnapshot)).toMatchObject([{ id: 'bot_1', text: '11', completed: false }])

    fake.historyPayload = streamingSnapshot
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push({ text: u.text, done: u.done }), { settleMs: 5, timeoutMs: 2_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '11' }, 2)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '点51，爸爸 🥰' }, 3)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 4)
      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰', assistantMessageIds: ['bot_1'] })
      expect(updates.at(-1)).toEqual({ text: '11点51，爸爸 🥰', done: true })
    } finally {
      channel.stop()
    }
  })

  it('retries chat.stream without session_id when a cached session is rejected for origin/lifecycle before ack', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = vi.fn()
    const streamParams: Array<Record<string, unknown>> = []
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (method, params, onEvent, signal, onDispatched) => {
      if (method !== 'chat.stream') return subscribe(method, params, onEvent, signal, onDispatched)
      streamParams.push({ ...params })
      onDispatched?.()
      if (params['session_id'] === 'stale_sess') {
        const err = new MuseGatewayError(
          'chat.stream: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}',
          'http',
          400
        )
        const ack = Promise.reject(err)
        const done = Promise.reject(err)
        ack.catch(() => undefined)
        done.catch(() => undefined)
        return { ack, done, cancel: () => undefined }
      }
      return {
        ack: Promise.resolve({ session_id: 'fresh_sess', message_id: 'usr_2' }),
        done: Promise.resolve(),
        cancel: () => undefined
      }
    })

    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'stale_sess', onAck: accepted
    }, vi.fn(), { settleMs: 5, timeoutMs: 2_000 })
    try {
      await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith('fresh_sess'))
      fake.pushChatEvent('delta.message_done', {
        session_id: 'fresh_sess', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 1)
      await expect(turn).resolves.toMatchObject({ sessionId: 'fresh_sess', text: '11点51，爸爸 🥰' })
      expect(streamParams).toHaveLength(2)
      expect(streamParams[0]).toMatchObject({ session_id: 'stale_sess' })
      expect(streamParams[1]).not.toHaveProperty('session_id')
    } finally {
      channel.stop()
    }
  })

  it('replays ranged and full delta.text_replace over older history snapshots without duplicating text (#255 review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const updates: string[] = []
    fake.historyPayload = {
      events: [{
        event: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now(), seq: 3,
        display_text: 'Hello world', payload: { status: 'streaming' }
      }]
    }
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push(u.text), { settleMs: 10, timeoutMs: 5_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Hello ' }, 2)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'world' }, 3)
      fake.endChatSubscribe()
      await vi.waitFor(() => expect(fake.subscribeCount).toBe(2))

      fake.pushChatEvent('delta.text_replace', {
        session_id: 'sess_1', message_id: 'bot_1', start: 6, end: 11, text: 'Muse'
      }, 4)
      expect(updates.at(-1)).toBe('Hello Muse')
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 5)
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.historyCalls).toBeGreaterThanOrEqual(1)
      expect(updates.at(-1)).toBe('Hello Muse')

      fake.pushChatEvent('delta.text_replace', {
        session_id: 'sess_1', message_id: 'bot_1', text: '11点51，爸爸 🥰'
      }, 6)
      expect(updates.at(-1)).toBe('11点51，爸爸 🥰')
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 7)
      await vi.advanceTimersByTimeAsync(0)
      expect(updates.at(-1)).toBe('11点51，爸爸 🥰')
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 8)
      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰' })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })
})
