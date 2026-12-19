import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { WorkspaceCanvas } from '@/components/canvas/WorkspaceCanvas'
import { MessageList } from '@/components/chat/MessageList'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { BotListItem } from '@/components/sidebar/BotListItem'
import type { CollabRoom, RoomMember, RoomMessage } from '@/rooms/model'
import { clearRoomPersistence, flushRoomPersistence, useRooms } from '@/rooms/roomStore'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'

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

const bot: Bot = {
  id: 'bot_client',
  name: 'Client Bot',
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'grp_1',
  accountIds: ['acc_client'],
  activeAccountId: 'acc_client',
  activeSessionId: 'sess_1',
  memory: [],
  notes: '',
  createdAt: 1_760_000_000_000,
  unread: 0
}
const account: BotAccount = { id: 'acc_client', platformId: 'hermes', displayName: 'acc_client', status: 'busy' }
const onRetry = () => {}

function mountHost(): { host: HTMLDivElement; dispose: () => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  return {
    host,
    dispose: () => host.remove()
  }
}

function benchMessageList(steps: number): { ms: number; textLength: number } {
  const base = buildTranscript(bot.id, account.id, 500)
  const reply = buildMarkdownReport(20)
  const slices = Array.from({ length: steps }, (_, i) => reply.slice(0, Math.ceil((reply.length * (i + 1)) / steps)))
  let messages: ChatMessage[] = [
    ...base,
    { id: 'msg_live', botId: bot.id, accountId: account.id, role: 'bot', text: '', createdAt: base[base.length - 1]!.createdAt + 60_000 }
  ]
  const { host, dispose } = mountHost()
  const root = createRoot(host)
  try {
    flushSync(() => {
      root.render(<MessageList bot={bot} messages={messages} accounts={[account]} typing onRetry={onRetry} />)
    })
    const start = performance.now()
    for (let i = 0; i < steps; i++) {
      const next = messages.slice()
      next[next.length - 1] = { ...next[next.length - 1]!, text: slices[i]! }
      messages = next
      flushSync(() => {
        root.render(<MessageList bot={bot} messages={messages} accounts={[account]} typing onRetry={onRetry} />)
      })
    }
    const ms = performance.now() - start
    const textLength = host.textContent?.length ?? 0
    flushSync(() => root.unmount())
    return { ms, textLength }
  } finally {
    dispose()
  }
}

function benchMarkdown(steps: number): { ms: number; textLength: number } {
  const full = buildMarkdownReport(60)
  const slices = Array.from({ length: steps }, (_, i) => full.slice(0, Math.ceil((full.length * (i + 1)) / steps)))
  const { host, dispose } = mountHost()
  const root = createRoot(host)
  try {
    flushSync(() => root.render(<MarkdownText text="" />))
    const start = performance.now()
    for (let i = 0; i < steps; i++) {
      const slice = slices[i]!
      flushSync(() => root.render(<MarkdownText text={slice} />))
    }
    const ms = performance.now() - start
    const textLength = host.textContent?.length ?? 0
    flushSync(() => root.unmount())
    return { ms, textLength }
  } finally {
    dispose()
  }
}

function benchChatWithSidebar(steps: number): { ms: number; textLength: number } {
  const base = buildTranscript(bot.id, account.id, 500)
  const reply = buildMarkdownReport(30)
  const slices = Array.from({ length: steps }, (_, i) => reply.slice(0, Math.ceil((reply.length * (i + 1)) / steps)))
  let messages: ChatMessage[] = [
    ...base,
    { id: 'msg_live', botId: bot.id, accountId: account.id, role: 'bot', text: '', createdAt: base[base.length - 1]!.createdAt + 60_000 }
  ]
  const { host, dispose } = mountHost()
  const root = createRoot(host)
  try {
    const renderFrame = () => (
      <>
        <BotListItem bot={bot} status="busy" last={messages[messages.length - 1]} typing={false} selected onSelect={() => {}} />
        <MessageList bot={bot} messages={messages} accounts={[account]} typing onRetry={onRetry} />
      </>
    )
    flushSync(() => root.render(renderFrame()))
    const start = performance.now()
    for (let i = 0; i < steps; i++) {
      const next = messages.slice()
      next[next.length - 1] = { ...next[next.length - 1]!, text: slices[i]! }
      messages = next
      flushSync(() => root.render(renderFrame()))
    }
    const ms = performance.now() - start
    const textLength = host.textContent?.length ?? 0
    flushSync(() => root.unmount())
    return { ms, textLength }
  } finally {
    dispose()
  }
}

