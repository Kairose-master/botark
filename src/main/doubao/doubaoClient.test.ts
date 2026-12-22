import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOUBAO_CHAT_URL, DOUBAO_MODEL } from '@shared/doubao'
import { proxyFetch } from '../proxyTransport'
import * as store from './doubaoStore'
import { isolatedDoubaoComplete, streamChat, verifyAndListModels } from './doubaoClient'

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
  dir = mkdtempSync(join(tmpdir(), 'doubao-stream-'))
  fetch.mockReset()
  await store.configure('a', { apiKey: 'secret', systemInstruction: 'brief', temperature: 0.2 })
})
afterEach(() => { store.closeHistory(); secrets.clear(); rmSync(dir, { recursive: true, force: true }) })

describe('Doubao Ark client', () => {
  it('posts only to the official Ark endpoint with redirects disabled', async () => {
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }))
    await verifyAndListModels('a')
    expect(fetch.mock.calls[0]?.[1]).toBe(DOUBAO_CHAT_URL)
    expect(fetch.mock.calls[0]?.[2]).toMatchObject({ redirect: 'error' })
  })

  it('explains a 404 as a model the owner has not activated', async () => {
    fetch.mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(verifyAndListModels('a')).rejects.toThrow(/404.*开通/)
  })

  it('keeps thinking text out of a streamed reply and out of history', async () => {
    const frames = [
      { choices: [{ delta: { reasoning_content: 'private thoughts' } }] },
      { choices: [{ delta: { content: 'hello' } }] },
      { choices: [{ delta: { content: ' there' } }] }
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
    fetch.mockResolvedValueOnce(new Response(`${frames}data: [DONE]\n\n`))
    const result = await streamChat({ accountId: 'a', conversationId: 'c', requestId: 'r', text: 'hi' }, () => undefined)
    expect(result.message.text).toBe('hello there')
    expect(JSON.stringify(store.getHistory('a', result.sessionId))).not.toContain('private thoughts')
    expect(JSON.parse(String(fetch.mock.calls[0]?.[2]?.body))).not.toHaveProperty('thinking')
  })

  it('sends an isolated run as one user message with no tools, system prompt, history, or attachments', async () => {
    const session = store.createSession('a', 'keep')
    store.appendTurn('a', session.id, [
      { message: { id: 'u', role: 'user', text: 'old', createdAt: 1 }, content: { role: 'user', content: 'old' } }
    ])
    fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'isolated reply' } }] }))
    await expect(isolatedDoubaoComplete('a', 'quoted prompt')).resolves.toBe('isolated reply')
    const body = JSON.parse(String(fetch.mock.calls[0]?.[2]?.body))
    expect(body).toEqual({
      model: DOUBAO_MODEL,
      messages: [{ role: 'user', content: 'quoted prompt' }],
      stream: false,
      thinking: { type: 'disabled' },
      temperature: 0.2
    })
    expect(body.tools).toBeUndefined()
    expect(body.functions).toBeUndefined()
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
      const run = isolatedDoubaoComplete('a', 'long answer')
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
    const run = isolatedDoubaoComplete('a', 'hang', abort.signal)
    abort.abort()
    await expect(run).rejects.toThrow()
  })
})
