import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { MobileSnapshotJsonEncoder } from '../../../main/mobileSync/snapshotJson'
import { applyMobileSnapshotPatch, diffMobileSnapshots } from '@shared/mobileSync'
import { useBotStore } from '@/store/botStore'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import type { Bot } from '@/types'
import { turnPrompt, type CollabRoom, type RoomMember, type RoomMessage } from './model'
import {
  DEFAULT_MEMORY_MAX_CHARS,
  DEFAULT_MEMORY_PROMPT_CHARS,
  DEFAULT_PROMPT_MAX_CHARS,
  MAX_MEMORY_MAX_CHARS,
  MAX_PROMPT_MAX_CHARS,
  advanceRoomMemory,
  compactRoomMemory,
  normalizeRoomMemory,
  normalizeRoomPromptBudget,
  resolveRoomPromptBudget,
  roomMemoryBlock,
  setRoomMemoryNotes
} from './roomMemory'
import {
  continueRoom,
  flushRoomPersistence,
  roomRunFinished,
  stopRoom,
  submitBrief,
  updateRoomConfig,
  useRooms
} from './roomStore'

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const roster: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

function makeRoom(messages: RoomMessage[], overrides: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'room_budget',
    title: 'Budget Room',
    members: roster,
    messages,
    mode: 'auto',
    limit: 4,
    brief: messages.find((m) => m.author === 'User')?.text ?? 'Coordinate the spec',
    ...overrides
  }
}

function denseDiscussion(turns: number): RoomMessage[] {
  const messages: RoomMessage[] = [
    {
      id: 'u0',
      author: 'User',
      text: '[DECISION] 保留早期人类架构决策：所有群聊记忆必须本地有界存储，默认注入预算保持 2,200 字符。\n[CONSTRAINT] 必须保持六个语言环境完整翻译，不得破坏移动端快照同步。\n参考 `docs/spec/room-budgets.md`。'
    }
  ]
  for (let i = 1; i < turns; i++) {
    const isHuman = i % 7 === 0
    const member = roster[i % roster.length]!
    messages.push({
      id: `m_${i}`,
      author: isHuman ? 'User' : member.name,
      ...(isHuman ? {} : { authorBotId: member.botId }),
      text: isHuman
        ? `[DECISION] 人类决策 ${i}：第 ${i} 阶段接口保持向后兼容，冻结 schema v${(i % 3) + 1}。\nArtifact: \`src/rooms/stage-${i}.ts\``
        : `[DECISION] Bot proposal ${i}: keep shard_${i} debounced at 350ms with deterministic ordering.\nSee \`src/renderer/src/rooms/shard-${i}.ts\` and https://example.com/rfcs/turn-${i}.\n\n${'```ts\nexport const step = () => 1;\n```\n'.repeat(12)}`
    })
  }
  return messages
}