function persistedWorkspaceBytes(): number {
  let total = 0
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith('bothub-workspace-v1')) total += (localStorage.getItem(key)?.length ?? 0) + key.length
  }
  return total
}

async function benchWorkspacePersist(flushes: number): Promise<{ ms: number; bytesWritten: number; rehydrateMs: number; restoredMessages: number }> {
  const bots = Array.from({ length: 15 }, (_, i) => ({
    ...bot,
    id: `bot_persist_${i}`,
    activeAccountId: `acc_persist_${i}`,
    accountIds: [`acc_persist_${i}`]
  }))
  const accounts = Object.fromEntries(bots.map((b) => [b.activeAccountId, { ...account, id: b.activeAccountId }]))
  const messages = Object.fromEntries(bots.map((b) => [b.id, buildTranscript(b.id, b.activeAccountId, 400)]))
  const target = bots[0]!
  const reply = buildMarkdownReport(10)
  useBotStore.setState({ bots, accounts, messages, selectedBotId: target.id })
  flushWorkspacePersistence()

  const originalSetItem = Storage.prototype.setItem
  let bytesWritten = 0
  Storage.prototype.setItem = function (key: string, value: string) {
    bytesWritten += key.length + value.length
    return originalSetItem.call(this, key, value)
  }
  let ms = 0
  try {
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
    ms = performance.now() - start
  } finally {
    Storage.prototype.setItem = originalSetItem
  }

  const rehydrateStart = performance.now()
  await useBotStore.persist.rehydrate()
  const rehydrateMs = performance.now() - rehydrateStart
  const restoredCount = Object.values(useBotStore.getState().messages).reduce((sum, list) => sum + list.length, 0)
  return { ms, bytesWritten, rehydrateMs, restoredMessages: restoredCount }
}

function buildRooms(roomCount: number, msgsPerRoom: number): CollabRoom[] {
  const base = 1_760_000_000_000
  const body = buildMarkdownReport(1)
  return Array.from({ length: roomCount }, (_, r) => {
    const members: RoomMember[] = Array.from({ length: 4 }, (_, k) => ({
      botId: `bot_room_${r}_${k}`,
      accountId: `acc_room_${r}_${k}`,
      platform: 'hermes',
      name: `Agent ${r}-${k}`,
      sessionId: `sess_${r}_${k}`,
      cursor: msgsPerRoom
    }))
    const messages: RoomMessage[] = Array.from({ length: msgsPerRoom }, (_, m) => {
      if (m % 25 === 0) {
        return { id: `rm_${r}_${m}`, author: 'User', text: `@${members[0]!.name} review milestone ${m}\n\n${body}`, createdAt: base + m * 60_000 }
      }
      const author = members[m % members.length]!
      const target = members[(m + 1) % members.length]!
      const isFinal = m === msgsPerRoom - 1
      return {
        id: `rm_${r}_${m}`,
        author: author.name,
        authorBotId: author.botId,
        text: isFinal ? `[FINAL]\n# Final ${r}\n\n${body}` : `@${target.name} check item ${m}\n\n${body}`,
        ...(isFinal ? { final: true } : {}),
        createdAt: base + m * 60_000
      }
    })
    return {
      id: `room_${r}`,
      title: `Release Room ${r}`,
      members,
      messages,
      mode: 'auto',
      limit: 8,
      brief: `Coordinate release ${r}`,
      coordinatorId: members[0]!.botId,
      finalId: messages.at(-1)?.id,
      createdAt: base
    }
  })
}

