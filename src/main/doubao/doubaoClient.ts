import { randomUUID } from 'node:crypto'
import type {
  DoubaoBridge, DoubaoChatRequest, DoubaoChatResult, DoubaoDraft, DoubaoEvent, DoubaoMessage, DoubaoModel, DoubaoUsage
} from '@shared/doubao'
import { DOUBAO_CHAT_URL } from '@shared/doubao'
import { loadAccountProxyUrl } from '../muse/accountProxy'
import { proxyFetch } from '../proxyTransport'
import { SseParser } from '../sseParser'
import {
  appendTurn, createSession, credentials, deleteSession, fallbackModels, getContents, resolveDraft,
  type ChatTurn
} from './doubaoStore'

type Account = ReturnType<typeof resolveDraft>
const runs = new Map<string, DoubaoChatRequest & { controller: AbortController }>()
type Target = Parameters<DoubaoBridge['cancelChat']>[1]

const DOUBAO_CONNECT_TIMEOUT_MS = 45_000
const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 90_000
const DOUBAO_TOTAL_TIMEOUT_MS = 10 * 60_000
const DOUBAO_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export function stopRun(accountId: string, target: Target) {
  for (const run of runs.values()) {
    if (run.accountId !== accountId) continue
    const matches = 'requestId' in target ? run.requestId === target.requestId :
      run.conversationId === target.conversationId && (!target.sessionId || run.sessionId === target.sessionId)
    if (matches) run.controller.abort()
  }
}

export function cancelAccountRuns(accountId: string) {
  for (const run of runs.values()) if (accountId === '*' || run.accountId === accountId) run.controller.abort()
}

