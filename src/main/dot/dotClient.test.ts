import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { proxyFetch } from '../proxyTransport'
import { clearAllStoredDotAccounts, upsertDotCredentials } from './dotAuth'
import {
  closeCelsiusWatcher,
  createDot,
  createDotPage,
  deleteDot,
  deleteDotPage,
  dotAttachmentsToMedia,
  dotNativeTurnFailure,
  ensureCelsiusWatcher,
  ensureRoomPoller,
  isDotCelsiusLive,
  normalizeRoomMessage,
  onDotRealtimeEvent,
  registerDotRoomAttachment,
  sendAndWatchDotRoomReply,
  streamDotNativeTurn,
  triggerRoomLivePush,
  uploadDotRoomAttachment
} from './dotClient'
import { messageSignature } from './dotNormalizers'

const { sockets, hooks, FakeWebSocket } = vi.hoisted(() => {
  class MiniEmitter {
    private readonly listeners = new Map<string, Array<{ fn: (...args: unknown[]) => void; once: boolean }>>()
    on(event: string, fn: (...args: never[]) => void) { this.add(event, fn, false); return this }
    once(event: string, fn: (...args: never[]) => void) { this.add(event, fn, true); return this }
    off(event: string, fn: (...args: never[]) => void) {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l.fn !== fn))
      return this
    }
    emit(event: string, ...args: unknown[]) {
      for (const l of [...(this.listeners.get(event) ?? [])]) {
        if (l.once) this.off(event, l.fn as (...args: never[]) => void)
        l.fn(...args)
      }
    }
    private add(event: string, fn: (...args: never[]) => void, once: boolean) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn: fn as (...args: unknown[]) => void, once }])
    }
  }

  const sockets: FakeWebSocket[] = []
  const hooks: { onTurnStart?: (ws: FakeWebSocket) => void } = {}

  class FakeWebSocket extends MiniEmitter {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    readyState = 0
    readonly sent: Array<Record<string, unknown>> = []

    constructor(readonly url: URL | string) {
      super()
      sockets.push(this)
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN
        this.emit('open')
      })
    }

    send(payload: string, cb?: (error?: Error) => void) {
      cb?.()
      const parsed = JSON.parse(payload) as Record<string, unknown>
      this.sent.push(parsed)
      const id = parsed['id']
      const method = parsed['method']
      if (typeof id !== 'number' || id === 999) return
      queueMicrotask(() => {
        if (method === 'initialize') this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: {} })))
        else if (method === 'thread/start') {
          this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { thread: { id: 'thread-1' } } })))
        } else if (method === 'thread/read') {
          this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { thread: { id: 'thread-1', status: { type: 'idle' } } } })))
        } else if (method === 'turn/start') {
          this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-1' } } })))
          hooks.onTurnStart?.(this)
        }
      })
    }

    push(frame: unknown) {
      this.emit('message', Buffer.from(JSON.stringify(frame)))
    }

    ping() {}
    close() { this.readyState = 3; this.emit('close') }
    terminate() { this.readyState = 3; this.emit('close') }
  }

  return { sockets, hooks, FakeWebSocket }
})

let dir = ''
vi.mock('electron', () => ({
  app: { getPath: () => dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8')
  }
}))
vi.mock('../muse/accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined,
  applyProxyToPartition: async () => undefined,
  ProxyConfigUnreadableError: class ProxyConfigUnreadableError extends Error {}
}))
vi.mock('../proxyTransport', () => ({
  proxyFetch: vi.fn(),
  proxyWsAgent: () => undefined
}))
vi.mock('ws', () => ({ default: FakeWebSocket }))
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) return reject(opts.signal.reason)
      const onAbort = () => {
        clearTimeout(timer)
        reject(opts?.signal?.reason)
      }
      const timer = setTimeout(() => {
        opts?.signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }, ms)
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
    })
}))

const fetchCalls = (needle: string) =>
  vi.mocked(proxyFetch).mock.calls.filter(([, url]) => String(url).includes(needle))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dot-stream-'))
  vi.mocked(proxyFetch).mockReset()
  sockets.length = 0
  hooks.onTurnStart = undefined
})

afterEach(() => {
  closeCelsiusWatcher('*')
  vi.useRealTimers()
  clearAllStoredDotAccounts()
  rmSync(dir, { recursive: true, force: true })
})