describe('Issue #249: decoupled room memory storage vs prompt injection budgets', () => {
  it('raises stored working memory above 4k chars while keeping default injection at 2.2k and Large at 8k', () => {
    expect(DEFAULT_MEMORY_MAX_CHARS).toBeGreaterThanOrEqual(32_000)
    expect(MAX_MEMORY_MAX_CHARS).toBe(64_000)
    expect(DEFAULT_MEMORY_PROMPT_CHARS).toBe(2_200)
    expect(DEFAULT_PROMPT_MAX_CHARS).toBe(12_000)

    const messages = denseDiscussion(90)
    const room = advanceRoomMemory(makeRoom(messages), { now: 100 })
    const memory = room.memory!
    const fullStored = roomMemoryBlock(memory, { maxChars: DEFAULT_MEMORY_MAX_CHARS })
    expect(fullStored.length).toBeGreaterThan(4_000)

    // Early human decisions are no longer evicted at the old ~4k storage cliff.
    const humanTexts = memory.decisions.filter((d) => d.source === 'human').map((d) => d.text)
    expect(humanTexts.some((t) => t.includes('人类决策 7'))).toBe(true)
    expect(humanTexts.some((t) => t.includes('人类决策 14'))).toBe(true)
    expect(memory.artifacts.some((a) => a.ref === 'src/rooms/stage-7.ts')).toBe(true)

    const freshDot = { ...roster[1]!, cursor: 0, sessionId: undefined }
    const defaultPrompt = turnPrompt(room, freshDot, messages.at(-1))
    const defaultMemorySection = defaultPrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0] ?? ''
    expect(defaultMemorySection.length).toBeLessThanOrEqual(DEFAULT_MEMORY_PROMPT_CHARS)
    expect(defaultPrompt.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)

    const largeRoom: CollabRoom = { ...room, promptBudget: { preset: 'large' } }
    const largePrompt = turnPrompt(largeRoom, freshDot, messages.at(-1))
    const largeMemorySection = largePrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0] ?? ''
    expect(largeMemorySection.length).toBeGreaterThan(defaultMemorySection.length)
    expect(largeMemorySection.length).toBeLessThanOrEqual(8_000)
    expect(largeMemorySection).toContain('人类决策 7')
    expect(largePrompt.length).toBeLessThanOrEqual(48_000)

    const compactRoom: CollabRoom = { ...room, promptBudget: { preset: 'compact' } }
    const compactPrompt = turnPrompt(compactRoom, freshDot, messages.at(-1))
    const compactMemorySection = compactPrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0] ?? ''
    expect(compactMemorySection.length).toBeLessThanOrEqual(1_200)
    expect(compactPrompt.length).toBeLessThanOrEqual(6_000)
  })

  it('resolves preset defaults and clamps custom numeric overrides within safe bounds', () => {
    expect(MAX_PROMPT_MAX_CHARS).toBe(64_000)
    expect(resolveRoomPromptBudget(undefined)).toMatchObject({
      maxChars: 12_000,
      memoryMaxChars: 2_200,
      recentWindow: 8,
      maxMessageChars: 1_200
    })
    expect(resolveRoomPromptBudget({ preset: 'default' })).toMatchObject({
      maxChars: 12_000,
      memoryMaxChars: 2_200,
      recentWindow: 8,
      maxMessageChars: 1_200
    })
    expect(resolveRoomPromptBudget({ preset: 'compact' })).toMatchObject({
      maxChars: 6_000,
      memoryMaxChars: 1_200,
      recentWindow: 6
    })
    expect(resolveRoomPromptBudget({ preset: 'large' })).toMatchObject({
      maxChars: 48_000,
      memoryMaxChars: 8_000,
      recentWindow: 16
    })
    expect(resolveRoomPromptBudget({
      preset: 'custom',
      maxChars: 999_999,
      memoryMaxChars: -50,
      recentWindow: 500,
      maxMessageChars: 1
    })).toMatchObject({
      maxChars: 64_000,
      memoryMaxChars: 0,
      recentWindow: 32,
      maxMessageChars: 160
    })
    expect(resolveRoomPromptBudget({
      preset: 'custom',
      maxChars: 10,
      memoryMaxChars: 999_999,
      recentWindow: 0,
      maxMessageChars: 99_999
    })).toMatchObject({
      maxChars: 1_200,
      memoryMaxChars: 24_000,
      recentWindow: 1,
      maxMessageChars: 4_000
    })

    expect(normalizeRoomPromptBudget(undefined)).toBeUndefined()
    expect(normalizeRoomPromptBudget({ preset: 'default' })).toBeUndefined()
    expect(normalizeRoomPromptBudget({ preset: 'nope', maxChars: Number.NaN })).toBeUndefined()
    expect(normalizeRoomPromptBudget({ preset: 'custom', maxChars: 20_000.4, recentWindow: 12 })).toEqual({
      preset: 'custom',
      maxChars: 20_000,
      recentWindow: 12
    })

    // Explicit turnPrompt options still override the room preset for programmatic callers.
    const room = advanceRoomMemory(makeRoom(denseDiscussion(30)), { now: 1 })
    const withLarge: CollabRoom = { ...room, promptBudget: { preset: 'large' } }
    const explicit = turnPrompt(withLarge, { ...roster[0]!, cursor: 0 }, undefined, { maxChars: 3_000, recentWindow: 4 })
    expect(explicit.length).toBeLessThanOrEqual(3_000)
  })

  it('archives overflow human decisions and stays single-pass idempotent across all caps in [0, ceiling]', () => {
    const messages: RoomMessage[] = Array.from({ length: 160 }, (_, i) => ({
      id: `h_${i}`,
      author: 'User',
      text: `[DECISION] Human rule ${i}: preserve invariant ${i} 🚀 across shard compaction and mobile sync.\nRef: \`docs/rules/rule-${i}.md\``
    }))
    const full = advanceRoomMemory(makeRoom(messages), { now: 10 }).memory!
    const withNotes = setRoomMemoryNotes(full, 'Pinned invariant: never split UTF-16 🚀 pairs.', { now: 20 })!

    for (const cap of [0, 1, 32, 64, 128, 255, 256, 1_500, 4_000, 8_000, 16_000, 32_000, 48_000, 64_000, 128_000]) {
      const compacted = compactRoomMemory(withNotes, cap)
      const again = compactRoomMemory(compacted, cap)
      expect(again).toBe(compacted)
      expect(again).toEqual(compacted)
      const rendered = roomMemoryBlock(compacted, { maxChars: cap })
      expect(rendered.length).toBeLessThanOrEqual(cap)
      expect(LONE_SURROGATE_RE.test(rendered)).toBe(false)
      if (cap === 0) {
        expect(compacted.decisions).toEqual([])
        expect(compacted.archive ?? []).toEqual([])
      }
    }

    const tight = compactRoomMemory(withNotes, 4_000)
    expect(tight.decisions.length).toBeLessThan(withNotes.decisions.length)
    expect(tight.archive?.some((d) => d.text.includes('Human rule 0:'))).toBe(true)
    expect(tight.archive?.every((d) => d.source === 'human')).toBe(true)

    // Re-expanding to the default 32k cap recovers archived human decisions without rescanning messages.
    const expanded = compactRoomMemory(tight, DEFAULT_MEMORY_MAX_CHARS)
    expect(expanded.decisions.some((d) => d.text.includes('Human rule 0:'))).toBe(true)

    // Normalization of untrusted persisted archive strips secrets and keeps idempotency.
    const normalized = normalizeRoomMemory({
      ...tight,
      archive: [
        ...(tight.archive ?? []),
        { messageId: 'leak', author: 'User', kind: 'decision', source: 'human', text: 'See https://u:secret@example.com/a?token=abc and /Users/alice/private/x.ts' }
      ]
    }, 4_000)!
    expect(JSON.stringify(normalized)).not.toContain('secret')
    expect(JSON.stringify(normalized)).not.toContain('token=abc')
    expect(JSON.stringify(normalized)).not.toContain('/Users/alice')
    expect(compactRoomMemory(normalized, 4_000)).toBe(normalized)
  })

  it('preserves trusted entry identity across steady-state folds and renders newest-first memory within 2.2k', () => {
    let room = advanceRoomMemory(makeRoom(denseDiscussion(120)), { now: 10 })
    const beforeMemory = room.memory!
    expect(roomMemoryBlock(beforeMemory, { maxChars: DEFAULT_MEMORY_MAX_CHARS }).length).toBeGreaterThan(16_000)
    const survivingDecision = beforeMemory.decisions.at(-1)!
    const survivingArtifact = beforeMemory.artifacts.at(-1)!

    const next = advanceRoomMemory({
      ...room,
      messages: [...room.messages, { id: 'steady_1', author: 'Muse', authorBotId: 'muse', text: 'Quick status ack' }]
    }, { now: 20 })
    expect(next.memory!.decisions.find((d) => d.messageId === survivingDecision.messageId && d.text === survivingDecision.text)).toBe(survivingDecision)
    expect(next.memory!.artifacts.find((a) => a.ref === survivingArtifact.ref)).toBe(survivingArtifact)

    const light = advanceRoomMemory(makeRoom([
      { id: 'u', author: 'User', text: '[DECISION] Keep newest digest lines within the 2.2k budget.' },
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `p_${i}`,
        author: 'Muse',
        authorBotId: 'muse',
        text: `Progress update ${i} on the rollout checklist and verification results.`
      }))
    ]), { now: 30 })
    const block = roomMemoryBlock(light.memory, { maxChars: 2_200 })
    expect(block.length).toBeLessThanOrEqual(2_200)
    expect(block).toContain('Room memory (earlier context):')
    expect(block).toContain('Keep newest digest lines within the 2.2k budget.')
    const digestIndices = [...block.matchAll(/- #(\d+) /g)].map((m) => Number(m[1]))
    expect(digestIndices.length).toBeGreaterThan(0)
    // Newest folded turn is retained over oldest digest lines.
    expect(digestIndices.at(-1)).toBe(light.memory!.digest.at(-1)!.index)
    expect(digestIndices.length).toBeLessThan(light.memory!.digest.length)
  })

  it('never truncates when maxChars >= exact full rendered length across labeled artifacts, digest headers, notes, and archive', () => {
    const minimal: import('./roomMemory').RoomMemory = {
      version: 1,
      coveredCount: 2,
      foldedCount: 2,
      updatedAt: 1,
      decisions: [],
      artifacts: [{ ref: 'https://example.com/a.png', label: 'diagram.png', author: 'Muse', messageId: 'm1', kind: 'url' }],
      digest: [
        { index: 1, messageId: 'm1', author: 'Muse', text: 'Hello' },
        { index: 2, messageId: 'm2', author: 'Muse', text: 'World' }
      ]
    }
    const minimalFull = roomMemoryBlock(minimal, { maxChars: 10_000 })
    expect(minimalFull.length).toBe(154)
    expect(roomMemoryBlock(minimal, { maxChars: 154 })).toBe(minimalFull)
    expect(roomMemoryBlock(minimal, { maxChars: 153 }).length).toBeLessThanOrEqual(153)

    const richBase = advanceRoomMemory(makeRoom(denseDiscussion(40)), { now: 5 }).memory!
    const richWithNotes = setRoomMemoryNotes(richBase, 'Pinned: exact boundary accounting.', { now: 6 })!
    const foldedOverflow: import('./roomMemory').RoomMemory = {
      ...minimal,
      foldedCount: 42,
      notes: 'Keep exact lengths.',
      decisions: [
        { messageId: 'm1', author: 'User', kind: 'decision', source: 'human', text: 'Human rule alpha.' },
        { messageId: 'm2', author: 'Muse', kind: 'constraint', source: 'bot', text: 'Bot proposal beta.' }
      ],
      archive: [{ messageId: 'm0', author: 'User', kind: 'decision', source: 'human', text: 'Archived human rule zero.' }]
    }
    const unlabeledArtifacts: import('./roomMemory').RoomMemory = {
      ...minimal,
      artifacts: [{ ref: 'src/a.ts', author: 'Dot', messageId: 'm1', kind: 'file' }]
    }

    for (const mem of [minimal, unlabeledArtifacts, foldedOverflow, richBase, richWithNotes]) {
      for (const plainAssistant of [false, true]) {
        for (const includeArchive of [false, true]) {
          const full = roomMemoryBlock(mem, { maxChars: 100_000, plainAssistant, includeArchive })
          for (const cap of [full.length, full.length + 1, full.length + 2, full.length + 32]) {
            expect(
              roomMemoryBlock(mem, { maxChars: cap, plainAssistant, includeArchive }),
              `full fit cap=${cap} fullLen=${full.length} plain=${plainAssistant} archive=${includeArchive}`
            ).toBe(full)
          }
          for (let cap = Math.max(0, full.length - 80); cap < full.length; cap++) {
            const block = roomMemoryBlock(mem, { maxChars: cap, plainAssistant, includeArchive })
            expect(block.length).toBeLessThanOrEqual(cap)
            expect(LONE_SURROGATE_RE.test(block)).toBe(false)
          }
        }
      }
    }
  })
})