async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > DOUBAO_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Doubao response is too large')
      }
      chunks.push(chunk.value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

async function request(proxy: string | undefined, account: Account, init: RequestInit): Promise<Response> {
  const response = await proxyFetch(proxy, DOUBAO_CHAT_URL, {
    ...init,
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${account.apiKey}`,
      'Content-Type': 'application/json',
      ...init.headers
    }
  }).catch(() => {
    init.signal?.throwIfAborted()
    throw new Error('Doubao 网络请求失败，请检查账号代理')
  })
  if (!response.ok) {
    await response.body?.cancel()
    // Ark answers 404 when the owner has not activated the model in the console.
    throw new Error(response.status === 404
      ? 'Doubao HTTP 404：请先在火山方舟控制台开通所选模型'
      : `Doubao HTTP ${response.status}`)
  }
  return response
}

export async function verifyAndListModels(accountId: string, draft?: DoubaoDraft): Promise<DoubaoModel[]> {
  const account = resolveDraft(await credentials(accountId), draft)
  const proxy = await loadAccountProxyUrl(accountId)
  const signal = AbortSignal.timeout(30_000)
  const response = await request(proxy, account, {
    method: 'POST',
    signal,
    body: JSON.stringify({
      model: account.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      thinking: { type: 'disabled' },
      stream: false
    })
  })
  await readBounded(response, signal)
  return fallbackModels
}

export async function isolatedDoubaoComplete(accountId: string, text: string, signal?: AbortSignal): Promise<string> {
  const result = await streamChat({
    accountId,
    conversationId: randomUUID(),
    requestId: randomUUID(),
    text,
    isolatedRun: true
  }, () => undefined, signal)
  return result.message.text
}

export async function streamChat(
  req: DoubaoChatRequest,
  emit: (event: DoubaoEvent) => void,
  externalSignal?: AbortSignal
): Promise<DoubaoChatResult> {
  if (req.isolatedRun && req.sessionId) throw new Error('Isolated Doubao run cannot reuse a session')
  if (req.isolatedRun && req.attachments?.length) throw new Error('Isolated Doubao run cannot read attachments')
  if (!req.requestId || !req.conversationId || runs.has(req.requestId)) throw new Error('Invalid Doubao run ID')
  if (!req.text.trim()) throw new Error('Doubao message is empty')
  for (const run of runs.values()) {
    if (run.accountId === req.accountId && (req.sessionId ? run.sessionId === req.sessionId :
      run.conversationId === req.conversationId)) throw new Error('Doubao 会话正在生成回复')
  }
  const controller = new AbortController()
  const run = { ...req, controller }
  runs.set(req.requestId, run)
  let allocated = false
  let committed = false
  const connectTimeout = new AbortController()
  const totalTimeout = new AbortController()
  const idle = new AbortController()
  const signal = AbortSignal.any([
    controller.signal,
    connectTimeout.signal,
    totalTimeout.signal,
    idle.signal,
    ...(externalSignal ? [externalSignal] : [])
  ])
  // A non-streamed reply sends its headers only after generation ends, so an isolated
  // run is bounded by the caller's signal (PeerSync: 120 s) and the total timeout instead.
  const connectTimer = req.isolatedRun
    ? undefined
    : setTimeout(() => connectTimeout.abort(), DOUBAO_CONNECT_TIMEOUT_MS)
  const totalTimer = setTimeout(() => totalTimeout.abort(), DOUBAO_TOTAL_TIMEOUT_MS)
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idle.abort(), DOUBAO_STREAM_IDLE_TIMEOUT_MS)
  }
  try {
    const account = resolveDraft(await credentials(req.accountId))
    const proxy = await loadAccountProxyUrl(req.accountId)
    signal.throwIfAborted()
    const isolated = req.isolatedRun === true
    const history = !isolated && req.sessionId ? getContents(req.accountId, req.sessionId) : []
    const messages: ChatTurn[] = [
      ...(!isolated && account.systemInstruction ? [{ role: 'system' as const, content: account.systemInstruction }] : []),
      ...history,
      { role: 'user', content: req.text }
    ]
    if (isolated && (messages.length !== 1 || messages[0]?.role !== 'user')) {
      throw new Error('Isolated Doubao run must send only the quoted prompt')
    }
    const body = JSON.stringify({
      model: account.model,
      messages: isolated ? [{ role: 'user', content: req.text }] : messages,
      stream: !isolated,
      // Seed models think by default. An isolated reply has 120 s, so it answers directly.
      ...(isolated ? { thinking: { type: 'disabled' } } : {}),
      ...(account.temperature !== undefined ? { temperature: account.temperature } : {})
    })
    const parsedBody = JSON.parse(body) as Record<string, unknown>
    if (isolated && (parsedBody.tools || parsedBody.functions || parsedBody.tool_choice)) {
      throw new Error('Isolated Doubao run cannot enable tools')
    }
    const response = await request(proxy, account, {
      method: 'POST',
      signal,
      headers: isolated ? { Accept: 'application/json' } : { Accept: 'text/event-stream' },
      body
    }).catch((error) => {
      if (!controller.signal.aborted && connectTimeout.signal.aborted) {
        throw new Error('Doubao 连接超时（45 秒未响应），请检查网络或账号代理')
      }
      throw error
    })
    clearTimeout(connectTimer)
    signal.throwIfAborted()
    const sessionId = isolated
      ? ''
      : req.sessionId ?? createSession(req.accountId, req.text.trim().slice(0, 60)).id
    allocated = !isolated && !req.sessionId
    if (!isolated) run.sessionId = sessionId
    const ids = { sessionId, accountId: req.accountId, requestId: req.requestId }
    emit({ ...ids, type: 'accepted' })
    let text = ''
    let usage: DoubaoUsage | undefined
    if (isolated) {
      const raw = await readBounded(response, signal)
      const payload = JSON.parse(raw) as {
        choices?: Array<{ message?: { content?: string } }>
        usage?: DoubaoUsage
        error?: { message?: string }
      }
      if (payload.error) throw new Error('Doubao request failed')
      text = payload.choices?.[0]?.message?.content ?? ''
      usage = payload.usage
    } else {
      if (!response.body) throw new Error('Doubao returned an empty stream')
      const reader = response.body.getReader()
      const cancel = () => { void reader.cancel().catch(() => undefined) }
      signal.addEventListener('abort', cancel, { once: true })
      const parser = new SseParser()
      const decoder = new TextDecoder()
      let size = 0
      resetIdle()
      try {
        while (true) {
          signal.throwIfAborted()
          const chunk = await reader.read()
          if (chunk.done) break
          size += chunk.value.byteLength
          if (size > DOUBAO_MAX_RESPONSE_BYTES) throw new Error('Doubao response is too large')
          resetIdle()
          for (const frame of parser.frames(decoder.decode(chunk.value, { stream: true }))) {
            if (!frame.data || frame.data === '[DONE]') continue
            const payload = JSON.parse(frame.data) as {
              choices?: Array<{ delta?: { content?: string } }>
              usage?: DoubaoUsage
            }
            text += payload.choices?.[0]?.delta?.content ?? ''
            if (payload.usage) usage = payload.usage
            emit({ ...ids, type: 'progress', text })
          }
        }
        for (const frame of [...parser.feed(decoder.decode()), ...parser.flush()]) {
          if (!frame.data || frame.data === '[DONE]') continue
          const payload = JSON.parse(frame.data) as { choices?: Array<{ delta?: { content?: string } }> }
          text += payload.choices?.[0]?.delta?.content ?? ''
        }
        signal.throwIfAborted()
      } catch (error) {
        if (!controller.signal.aborted && (idle.signal.aborted || totalTimeout.signal.aborted)) {
          throw new Error('Doubao 流式响应超时（长时间未收到数据），请重试')
        }
        throw error
      } finally {
        clearTimeout(idleTimer)
        signal.removeEventListener('abort', cancel)
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }
    if (!text.trim()) throw new Error('Doubao 未返回可用的文本回复')
    const message: DoubaoMessage = {
      id: req.requestId,
      role: 'bot',
      text,
      createdAt: Date.now(),
      usage
    }
    if (isolated) {
      committed = true
      return { sessionId: '', message }
    }
    appendTurn(req.accountId, sessionId, [
      { content: { role: 'user', content: req.text }, message: {
        id: req.userMessageId ?? randomUUID(), text: req.text, role: 'user', createdAt: Date.now()
      } },
      { content: { role: 'assistant', content: text }, message }
    ])
    committed = true
    return { sessionId, message }
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(totalTimer)
    clearTimeout(idleTimer)
    controller.abort()
    runs.delete(req.requestId)
    if (allocated && !committed && run.sessionId) deleteSession(req.accountId, run.sessionId)
  }
}