function seedAccount(accountId: string, refreshToken?: string) {
  upsertDotCredentials(accountId, {
    accessToken: 'at_fixture',
    refreshToken,
    chatgptAccountId: 'acct_1',
    mode: 'dot'
  })
}

describe('Dot account store isolation', () => {
  it('writes seeded fixture accounts only inside the mkdtemp userData directory', () => {
    seedAccount('dot_isolated_store')
    expect(dir.startsWith(tmpdir())).toBe(true)
    expect(existsSync(join(dir, 'dot-accounts.json'))).toBe(true)
  })
})

describe('Dot room attachment upload', () => {
  it('registers the picture in its destination room before sending a file reference', async () => {
    const accountId = 'dot_room_upload'
    seedAccount(accountId)
    const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCXsAAAAASUVORK5CYII='
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      expect(url).toMatch(/\/messaging\/rooms\/room-1\/files$/)
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('content-type')).toMatch(/^multipart\/form-data; boundary=/)
      const form = await new Response(init?.body, { headers: init?.headers }).formData()
      const file = form.get('file') as File
      expect(file.name).toBe('test.png')
      expect(file.type).toBe('image/png')
      expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(dataBase64, 'base64'))
      return Response.json({ id: 'CalpicoFile_test', status: 'completed' })
    })
    await expect(registerDotRoomAttachment(accountId, 'room-1', {
      name: 'test.png', mimeType: 'image/png', dataBase64
    })).resolves.toEqual({ type: 'file', file_id: 'CalpicoFile_test' })
  })

  it.each([
    ['files.oaiusercontent.com', true],
    ['sdmntprkoreacentral.oaiusercontent.com', true],
    ['fixture.blob.core.windows.net', true],
    ['storage.example.test', false],
    ['files.oaiusercontent.com.example.test', false]
  ])('sends the storage type expected by %s', async (host, requiresBlockBlob) => {
    const accountId = 'dot_upload'
    seedAccount(accountId)
    const file = {
      name: 'test.png', mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCXsAAAAASUVORK5CYII='
    }
    const uploadUrl = `https://${host}/upload`
    const requests: string[] = []
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      if (url === uploadUrl && init?.method === 'PUT') {
        requests.push('put')
        const headers = new Headers(init.headers)
        expect(headers.get('Content-Type')).toBe('image/png')
        expect(headers.has('Authorization')).toBe(false)
        expect(Buffer.from(init.body as Uint8Array)).toEqual(Buffer.from(file.dataBase64, 'base64'))
        if ((headers.get('x-ms-blob-type') === 'BlockBlob') !== requiresBlockBlob) {
          return new Response(null, { status: 400, headers: { 'x-ms-error-code': 'MissingRequiredHeader' } })
        }
        return new Response(null, { status: 201 })
      }
      if (url.endsWith('/files') && init?.method === 'POST') {
        requests.push('initialize')
        return Response.json({ file_id: 'file_test', upload_url: uploadUrl })
      }
      if (url.endsWith('/files/file_test/uploaded') && init?.method === 'POST') {
        requests.push('finalize')
        return Response.json({ ok: true })
      }
      throw new Error(`Unexpected test URL: ${url}`)
    })
    await expect(uploadDotRoomAttachment(accountId, file)).resolves.toMatchObject({
      type: 'file', file_id: 'file_test', file: { mime_type: 'image/png' }
    })
    expect(requests).toEqual(['initialize', 'put', 'finalize'])
  })
})