async function benchRoomPersist(flushes: number): Promise<{ ms: number; bytesWritten: number; rehydrateMs: number; restoredMessages: number }> {
  clearRoomPersistence()
  const rooms = buildRooms(10, 300)
  useRooms.setState({ rooms, speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  flushRoomPersistence()

  const reply = buildMarkdownReport(2)
  const originalSetItem = Storage.prototype.setItem
  let bytesWritten = 0
  Storage.prototype.setItem = function (key: string, value: string) {
    bytesWritten += key.length + value.length
    return originalSetItem.call(this, key, value)
  }
  let ms = 0
  try {
    const start = performance.now()
    for (let i = 0; i < flushes; i++) {
      const post: RoomMessage = {
        id: `turn_post_${i}`,
        author: 'Agent 0-0',
        authorBotId: 'bot_room_0_0',
        text: `${reply}\n\nTurn ${i} completed.`,
        final: true,
        createdAt: 1_761_000_000_000 + i
      }
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => r.id === 'room_0'
          ? {
              ...r,
              finalId: post.id,
              messages: [...r.messages, post],
              members: r.members.map((m, idx) => idx === 0 ? { ...m, cursor: r.messages.length + 1 } : m)
            }
          : r)
      }))
      flushRoomPersistence()
    }
    ms = performance.now() - start
  } finally {
    Storage.prototype.setItem = originalSetItem
  }

  const rehydrateStart = performance.now()
  await useRooms.persist.rehydrate()
  const rehydrateMs = performance.now() - rehydrateStart
  const restoredMessages = useRooms.getState().rooms.reduce((sum, r) => sum + r.messages.length, 0)
  clearRoomPersistence()
  return { ms, bytesWritten, rehydrateMs, restoredMessages }
}