describe('Issue #249: per-room promptBudget store, persistence, and mobile snapshot sync', () => {
  const persisted = new Map<string, string>()

  beforeEach(() => {
    persisted.clear()
    vi.stubGlobal('localStorage', {
      get length() { return persisted.size },
      key: (i: number) => [...persisted.keys()][i] ?? null,
      getItem: (k: string) => persisted.get(k) ?? null,
      setItem: (k: string, v: string) => { persisted.set(k, String(v)) },
      removeItem: (k: string) => { persisted.delete(k) }
    })
    const room = advanceRoomMemory(makeRoom(denseDiscussion(8)), { now: 100 })
    useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    useBotStore.setState({
      bots: roster.map((m) => ({
        id: m.botId, name: m.name, emoji: '', description: '', platformId: m.platform, groupId: 'g1',
        accountIds: [m.accountId], activeAccountId: m.accountId, memory: [], notes: '', createdAt: 1, unread: 0
      } as Bot)),
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: 'muse', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
      },
      messages: {},
      groups: []
    })
  })

  afterEach(() => {
    stopRoom('room_budget')
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('persists per-room promptBudget across reload and preserves mobile fast-path caching & byte-identity', async () => {
    const build = createMobileSnapshotBuilder()
    const before = build(undefined, {})
    expect(before.rooms?.[0]?.promptBudget).toBeUndefined()

    updateRoomConfig('room_budget', { promptBudget: { preset: 'large' } })
    expect(useRooms.getState().rooms[0]?.promptBudget).toEqual({ preset: 'large' })

    const afterLarge = build(undefined, {})
    expect(afterLarge.rooms?.[0]?.promptBudget).toEqual({ preset: 'large' })
    // Prompt budget edits reuse derived tasks, members, and message tails (sameTaskSnapshot).
    expect(afterLarge.rooms?.[0]?.members).toBe(before.rooms?.[0]?.members)
    expect(afterLarge.rooms?.[0]?.tasks).toBe(before.rooms?.[0]?.tasks)
    expect(afterLarge.rooms?.[0]?.messages).toBe(before.rooms?.[0]?.messages)
    expect(afterLarge.rooms?.[0]?.memory).toBe(before.rooms?.[0]?.memory)

    const encoder = new MobileSnapshotJsonEncoder()
    expect(encoder.encodeSnapshotEvent(afterLarge, 7, ['room-create-v1'])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: afterLarge, snapshotRevision: 7, capabilities: ['room-create-v1'] })
    )

    flushRoomPersistence()
    await useRooms.persist.rehydrate()
    expect(useRooms.getState().rooms[0]?.promptBudget).toEqual({ preset: 'large' })

    updateRoomConfig('room_budget', { promptBudget: { preset: 'custom', maxChars: 200_000, memoryMaxChars: 4_000, recentWindow: 10 } })
    expect(useRooms.getState().rooms[0]?.promptBudget).toEqual({
      preset: 'custom',
      maxChars: 64_000,
      memoryMaxChars: 4_000,
      recentWindow: 10
    })

    updateRoomConfig('room_budget', { promptBudget: { preset: 'default' } })
    expect(useRooms.getState().rooms[0]?.promptBudget).toBeUndefined()
  })

  it('syncs idle-room promptBudget add, change, and reset to default over incremental patches', () => {
    const build = createMobileSnapshotBuilder()
    const encoder = new MobileSnapshotJsonEncoder()
    let phone = build(undefined, {})
    expect(phone.rooms?.[0]?.promptBudget).toBeUndefined()

    const applyStep = (revision: number) => {
      const next = build(undefined, {})
      const patch = diffMobileSnapshots(phone, next, 'epoch-249', revision - 1, revision)
      expect(patch?.rooms?.upsert.length).toBe(1)
      phone = applyMobileSnapshotPatch(phone, patch!)
      expect(phone).toEqual(next)
      expect(encoder.encodeSnapshotEvent(phone, revision, ['room-create-v1'])).toBe(
        JSON.stringify({ type: 'snapshot', snapshot: phone, snapshotRevision: revision, capabilities: ['room-create-v1'] })
      )
    }

    // Add on an idle room (no speaker or message changes).
    updateRoomConfig('room_budget', { promptBudget: { preset: 'large' } })
    applyStep(2)
    expect(phone.rooms?.[0]?.promptBudget).toEqual({ preset: 'large' })

    // Speaker-only streaming updates must reuse the mapped promptBudget reference (no patch churn).
    const largeBudgetRef = phone.rooms?.[0]?.promptBudget
    useRooms.setState((s) => ({ speakers: { ...s.speakers, room_budget: 'Muse' } }))
    const streamed = build(undefined, {})
    const streamPatch = diffMobileSnapshots(phone, streamed, 'epoch-249', 2, 3)
    expect(streamPatch?.rooms?.upsert[0]).not.toHaveProperty('promptBudget')
    phone = applyMobileSnapshotPatch(phone, streamPatch!)
    expect(phone.rooms?.[0]?.promptBudget).toBe(largeBudgetRef)
    useRooms.setState((s) => ({ speakers: { ...s.speakers, room_budget: undefined } }))
    phone = applyMobileSnapshotPatch(phone, diffMobileSnapshots(phone, build(undefined, {}), 'epoch-249', 3, 4)!)

    // Change preset on an idle room.
    updateRoomConfig('room_budget', { promptBudget: { preset: 'compact' } })
    applyStep(5)
    expect(phone.rooms?.[0]?.promptBudget).toEqual({ preset: 'compact' })

    // Reset to default removes promptBudget via a full-room upsert so phone state clears too.
    updateRoomConfig('room_budget', { promptBudget: { preset: 'default' } })
    applyStep(6)
    expect(phone.rooms?.[0]?.promptBudget).toBeUndefined()
  })
})