describe('Dot background stream lifecycle', () => {
  it('backs off exponentially on transient Celsius discovery failures and stops on 401', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_ws_backoff'
    seedAccount(accountId)
    const attemptTimes: number[] = []
    let status = 503
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url) => {
      const target = String(url)
      if (target.includes('/celsius/ws/user')) attemptTimes.push(Date.now())
      if (target.includes('/messaging/rooms/') && target.endsWith('/live')) return new Response(null, { status: 204 })
      return new Response('{}', { status })
    })
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1' })

    void ensureCelsiusWatcher(accountId, 'r1')
    await vi.advanceTimersByTimeAsync(20_000)
    // Each 503 round makes 3 GET attempts inside callDotApi (at +0ms, +400ms, +1200ms).
    expect(attemptTimes.length).toBeGreaterThanOrEqual(9)
    const relative = attemptTimes.map((t) => t - attemptTimes[0]!)
    const gap1 = attemptTimes[3]! - attemptTimes[0]!
    const gap2 = attemptTimes[6]! - attemptTimes[3]!
    expect(gap1, JSON.stringify(relative)).toBeGreaterThanOrEqual(2_800)
    expect(gap2, JSON.stringify(relative)).toBeGreaterThan(gap1 + 1_000)

    status = 401
    await vi.advanceTimersByTimeAsync(30_000)
    const callsBefore = fetchCalls('/celsius/ws/user').length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchCalls('/celsius/ws/user')).toHaveLength(callsBefore)
  })

  it('stops the room poller on a revoked refresh token without retrying OAuth refresh in a loop', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_poll_401'
    seedAccount(accountId, 'rt_revoked')
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1' })

    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url) => {
      const target = String(url)
      if (target.includes('auth.openai.com/oauth/token')) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      }
      return new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 })
    })

    ensureRoomPoller(accountId, 'r1')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchCalls('auth.openai.com/oauth/token')).toHaveLength(1)
    const pollsBefore = fetchCalls('/messaging/rooms/').length
    expect(pollsBefore).toBe(1)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchCalls('/messaging/rooms/')).toHaveLength(pollsBefore)
    expect(fetchCalls('auth.openai.com/oauth/token')).toHaveLength(1)
  })
})

describe('Dot signed attachment normalization & polling', () => {
  it('dedupes same-message signed attachment variants and carries the stable file id', () => {
    const signed = (sig: string, file = 'file-pelican/pelican-ride.html') =>
      `https://files.oaiusercontent.com/${file}?se=2026-12-16T12%3A00%3A00Z&sv=2024-08-04&sp=r&sr=b&sig=${sig}`
    const msg = normalizeRoomMessage({
      id: 'm1',
      room_id: 'r1',
      role: 'assistant',
      content: {
        text: 'Ready',
        attachments: [{ attachment_id: 'att-1', type: 'file', file_id: 'file-pelican', file: { id: 'file-pelican', name: 'pelican-ride.html' } }],
        files: [
          { file_id: 'file-pelican', name: 'pelican-ride.html', download_url: signed('sig-a') },
          { file_id: 'file-chart', name: 'chart.png', download_url: signed('sig-c1', 'file-chart/chart.png') }
        ],
        images: [{ url: signed('sig-c2', 'file-chart/chart.png'), name: 'chart.png' }]
      }
    }, 'r1')
    expect(msg.attachments?.[0]?.downloadUrl).toBe(signed('sig-a'))
    const media = dotAttachmentsToMedia(msg.attachments)
    expect(media).toEqual([
      { kind: 'file', path: signed('sig-a'), name: 'pelican-ride.html', mimeType: 'text/html', imageId: 'file-pelican' },
      { kind: 'image', path: signed('sig-c1', 'file-chart/chart.png'), name: 'chart.png', mimeType: 'image/png', imageId: 'file-chart' }
    ])
    expect(dotAttachmentsToMedia([
      { attachmentId: 'a1', type: 'file', fileId: 'file-pelican', name: 'pelican-ride.html', downloadUrl: signed('old') },
      { attachmentId: 'a1', type: 'file', fileId: 'file-pelican', name: 'pelican-ride.html', downloadUrl: signed('new') }
    ])?.map((m) => m.path)).toEqual([signed('new')])
  })

  it('keeps message signatures stable across signed URL rotations but sensitive to real edits', () => {
    const build = (sig: string, text = 'Ready', extra = false) => normalizeRoomMessage({
      id: 'm1',
      room_id: 'r1',
      role: 'assistant',
      content: {
        text,
        attachments: [
          { attachment_id: 'att-1', type: 'file', file_id: 'file-1', file: { id: 'file-1', name: 'pelican-ride.html', download_url: `https://files.oaiusercontent.com/file-1/pelican-ride.html?se=100&sv=2024-08-04&sig=${sig}` } },
          ...(extra ? [{ attachment_id: 'att-2', type: 'file', file_id: 'file-2', file: { id: 'file-2', name: 'b.txt', download_url: 'https://files.oaiusercontent.com/file-2/b.txt?sig=x&se=100' } }] : [])
        ]
      }
    }, 'r1')
    const initial = build('sig-1')
    expect(messageSignature(build('sig-2'))).toBe(messageSignature(initial))
    expect(messageSignature(build('sig-1', 'Updated'))).not.toBe(messageSignature(initial))
    expect(messageSignature(build('sig-1', 'Ready', true))).not.toBe(messageSignature(initial))
  })

  it('does not re-emit a room reply when polling only rotates its signed attachment URL', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_signed_poll'
    seedAccount(accountId)
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1', botId: 'bot-1' })
    let revision = 1
    let messageText = 'HTML ready'
    const rawMessage = () => ({
      id: 'm-reply',
      room_id: 'r1',
      role: 'assistant',
      content: {
        text: messageText,
        attachments: [{
          attachment_id: 'att-1',
          type: 'file',
          file_id: 'file-1',
          file: { id: 'file-1', name: 'pelican-ride.html', download_url: `https://files.oaiusercontent.com/file-1/pelican-ride.html?se=${100 + revision}&sv=2024-08-04&sp=r&sig=sig-${revision}` }
        }]
      },
      created_at: '2026-12-16T08:00:00Z'
    })
    const seed = normalizeRoomMessage(rawMessage(), 'r1')
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url) => {
      if (String(url).includes('/messaging/rooms/r1/messages')) {
        revision += 1
        return Response.json({ items: [rawMessage()] })
      }
      return Response.json({})
    })
    const emitted: string[] = []
    const unsub = onDotRealtimeEvent((ev) => {
      if (ev.type === 'message') emitted.push(ev.message.text)
    })
    try {
      ensureRoomPoller(accountId, 'r1', [seed])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fetchCalls('/messaging/rooms/r1/messages').length).toBeGreaterThanOrEqual(2)
      expect(emitted).toEqual([])

      messageText = 'HTML updated'
      await vi.advanceTimersByTimeAsync(15_000)
      expect(emitted).toEqual(['HTML updated'])
    } finally {
      unsub()
    }
  })
})

