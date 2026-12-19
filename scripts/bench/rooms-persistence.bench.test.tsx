import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { searchRoomMessages } from '@/lib/conversationSearch'
import type { CollabRoom, RoomMember, RoomMessage } from '@/rooms/model'
import { clearRoomPersistence, flushRoomPersistence, useRooms } from '@/rooms/roomStore'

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

function buildRooms(roomCount: number, msgsPerRoom: number): CollabRoom[] {
  const base = 1_760_000_000_000
  const body = buildMarkdownReport(1)
  return Array.from({ length: roomCount }, (_, r) => {
    const members: RoomMember[] = Array.from({ length: 4 }, (_, k) => ({
      botId: `bot_${r}_${k}`,
      accountId: `acc_${r}_${k}`,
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

afterEach(() => {
  flushRoomPersistence()
  clearRoomPersistence()
  vi.unstubAllGlobals()
})

it('bench: persists and rehydrates 10 collaboration rooms (3,000 messages) across 50 turn-completion flushes', async () => {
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
    const rooms = buildRooms(10, 300)
    useRooms.setState({ rooms, speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    flushRoomPersistence()
    bytesWritten = 0

    const reply = buildMarkdownReport(2)
    const flushes = 50
    let errors = 0
    const start = performance.now()
    for (let i = 0; i < flushes; i++) {
      const post: RoomMessage = {
        id: `turn_post_${i}`,
        author: 'Agent 0-0',
        authorBotId: 'bot_0_0',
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
    const elapsed = performance.now() - start
    const rehydrateStart = performance.now()
    await useRooms.persist.rehydrate()
    const rehydrateMs = performance.now() - rehydrateStart
    const restored = useRooms.getState().rooms.reduce((sum, r) => sum + r.messages.length, 0)
    expect(errors).toBe(0)
    expect(restored).toBe(3_050)
    record('room_persist_10rooms_50flushes_ms', elapsed, flushes * 3_000, errors, { rooms: 10, messages: restored, flushes, bytesWritten })
    record('room_persist_mib_written_50flushes', bytesWritten / (1024 * 1024), flushes, errors, { bytesWritten })
    record('room_rehydrate_10rooms_ms', rehydrateMs, restored, errors, { messages: restored })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('bench: searches 10 collaboration rooms (3,000 messages) across 40 command-palette queries', () => {
  const rooms = buildRooms(10, 300)
  const queries = Array.from({ length: 40 }, (_, i) => {
    if (i % 4 === 0) return 'review milestone'
    if (i % 4 === 1) return 'agent 0'
    if (i % 4 === 2) return 'checksession0'
    return `nonexistent_token_${i}`
  })
  const MAX_MESSAGE_HITS = 10
  let errors = 0
  let totalHits = 0
  const start = performance.now()
  for (const query of queries) {
    try {
      totalHits += searchRoomMessages(rooms, query, MAX_MESSAGE_HITS).length
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(totalHits).toBeGreaterThan(0)
  record('room_search_10rooms_40queries_ms', elapsed, queries.length * 3_000, errors, { rooms: rooms.length, queries: queries.length, totalHits })
})