describe('Issue #249: progress-aware round-limit continuation', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    })
    const room = makeRoom([])
    useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
    useBotStore.setState({
      bots: roster.map((m) => ({
        id: m.botId, name: m.name, emoji: '', description: '', platformId: m.platform, groupId: 'g1',
        accountIds: [m.accountId], activeAccountId: m.accountId, memory: [], notes: '', createdAt: 1, unread: 0
      } as Bot)),
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: 'muse', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
      },
      typing: {},
      activity: {}
    })
    vi.stubGlobal('window', {
      electron: {
        muse: { startSession: async () => ({ sessionId: 'muse-sess-1' }) },
        workspace: {
          manage: async () => ({ tools: [{ name: 'read', description: 'Read file', inputSchema: { type: 'object' } }] }),
          run: vi.fn().mockResolvedValue('[Tool] file body')
        }
      }
    })
  })

  afterEach(() => {
    stopRoom('room_budget')
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function mockPingPong(finalAfterTotalTurns: number) {
    const sent: OutgoingMessage[] = []
    let emit!: (msg: IncomingMessage) => void
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        sent.push(msg)
        const n = sent.length
        const next = msg.accountId === 'acc_muse' ? 'Dot' : 'Muse'
        const text = n >= finalAfterTotalTurns
          ? '[FINAL]\nAll steps completed after continuation.'
          : `[DECISION] Step ${n} settled.\n@${next} please continue step ${n + 1}.`
        emit({ id: `reply_${n}`, conversationId: msg.conversationId, accountId: msg.accountId, text, createdAt: n })
        return { messageId: `rcpt_${n}`, acceptedAt: n, sessionId: msg.accountId === 'acc_dot' ? 'dot-sess-1' : msg.sessionId }
      }
    } as unknown as PlatformAdapter)
    return sent
  }

  it('surfaces a round-limit pause and continues preserving brief, cursors, sessions, and memory without duplicate dispatch', async () => {
    const sent = mockPingPong(5)
    await submitBrief('room_budget', '@Muse design the rollout in five steps')

    const pausedRoom = useRooms.getState().rooms[0]!
    expect(sent).toHaveLength(4)
    expect(useRooms.getState().errors['room_budget']).toContain('已达 4 轮上限')
    expect(useRooms.getState().roundLimitPauses['room_budget']?.pending.map((p) => p.botId)).toEqual(['muse'])

    const briefBefore = pausedRoom.brief
    const messageCountBefore = pausedRoom.messages.length
    const museBefore = pausedRoom.members.find((m) => m.botId === 'muse')!
    const dotBefore = pausedRoom.members.find((m) => m.botId === 'dot')!
    expect(museBefore.cursor).toBeGreaterThan(0)
    expect(dotBefore.cursor).toBeGreaterThan(0)

    // Calling continueRoom concurrently must not double-dispatch.
    await Promise.all([continueRoom('room_budget'), continueRoom('room_budget')])

    const finalRoom = useRooms.getState().rooms[0]!
    expect(sent).toHaveLength(5)
    expect(sent[4]!.accountId).toBe('acc_muse')
    expect(sent[4]!.sessionId).toBe('muse-sess-1')
    expect(finalRoom.brief).toBe(briefBefore)
    // Exactly one new bot post (the final reply), no extra synthetic User brief message.
    expect(finalRoom.messages.length).toBe(messageCountBefore + 1)
    expect(finalRoom.messages.filter(isHuman)).toHaveLength(1)
    expect(finalRoom.finalId).toBe(finalRoom.messages.at(-1)?.id)
    expect(finalRoom.memory?.decisions.some((d) => d.text.includes('Step 1 settled.'))).toBe(true)
    expect(useRooms.getState().errors['room_budget']).toBeUndefined()
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeUndefined()

    // Further continueRoom calls after completion are no-ops.
    await continueRoom('room_budget')
    expect(sent).toHaveLength(5)
  })

  it('continues repeatedly across multiple round-limit pauses until completion', async () => {
    const sent = mockPingPong(11)
    await submitBrief('room_budget', '@Muse run an eleven-step review')
    expect(sent).toHaveLength(4)
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeDefined()

    const firstContinue = continueRoom('room_budget')
    await firstContinue
    await roomRunFinished('room_budget')
    expect(sent).toHaveLength(8)
    expect(useRooms.getState().errors['room_budget']).toContain('已达 4 轮上限')
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeDefined()

    await continueRoom('room_budget')
    expect(sent).toHaveLength(11)
    expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeUndefined()
  })

  it('executes a blocked workspace tool when continuing after the round limit', async () => {
    const sent: OutgoingMessage[] = []
    let emit!: (msg: IncomingMessage) => void
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        sent.push(msg)
        const n = sent.length
        const text = n === 4
          ? '[TOOL] {"name":"read","args":{"path":"notes.md"}}'
          : n === 5
            ? '[FINAL]\nRead notes and finished.'
            : `@${msg.accountId === 'acc_muse' ? 'Dot' : 'Muse'} step ${n}`
        emit({ id: `tool_reply_${n}`, conversationId: msg.conversationId, accountId: msg.accountId, text, createdAt: n })
        return { messageId: `rcpt_${n}`, acceptedAt: n, sessionId: 'sess-1' }
      }
    } as unknown as PlatformAdapter)

    await submitBrief('room_budget', '@Muse inspect the workspace notes')
    expect(sent).toHaveLength(4)
    expect(useRooms.getState().errors['room_budget']).toContain('工具 read 尚未执行')
    const pause = useRooms.getState().roundLimitPauses['room_budget']
    expect(pause?.pendingTool).toMatchObject({ botId: 'dot', name: 'read', args: { path: 'notes.md' } })

    const workspaceRun = vi.mocked((window as unknown as { electron: { workspace: { run: unknown } } }).electron.workspace.run)
    expect(workspaceRun).not.toHaveBeenCalled()

    await continueRoom('room_budget')
    expect(workspaceRun).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(5)
    expect(sent[4]!.text).toContain('[Tool] file body')
    expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
  })

  it('does not offer or auto-continue on explicit stopRoom, auth errors, or turn timeouts', async () => {
    let emit!: (msg: IncomingMessage) => void
    let mode: 'auth' | 'timeout' = 'auth'
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        if (mode === 'auth') throw new Error('Admin session expired')
        return new Promise((_resolve, reject) => {
          msg.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
          setTimeout(() => reject(new Error('timed out')), 500)
        })
      }
    } as unknown as PlatformAdapter)

    await submitBrief('room_budget', '@Muse check auth')
    expect(useRooms.getState().errors['room_budget']).toContain('Admin session expired')
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeUndefined()

    mode = 'timeout'
    await submitBrief('room_budget', '@Muse check timeout', { timeouts: { turnMs: 30 } })
    expect(useRooms.getState().errors['room_budget']).toBeTruthy()
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeUndefined()

    // Explicit stop during an active run never leaves a continuable pause behind.
    const sent = mockPingPong(20)
    const active = submitBrief('room_budget', '@Muse start loop')
    stopRoom('room_budget')
    await active.catch(() => {})
    expect(useRooms.getState().roundLimitPauses['room_budget']).toBeUndefined()
    await continueRoom('room_budget')
    expect(sent.length).toBeLessThanOrEqual(1)
  })
})

function isHuman(m: RoomMessage): boolean {
  return !m.authorBotId && m.author === 'User'
}