describe('Dot native App-Server turn failures', () => {
  it('classifies failed, interrupted, and non-retried error notifications', () => {
    expect(dotNativeTurnFailure('turn/completed', {
      turn: { id: 't1', status: 'failed', error: { message: 'Usage limit reached', codexErrorInfo: 'usage_limit_exceeded' } }
    })).toMatchObject({ status: 429, message: 'Usage limit reached' })
    expect(dotNativeTurnFailure('turn/completed', { turn: { id: 't1', status: 'interrupted' } }))
      .toMatchObject({ status: 499 })
    expect(dotNativeTurnFailure('turn/completed', { turn: { id: 't1', status: 'completed' } })).toBeUndefined()
    expect(dotNativeTurnFailure('error', { willRetry: true, error: { message: 'retrying' } })).toBeUndefined()
    expect(dotNativeTurnFailure('error', { willRetry: false, error: { message: 'Model overloaded' } }))
      .toMatchObject({ status: 502, message: 'Model overloaded' })
  })

  it.each([
    ['turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'failed', error: { message: 'Context window exceeded' } } }, 'Context window exceeded'],
    ['error', { threadId: 'thread-1', turnId: 'turn-1', willRetry: false, error: { message: 'Upstream model error' } }, 'Upstream model error']
  ])('surfaces %s failure to the caller without waiting for the 120s timeout', async (method, params, expected) => {
    const accountId = 'dot_native_ws'
    seedAccount(accountId)
    const deltas = vi.fn()
    hooks.onTurnStart = (ws) => ws.push({ jsonrpc: '2.0', method, params })
    await expect(streamDotNativeTurn(accountId, { text: 'hello', onDelta: deltas })).rejects.toMatchObject({
      name: 'DotApiError',
      message: expected
    })
    expect(deltas).not.toHaveBeenCalledWith(expect.objectContaining({ done: true }))
  })
})

describe('WS-aware room reply waiting', () => {
  it('stretches fallback history polling while Celsius WS is live and settles promptly on pushed events', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_adaptive_poll'
    seedAccount(accountId)
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1', threadId: 'thread-1' })

    const historyGets: number[] = []
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      const target = String(url)
      if (target.includes('/celsius/ws/user')) return Response.json({ websocket_url: 'wss://ws.chatgpt.com/fixture' })
      if (target.endsWith('/live')) return new Response(null, { status: 204 })
      if (target.includes('/messaging/rooms/r1/messages')) {
        if (init?.method === 'POST') {
          return Response.json({ id: 'm-user', room_id: 'r1', role: 'user', content: { text: 'hello' }, created_at: new Date().toISOString() })
        }
        historyGets.push(Date.now())
        return Response.json({ items: [] })
      }
      return Response.json({})
    })

    void ensureCelsiusWatcher(accountId, 'r1')
    await vi.advanceTimersByTimeAsync(20)
    expect(isDotCelsiusLive(accountId)).toBe(true)
    const celsius = sockets.find((s) => String(s.url).includes('ws.chatgpt.com'))!
    const pushCelsius = (payload: Record<string, unknown>) => celsius.push({ type: 'message', payload })

    const sent = vi.fn()
    const turn = sendAndWatchDotRoomReply(accountId, { dotId: 'd1', roomId: 'r1', text: 'hello', onSent: sent, timeoutMs: 60_000 })
    await vi.advanceTimersByTimeAsync(100)
    expect(sent).toHaveBeenCalledOnce()

    // Keep WS heartbeats reporting busy for 15s: fallback history GETs stretch to 8s (not every 1.8s),
    // and no App-Server WS is opened while realtime activity proves the turn is still running.
    for (let elapsed = 0; elapsed < 15_000; elapsed += 2_000) {
      pushCelsius({ type: 'calpico-is-responding-heartbeat', payload: { room_id: 'r1', typing: true } })
      await vi.advanceTimersByTimeAsync(2_000)
    }
    expect(historyGets.length).toBeLessThanOrEqual(4)
    expect(sockets.filter((s) => String(s.url).includes('codex-cloud-backend'))).toHaveLength(0)

    pushCelsius({
      type: 'calpico-message-add',
      payload: { room_id: 'r1', message: { id: 'm-reply', room_id: 'r1', role: 'assistant', content: { text: 'Hi there!' }, created_at: new Date().toISOString() } }
    })
    pushCelsius({ type: 'calpico-is-responding-heartbeat', payload: { room_id: 'r1', typing: false } })
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(turn).resolves.toMatchObject({ replies: [expect.objectContaining({ id: 'm-reply', text: 'Hi there!' })] })
  })
})

