import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkdownText, renderMarkdownBlocks } from '@/components/chat/MarkdownText'
import { MessageList } from '@/components/chat/MessageList'
import { BotListItem } from '@/components/sidebar/BotListItem'
import { findMessageMatchIds } from '@/lib/conversationSearch'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function buildMarkdownReport(sections: number): string {
  const parts: string[] = []
  for (let i = 0; i < sections; i++) {
    parts.push(
      `## Section ${i}: Architecture & Protocol Review`,
      '',
      `This paragraph reviews **adapter ${i}** with \`inlineCode(${i})\`, a [reference](https://example.com/doc/${i}), and ~~deprecated~~ notes.`,
      '',
      `- [x] Verify envelope framing for session ${i}`,
      `- [ ] Check reconnect backoff and timeout handling`,
      `- Stream chunk ordering & idempotency key ${i}`,
      '',
      '| Platform | Status | Latency |',
      '| :--- | :--- | ---: |',
      `| Grok Bot | online | ${12 + i} ms |`,
      `| Hermes | streaming | ${20 + i} ms |`,
      '',
      '```ts',
      `export function checkSession${i}(id: string): boolean {`,
      `  return id.length > 0 && id.startsWith('sess_')`,
      `}`,
      '```',
      ''
    )
  }
  return parts.join('\n')
}

function buildTranscript(botId: string, accountId: string, count: number): ChatMessage[] {
  const base = 1_760_000_000_000
  const section = buildMarkdownReport(2)
  const out: ChatMessage[] = []
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0
    out.push({
      id: `msg_${i}`,
      botId,
      accountId,
      role: isUser ? 'user' : 'bot',
      text: isUser
        ? `Question ${i}: please review adapter ${i} and summarize protocol tradeoffs.`
        : `### Analysis ${i}\n\n${section}`,
      createdAt: base + i * 60_000,
      ...(isUser ? { delivery: 'sent' as const } : {})
    })
  }
  return out
}

function makeBot(id: string, accountId: string): Bot {
  return {
    id,
    name: `Bot ${id}`,
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'grp_1',
    accountIds: [accountId],
    activeAccountId: accountId,
    activeSessionId: 'sess_1',
    memory: [],
    notes: '',
    createdAt: 1_760_000_000_000,
    unread: 0
  }
}

function makeAccount(id: string): BotAccount {
  return { id, platformId: 'hermes', displayName: id, handle: id, status: 'busy' }
}