function benchWorkspaceCanvas(steps: number): { ms: number; textLength: number } {
  const bots = Array.from({ length: 15 }, (_, i) => ({
    ...bot,
    id: `bot_canvas_${i}`,
    name: `Agent ${i}`,
    activeAccountId: `acc_canvas_${i}`,
    accountIds: [`acc_canvas_${i}`],
    unread: i % 4 === 1 ? 2 : 0
  }))
  const accounts = Object.fromEntries(bots.map((b) => [b.activeAccountId, { ...account, id: b.activeAccountId, status: 'online' as const }]))
  const messages = Object.fromEntries(bots.map((b) => [b.id, buildTranscript(b.id, b.activeAccountId, 60)]))
  const rooms: CollabRoom[] = Array.from({ length: 5 }, (_, r) => {
    const members: RoomMember[] = Array.from({ length: 4 }, (_, k) => {
      const b = bots[(r * 3 + k) % bots.length]!
      return { botId: b.id, accountId: b.activeAccountId, platform: b.platformId, name: b.name, cursor: 0 }
    })
    const roomMessages: RoomMessage[] = Array.from({ length: 100 }, (_, m) => {
      if (m % 20 === 0) {
        return { id: `rm_${r}_${m}`, author: 'User', text: `@${members[0]!.name} review ${m}\n\n${buildMarkdownReport(1)}`, createdAt: 1_760_000_000_000 + m }
      }
      const author = members[m % members.length]!
      const target = members[(m + 1) % members.length]!
      const isFinal = m === 99
      return {
        id: `rm_${r}_${m}`,
        author: author.name,
        authorBotId: author.botId,
        text: isFinal ? `[FINAL]\n# Final ${r}\n\n${buildMarkdownReport(2)}` : `@${target.name} check ${m}\n\n${buildMarkdownReport(1)}`,
        ...(isFinal ? { final: true } : {}),
        createdAt: 1_760_000_000_000 + m
      }
    })
    return {
      id: `room_canvas_${r}`,
      title: `Room ${r}`,
      members,
      messages: roomMessages,
      mode: 'auto',
      limit: 8,
      brief: `Brief ${r}`,
      coordinatorId: members[0]!.botId,
      finalId: roomMessages.at(-1)?.id,
      createdAt: 1_760_000_000_000
    }
  })
  useBotStore.setState({ bots, accounts, messages, selectedBotId: bots[0]!.id, canvasOpen: true })
  useRooms.setState({ rooms, speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  const reply = buildMarkdownReport(16)
  const target = bots[0]!

  const { host, dispose } = mountHost()
  const root = createRoot(host)
  try {
    flushSync(() => root.render(<WorkspaceCanvas />))
    const start = performance.now()
    for (let i = 0; i < steps; i++) {
      const slice = reply.slice(0, Math.ceil((reply.length * (i + 1)) / steps))
      flushSync(() => {
        useBotStore.getState().applyMessageDelta('canvas_live_msg', target.id, target.activeAccountId, slice)
      })
    }
    const ms = performance.now() - start
    const textLength = host.textContent?.length ?? 0
    flushSync(() => root.unmount())
    return { ms, textLength }
  } finally {
    dispose()
  }
}

async function runAll(rounds: number) {
  const results: Record<string, number[]> = {}
  const steps = 200
  // Warmup pass so JIT and lazy caches reach steady state before measuring.
  benchMessageList(20)
  benchMarkdown(20)
  benchChatWithSidebar(20)
  benchWorkspaceCanvas(20)
  await benchWorkspacePersist(2)
  await benchRoomPersist(2)
  for (let r = 0; r < rounds; r++) {
    const ml = benchMessageList(steps)
    const md = benchMarkdown(steps)
    const chat = benchChatWithSidebar(steps)
    const canvas = benchWorkspaceCanvas(steps)
    const persist = await benchWorkspacePersist(50)
    const roomPersist = await benchRoomPersist(50)
    if (!ml.textLength || !md.textLength || !chat.textLength || !canvas.textLength || persist.restoredMessages < 6_000 || !persistedWorkspaceBytes() || roomPersist.restoredMessages !== 3_050) {
      throw new Error('empty render or lost messages')
    }
    ;(results['client_messagelist_500msg_200deltas_ms'] ??= []).push(ml.ms)
    ;(results['client_markdown_60section_200deltas_ms'] ??= []).push(md.ms)
    ;(results['client_chat_with_sidebar_200deltas_ms'] ??= []).push(chat.ms)
    ;(results['client_canvas_15bots_5rooms_200deltas_ms'] ??= []).push(canvas.ms)
    ;(results['client_workspace_persist_15bots_50flushes_ms'] ??= []).push(persist.ms)
    ;(results['client_workspace_mib_written_50flushes'] ??= []).push(persist.bytesWritten / (1024 * 1024))
    ;(results['client_workspace_rehydrate_15bots_ms'] ??= []).push(persist.rehydrateMs)
    ;(results['client_room_persist_10rooms_50flushes_ms'] ??= []).push(roomPersist.ms)
    ;(results['client_room_persist_mib_written_50flushes'] ??= []).push(roomPersist.bytesWritten / (1024 * 1024))
    ;(results['client_room_rehydrate_10rooms_ms'] ??= []).push(roomPersist.rehydrateMs)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  const summary: Record<string, { medianMs: number; minMs: number; maxMs: number; runs: number }> = {}
  for (const [metric, values] of Object.entries(results)) {
    const sorted = [...values].sort((a, b) => a - b)
    summary[metric] = {
      medianMs: sorted[Math.floor(sorted.length / 2)]!,
      minMs: sorted[0]!,
      maxMs: sorted[sorted.length - 1]!,
      runs: sorted.length
    }
  }
  return summary
}

Object.assign(window, { __runClientBench: runAll })
document.title = 'botark-client-bench-ready'
