import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QWEN_CHAT_URL, QWEN_INTL_CHAT_URL } from '@shared/qwen'
import { proxyFetch } from '../proxyTransport'
import * as store from './qwenStore'
import { isolatedQwenComplete, streamChat, verifyAndListModels } from './qwenClient'

let dir: string
const secrets = new Map<string, string>()
vi.mock('electron', () => ({ app: { getPath: () => dir } }))
vi.mock('../securityVault', () => ({
  getVaultSecret: (k: string) => secrets.get(k), setVaultSecret: (k: string, v: string) => secrets.set(k, v),
  listVaultKeys: () => [...secrets.keys()]
}))
vi.mock('../muse/accountProxy', () => ({ loadAccountProxyUrl: vi.fn(async () => undefined) }))
vi.mock('../proxyTransport', () => ({ proxyFetch: vi.fn() }))
const fetch = vi.mocked(proxyFetch)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qwen-stream-'))
  fetch.mockReset()
  await store.configure('a', { apiKey: 'secret', systemInstruction: 'brief', temperature: 0.2 })
})
afterEach(() => { store.closeHistory(); secrets.clear(); rmSync(dir, { recursive: true, force: true }) })

describe('Qwen DashScope client', () => {
  it('posts only to the official China endpoint with redirects disabled', async () => {
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }))
    await verifyAndListModels('a')
    expect(fetch.mock.calls[0]?.[1]).toBe(QWEN_CHAT_URL)
    expect(fetch.mock.calls[0]?.[2]).toMatchObject({ redirect: 'error' })
  })

  it('uses the international endpoint when the account region is intl', async () => {
    await store.configure('a', { apiKey: 'secret', region: 'intl' })
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }))
    await verifyAndListModels('a')
    expect(fetch.mock.calls[0]?.[1]).toBe(QWEN_INTL_CHAT_URL)
  })

  it('sends an isolated run as one user message with no tools, system prompt, history, or attachments', async () => {
    const session = store.createSession('a', 'keep')
    store.appendTurn('a', session.id, [
      { message: { id: 'u', role: 'user', text: 'old', createdAt: 1 }, content: { role: 'user', content: 'old' } }
    ])
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'isolated reply' } }] }))
    await expect(isolatedQwenComplete('a', 'quoted prompt')).resolves.toBe('isolated reply')
    const body = JSON.parse(String(fetch.mock.calls[0]?.[2]?.body))
    expect(body).toEqual({
      model: 'qwen-plus',
      messages: [{ role: 'user', content: 'quoted prompt' }],
      stream: false,
      temperature: 0.2
    })
    expect(body.tools).toBeUndefined()
    expect(body.functions).toBeUndefined()
    expect(body.enable_search).toBeUndefined()
    expect(store.getHistory('a', session.id)).toHaveLength(1)
    await expect(streamChat({
      accountId: 'a', conversationId: 'c', requestId: 'iso', text: 'nope', sessionId: session.id, isolatedRun: true
    }, () => undefined)).rejects.toThrow(/session/)
    await expect(streamChat({
      accountId: 'a', conversationId: 'c2', requestId: 'iso2', text: 'nope', isolatedRun: true, attachments: [{}]
    }, () => undefined)).rejects.toThrow(/attachments/)
  })

  it('does not cut an isolated reply at the connect timeout, because its headers arrive after generation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let answer: ((response: Response) => void) | undefined
      let signal: AbortSignal | null | undefined
      const called = new Promise<void>((resolve) => {
        fetch.mockImplementationOnce((_proxy, _url, init) => {
          signal = init?.signal
          resolve()
          return new Promise<Response>((done) => { answer = done })
        })
      })
      const run = isolatedQwenComplete('a', 'long answer')
      await called
      vi.advanceTimersByTime(60_000)
      expect(signal?.aborted).toBe(false)
      answer!(Response.json({ choices: [{ message: { content: 'slow reply' } }] }))
      await expect(run).resolves.toBe('slow reply')
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts an isolated call when the PeerSync signal fires', async () => {
    const abort = new AbortController()
    fetch.mockImplementationOnce((_proxy, _url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    }))
    const run = isolatedQwenComplete('a', 'hang', abort.signal)
    abort.abort()
    await expect(run).rejects.toThrow()
  })
})