it('bench: applies 200 streaming deltas to a 500-message transcript in botStore (80 bubble subscribers)', () => {
  const accountId = 'acc_bench'
  const bots = Array.from({ length: 40 }, (_, i) => makeBot(`bot_${i}`, accountId))
  const targetBot = bots[bots.length - 1]!
  const accounts = { [accountId]: makeAccount(accountId) }
  const messages = buildTranscript(targetBot.id, accountId, 500)
  const replyText = buildMarkdownReport(30)
  const steps = 200
  const slices = Array.from({ length: steps }, (_, i) => replyText.slice(0, Math.ceil((replyText.length * (i + 1)) / steps)))

  useBotStore.setState({
    bots,
    accounts,
    messages: { [targetBot.id]: messages },
    selectedBotId: targetBot.id,
    typing: { [targetBot.id]: true }
  })

  const subscribers = Array.from({ length: 80 }, () => () => {
    useBotStore.getState().bots.find((b) => b.id === targetBot.id)
  })
  const unsubs = subscribers.map((fn) => useBotStore.subscribe(fn))

  let errors = 0
  const start = performance.now()
  try {
    for (let i = 0; i < steps; i++) {
      useBotStore.getState().applyMessageDelta('msg_streaming', targetBot.id, accountId, slices[i]!)
    }
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  for (const unsub of unsubs) unsub()

  const finalList = useBotStore.getState().messages[targetBot.id] ?? []
  expect(errors).toBe(0)
  expect(finalList.length).toBe(501)
  expect(finalList[finalList.length - 1]?.text).toBe(replyText)
  record('store_stream_500msg_200deltas_ms', elapsed, steps * finalList.length, errors, { messages: finalList.length, deltas: steps })
})

it('bench: streams a 60-section Markdown report across 200 incremental renders', () => {
  const full = buildMarkdownReport(60)
  const steps = 200
  let errors = 0
  let lastHtml = ''
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const slice = full.slice(0, Math.ceil((full.length * step) / steps))
    try {
      lastHtml = renderToStaticMarkup(<MarkdownText text={slice} />)
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(lastHtml).toContain('checkSession59')
  record('markdown_long_stream_200_steps_ms', elapsed, full.length, errors, { bytes: full.length, steps })
})

it('bench: parses Markdown blocks across 200 streaming deltas of a 60-section report', () => {
  const full = buildMarkdownReport(60)
  const steps = 200
  let errors = 0
  let lastNodes: ReturnType<typeof renderMarkdownBlocks> = []
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const slice = full.slice(0, Math.ceil((full.length * step) / steps))
    try {
      lastNodes = renderMarkdownBlocks(slice, { locale: 'en' })
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(renderToStaticMarkup(<>{lastNodes}</>)).toContain('checkSession59')
  record('markdown_blocks_stream_200_steps_ms', elapsed, full.length, errors, { bytes: full.length, steps })
})

it('bench: re-renders MessageList (500-message history, 80-row window) across 200 streaming deltas', () => {
  const bot = makeBot('bot_list', 'acc_list')
  const account = makeAccount('acc_list')
  const base = buildTranscript(bot.id, account.id, 500)
  const replyText = buildMarkdownReport(20)
  const steps = 200
  let errors = 0
  let html = ''
  const onRetry = () => {}
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const slice = replyText.slice(0, Math.ceil((replyText.length * step) / steps))
    const list = step === 1
      ? [...base, { id: 'streaming', botId: bot.id, accountId: account.id, role: 'bot' as const, text: slice, createdAt: base[base.length - 1]!.createdAt + 60_000 }]
      : base
    const messages = step === 1 ? list : (() => {
      const copy = list.slice()
      copy[copy.length - 1] = { ...copy[copy.length - 1]!, text: slice }
      return copy
    })()
    try {
      html = renderToStaticMarkup(<MessageList bot={bot} messages={messages} accounts={[account]} typing onRetry={onRetry} />)
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(html).toContain('checkSession19')
  record('messagelist_stream_500msg_200deltas_ms', elapsed, steps * 80, errors, { totalMessages: 501, visibleMessages: 80, deltas: steps })
})

it('bench: runs open transcript search over 500 messages across 200 streaming deltas', () => {
  const messages = buildTranscript('bot_search', 'acc_search', 500)
  const replyText = buildMarkdownReport(20)
  const steps = 200
  let errors = 0
  let hits = 0
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const list = messages.slice()
    list[list.length - 1] = { ...list[list.length - 1]!, text: replyText.slice(0, Math.ceil((replyText.length * step) / steps)) }
    try {
      hits = findMessageMatchIds(list, 'adapter 42').length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(hits).toBeGreaterThan(0)
  record('transcript_search_500msg_200deltas_ms', elapsed, steps * messages.length, errors, { messages: messages.length, deltas: steps })
})

it('bench: re-renders the sidebar BotListItem preview across 200 streaming deltas', () => {
  const bot = makeBot('bot_sidebar', 'acc_sidebar')
  const reply = buildMarkdownReport(40)
  const steps = 200
  let errors = 0
  let html = ''
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const last: ChatMessage = {
      id: 'msg_live',
      botId: bot.id,
      accountId: bot.activeAccountId,
      role: 'bot',
      text: reply.slice(0, Math.ceil((reply.length * step) / steps)),
      createdAt: 1_760_000_000_000
    }
    try {
      html = renderToStaticMarkup(
        <BotListItem bot={bot} status="busy" last={last} typing={false} selected onSelect={() => {}} />
      )
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(html).toContain('Bot bot_sidebar')
  record('sidebar_preview_200deltas_ms', elapsed, steps, errors, { deltas: steps, finalBytes: reply.length })
})

it('bench: applies 200 streaming deltas to a 2,000-message transcript across 100 bots in botStore', () => {
  const accountId = 'acc_bench_large'
  const bots = Array.from({ length: 100 }, (_, i) => makeBot(`bot_large_${i}`, accountId))
  const targetBot = bots[bots.length - 1]!
  const accounts = { [accountId]: makeAccount(accountId) }
  const messages = buildTranscript(targetBot.id, accountId, 2_000)
  const replyText = buildMarkdownReport(30)
  const steps = 200
  const slices = Array.from({ length: steps }, (_, i) => replyText.slice(0, Math.ceil((replyText.length * (i + 1)) / steps)))

  useBotStore.setState({
    bots,
    accounts,
    messages: { [targetBot.id]: messages },
    selectedBotId: targetBot.id,
    typing: { [targetBot.id]: true }
  })

  let errors = 0
  const start = performance.now()
  try {
    for (let i = 0; i < steps; i++) {
      useBotStore.getState().applyMessageDelta('msg_streaming_large', targetBot.id, accountId, slices[i]!)
    }
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  const finalList = useBotStore.getState().messages[targetBot.id] ?? []
  expect(errors).toBe(0)
  expect(finalList.length).toBe(2_001)
  expect(finalList[finalList.length - 1]?.text).toBe(replyText)
  record('store_stream_2000msg_200deltas_ms', elapsed, steps * finalList.length, errors, { messages: finalList.length, bots: 100, deltas: steps })
})

it('bench: runs open transcript search over 2,000 messages across 200 streaming deltas', () => {
  const messages = buildTranscript('bot_search_2k', 'acc_search_2k', 2_000)
  const replyText = buildMarkdownReport(20)
  const steps = 200
  let errors = 0
  let hits = 0
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const list = messages.slice()
    list[list.length - 1] = { ...list[list.length - 1]!, text: replyText.slice(0, Math.ceil((replyText.length * step) / steps)) }
    try {
      hits = findMessageMatchIds(list, 'adapter 42').length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(hits).toBeGreaterThan(0)
  record('transcript_search_2000msg_200deltas_ms', elapsed, steps * messages.length, errors, { messages: messages.length, deltas: steps })
})

it('bench: persists and rehydrates a 15-bot workspace (6,000 messages) across 50 streaming flushes', async () => {
  const map = new Map<string, string>()
  let bytesWritten = 0
  vi.stubGlobal('localStorage', {
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { bytesWritten += k.length + v.length; map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) }
  })
  try {
    const bots = Array.from({ length: 15 }, (_, i) => makeBot(`bot_persist_${i}`, `acc_persist_${i}`))
    const accounts = Object.fromEntries(bots.map((b) => [b.activeAccountId, makeAccount(b.activeAccountId)]))
    const messages = Object.fromEntries(bots.map((b) => [b.id, buildTranscript(b.id, b.activeAccountId, 400)]))
    const target = bots[0]!
    useBotStore.setState({ bots, accounts, messages, selectedBotId: target.id })
    flushWorkspacePersistence()
    bytesWritten = 0

    const reply = buildMarkdownReport(10)
    const flushes = 50
    let errors = 0
    const start = performance.now()
    for (let i = 0; i < flushes; i++) {
      useBotStore.getState().applyMessageDelta(
        'msg_persist_live',
        target.id,
        target.activeAccountId,
        reply.slice(0, Math.ceil((reply.length * (i + 1)) / flushes))
      )
      flushWorkspacePersistence()
    }
    const elapsed = performance.now() - start
    const rehydrateStart = performance.now()
    await useBotStore.persist.rehydrate()
    const rehydrateMs = performance.now() - rehydrateStart
    const restored = Object.values(useBotStore.getState().messages).reduce((sum, list) => sum + list.length, 0)
    expect(errors).toBe(0)
    expect(restored).toBe(6_000)
    record('workspace_persist_15bots_50flushes_ms', elapsed, flushes * 6_000, errors, { bots: 15, messages: 6_000, flushes, bytesWritten })
    record('workspace_mib_written_50flushes', bytesWritten / (1024 * 1024), flushes, errors, { bytesWritten })
    record('workspace_rehydrate_15bots_ms', rehydrateMs, restored, errors, { messages: restored })
  } finally {
    vi.unstubAllGlobals()
  }
})