describe('Dot /live stream & write retry safety', () => {
  it('cancels the /live response body on non-OK responses so sockets are released', async () => {
    const accountId = 'dot_live_non_ok'
    seedAccount(accountId)
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1' })
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() { cancelled = true }
    })
    vi.mocked(proxyFetch).mockResolvedValue(new Response(body, { status: 503 }))

    await triggerRoomLivePush(accountId, 'r1')
    expect(cancelled).toBe(true)
  })

  it('delivers a trailing /live SSE event split at any UTF-8 byte boundary without a final newline', async () => {
    const accountId = 'dot_live_utf8'
    seedAccount(accountId)
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1' })
    const line = `data: ${JSON.stringify({
      type: 'calpico-message-add',
      payload: {
        room_id: 'r1',
        message: {
          id: 'm-utf8',
          room_id: 'r1',
          role: 'assistant',
          content: { text: '你好🌍 Café' },
          created_at: new Date().toISOString()
        }
      }
    })}`
    const bytes = new TextEncoder().encode(line)
    const received: string[] = []
    const unsub = onDotRealtimeEvent((ev) => {
      if (ev.type === 'message') received.push(ev.message.text)
    })
    try {
      for (let splitAt = 1; splitAt < bytes.length; splitAt++) {
        received.length = 0
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice(0, splitAt))
            controller.enqueue(bytes.slice(splitAt))
            controller.close()
          }
        })
        vi.mocked(proxyFetch).mockResolvedValue(new Response(stream, { status: 200 }))
        await triggerRoomLivePush(accountId, 'r1')
        expect(received, `splitAt=${splitAt}`).toEqual(['你好🌍 Café'])
      }
    } finally {
      unsub()
    }
  })

  it('does not retry POST /tbo after a network error where creation may already have landed', async () => {
    const accountId = 'dot_create_no_retry'
    seedAccount(accountId)
    let postCount = 0
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      const target = String(url)
      if (target.endsWith('/tbo') && init?.method === 'POST') {
        postCount += 1
        if (postCount === 1) throw new Error('socket hang up')
        return Response.json({ id: 'd-duplicate', display_name: 'My Dot' })
      }
      return Response.json({ items: [] })
    })

    await expect(createDot(accountId, { displayName: 'My Dot' })).rejects.toThrow('socket hang up')
    expect(postCount).toBe(1)
  })

  it.each([429, 502, 503, 504])('retries DELETE /tbo and /pages once on pre-execution HTTP %i', async (status) => {
    vi.useFakeTimers()
    const accountId = `dot_delete_retry_${status}`
    seedAccount(accountId)
    let deleteDotCalls = 0
    let deletePageCalls = 0
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      const target = String(url)
      if (init?.method === 'DELETE' && target.endsWith('/tbo/d-retry')) {
        deleteDotCalls += 1
        return deleteDotCalls === 1 ? new Response('busy', { status }) : Response.json({ deleted: true })
      }
      if (init?.method === 'DELETE' && target.endsWith('/pages/p-retry')) {
        deletePageCalls += 1
        return deletePageCalls === 1 ? new Response('busy', { status }) : Response.json({ deleted: true })
      }
      return Response.json({})
    })

    const dotReq = deleteDot(accountId, 'd-retry')
    const pageReq = deleteDotPage(accountId, 'p-retry')
    const dotOutcome = dotReq.then((value) => ({ value }), (error: unknown) => ({ error }))
    const pageOutcome = pageReq.then((value) => ({ value }), (error: unknown) => ({ error }))
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(dotOutcome).resolves.toEqual({ value: { deleted: true } })
    await expect(pageOutcome).resolves.toEqual({ value: { deleted: true } })
    expect(deleteDotCalls).toBe(2)
    expect(deletePageCalls).toBe(2)
  })

  it('stops after a single DELETE retry when 503 persists', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_delete_retry_exhausted'
    seedAccount(accountId)
    let calls = 0
    vi.mocked(proxyFetch).mockImplementation(async () => {
      calls += 1
      return new Response('unavailable', { status: 503 })
    })
    const req = deleteDotPage(accountId, 'p-still-busy')
    const outcome = req.catch((err: unknown) => err)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(outcome).resolves.toMatchObject({ name: 'DotApiError', status: 503 })
    expect(calls).toBe(2)
  })

  it('never retries DELETE after an ambiguous network error', async () => {
    const accountId = 'dot_delete_no_network_retry'
    seedAccount(accountId)
    let calls = 0
    vi.mocked(proxyFetch).mockImplementation(async () => {
      calls += 1
      throw new Error('socket hang up')
    })
    await expect(deleteDot(accountId, 'd-ambiguous')).rejects.toThrow('socket hang up')
    expect(calls).toBe(1)
  })

  it('keeps POST /tbo and /pages single-attempt on 429/502/503/504 responses', async () => {
    const accountId = 'dot_post_no_status_retry'
    seedAccount(accountId)
    let postCalls = 0
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, _url, init) => {
      if (init?.method === 'POST') {
        postCalls += 1
        return new Response('busy', { status: 503 })
      }
      return Response.json({ items: [] })
    })
    await expect(createDotPage(accountId, 'Single Attempt')).rejects.toMatchObject({ status: 503 })
    await expect(createDot(accountId, { displayName: 'Single Attempt' })).rejects.toMatchObject({ status: 503 })
    expect(postCalls).toBe(2)
  })

  it('still retries an idempotent room message POST once with the same idempotency_token', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_room_msg_retry'
    seedAccount(accountId)
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1', threadId: 'thread-1' })
    const tokens: string[] = []
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      const target = String(url)
      if (target.endsWith('/live')) return new Response(null, { status: 204 })
      if (target.includes('/messaging/rooms/r1/messages')) {
        if (init?.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as { idempotency_token?: string }
          tokens.push(payload.idempotency_token ?? '')
          if (tokens.length === 1) throw new Error('connection reset')
          return Response.json({
            id: 'm-user',
            room_id: 'r1',
            role: 'user',
            content: { text: 'hello' },
            created_at: new Date().toISOString()
          })
        }
        return Response.json({
          items: tokens.length >= 2 ? [{
            id: 'm-reply',
            room_id: 'r1',
            role: 'assistant',
            content: { text: 'Done' },
            created_at: new Date(Date.now() + 1000).toISOString()
          }] : []
        })
      }
      return Response.json({})
    })

    const turn = sendAndWatchDotRoomReply(accountId, {
      dotId: 'd1', roomId: 'r1', text: 'hello', timeoutMs: 15_000
    })
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(turn).resolves.toMatchObject({ replies: [expect.objectContaining({ id: 'm-reply' })] })
    expect(tokens).toHaveLength(2)
    expect(tokens[0]).toBeTruthy()
    expect(tokens[0]).toBe(tokens[1])
  })
})
