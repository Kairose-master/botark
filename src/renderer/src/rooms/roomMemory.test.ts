import { describe, expect, it } from 'vitest'
import { turnPrompt, type CollabRoom, type RoomMember, type RoomMessage } from './model'
import {
  DEFAULT_MEMORY_MAX_CHARS,
  DEFAULT_PROMPT_MAX_CHARS,
  advanceRoomMemory,
  compactRoomMemory,
  createEmptyRoomMemory,
  normalizeRoomMemory,
  rebuildRoomMemory,
  roomMemoryBlock,
  setRoomMemoryNotes,
  truncateRoomMessage
} from './roomMemory'

const roster: RoomMember[] = [
  { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 },
  { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 },
  { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', cursor: 0 }
]

function makeRoom(messages: RoomMessage[], overrides: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'room_mem',
    title: 'Release Room',
    members: roster,
    messages,
    mode: 'auto',
    limit: 24,
    brief: 'Ship the room memory release',
    ...overrides
  }
}

describe('per-room local memory extraction & compaction', () => {
  it('extracts structured decisions, constraints, and artifact references deterministically', () => {
    const room = makeRoom([
      {
        id: 'm0',
        author: 'User',
        text: 'Must keep all 6 locales localized.\nDo not break mobile snapshot sync.',
        references: [{ label: 'docs/spec/release.md', text: 'Long specification body...' }]
      },
      {
        id: 'm1',
        author: 'Muse',
        authorBotId: 'bot_muse',
        text: [
          '[DECISION] Use sharded persistence for collaboration rooms.',
          '[CONSTRAINT] Keep prompt payload under 12k chars.',
          'Implemented in `src/renderer/src/rooms/roomMemory.ts` with design notes at https://example.com/design.',
          '```ts',
          'const fakePath = "not-a-real-decision.ts"',
          '```'
        ].join('\n'),
        media: [{ kind: 'file', path: 'grokatt://files/report-42.pdf', name: 'report-42.pdf' }]
      },
      { id: 'm2', author: 'BotArk', notice: true, text: 'Muse 本轮未送达。' },
      { id: 'm3', author: 'Dot', authorBotId: 'bot_dot', text: '[TOOL] {"name":"read","args":{"path":"secret.txt"}}' },
      { id: 'm4', author: 'Dot', authorBotId: 'bot_dot', text: '[HANDOFF] ["bot_muse"]\n@Muse verified the schema in src/shared/mobileSync.ts:120.' }
    ])

    const next = advanceRoomMemory(room, { now: 1000 })
    const memory = next.memory!
    expect(memory).toBeDefined()
    expect(memory.coveredCount).toBe(5)
    expect(memory.decisions.map((d) => d.text)).toEqual([
      'Must keep all 6 locales localized.',
      'Do not break mobile snapshot sync.',
      'Use sharded persistence for collaboration rooms.',
      'Keep prompt payload under 12k chars.'
    ])
    const refs = memory.artifacts.map((a) => a.ref)
    expect(refs).toContain('docs/spec/release.md')
    expect(refs).toContain('src/renderer/src/rooms/roomMemory.ts')
    expect(refs).toContain('https://example.com/design')
    expect(refs).toContain('grokatt://files/report-42.pdf')
    expect(refs).toContain('src/shared/mobileSync.ts:120')
    expect(refs).not.toContain('secret.txt')
    expect(memory.digest.some((d) => d.messageId === 'm2')).toBe(false)
    expect(memory.digest.some((d) => d.messageId === 'm3')).toBe(false)

    // Idempotent when no new messages arrived: preserves object identity for Zustand & React #185 safety.
    expect(advanceRoomMemory(next)).toBe(next)

    // Rebuilding from the same transcript produces identical extraction.
    const rebuilt = rebuildRoomMemory(next, { now: 1000 })
    expect(rebuilt.memory).toEqual(memory)
  })

  it('caps memory size deterministically while preserving newest decisions, artifacts, and pinned notes', () => {
    const messages: RoomMessage[] = Array.from({ length: 120 }, (_, i) => ({
      id: `m_${i}`,
      author: i % 2 === 0 ? 'Muse' : 'Dot',
      authorBotId: i % 2 === 0 ? 'bot_muse' : 'bot_dot',
      text: `[DECISION] Decision number ${i} with detailed rationale ${'x'.repeat(120)}\n\nSee \`src/modules/file-${i}.ts\` for details.\n\n${'long report body '.repeat(40)}`
    }))
    let room = makeRoom([])
    for (const message of messages) {
      room = advanceRoomMemory({ ...room, messages: [...room.messages, message] }, { maxChars: 1500, now: 500 })
    }
    const memory = room.memory!
    const rendered = roomMemoryBlock(memory, { maxChars: 1500 })
    expect(rendered.length).toBeLessThanOrEqual(1500)
    expect(memory.decisions.some((d) => d.text.includes('Decision number 119'))).toBe(true)
    expect(memory.artifacts.some((a) => a.ref === 'src/modules/file-119.ts')).toBe(true)

    const withNotes = setRoomMemoryNotes(memory, 'Always run npm run test:e2e before merging.', { maxChars: 1500, now: 600 })
    expect(withNotes?.notes).toBe('Always run npm run test:e2e before merging.')
    expect(roomMemoryBlock(withNotes, { maxChars: 1500 })).toContain('Always run npm run test:e2e before merging.')
    expect(roomMemoryBlock(withNotes, { maxChars: 1500 }).length).toBeLessThanOrEqual(1500)
    expect(compactRoomMemory(withNotes!, 1500)).toEqual(withNotes)
  })

  it('keeps captured decisions when shard quota compaction trims older transcript messages', () => {
    let room = makeRoom([
      { id: 'early', author: 'Muse', authorBotId: 'bot_muse', text: '[DECISION] Freeze wire protocol v1.\nArtifact: `docs/protocol-v1.md`' },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `p_${i}`, author: 'Dot', authorBotId: 'bot_dot', text: `Progress ${i}` }))
    ])
    room = advanceRoomMemory(room, { now: 10 })
    const trimmed: CollabRoom = { ...room, messages: room.messages.slice(-5) }
    const next = advanceRoomMemory({
      ...trimmed,
      messages: [...trimmed.messages, { id: 'late', author: 'Muse', authorBotId: 'bot_muse', text: '[DECISION] Ship on Friday.' }]
    }, { now: 20 })
    expect(next.memory?.decisions.map((d) => d.text)).toContain('Freeze wire protocol v1.')
    expect(next.memory?.decisions.map((d) => d.text)).toContain('Ship on Friday.')
    expect(next.memory?.artifacts.map((a) => a.ref)).toContain('docs/protocol-v1.md')
  })

  it('normalizes untrusted persisted memory safely within the hard cap', () => {
    const dirty = {
      version: 99,
      coveredCount: -4,
      digest: [{ index: 1, messageId: 'a', author: 'Muse', text: 'ok' }, null, { bad: true }],
      decisions: [{ messageId: 'a', author: 'Muse', kind: 'decision', text: 'D'.repeat(1000) }],
      artifacts: [{ ref: 'src/a.ts', kind: 'file', author: 'Muse', messageId: 'a' }],
      notes: 'N'.repeat(5000),
      updatedAt: 42
    }
    const normalized = normalizeRoomMemory(dirty)!
    expect(normalized.version).toBe(1)
    expect(normalized.coveredCount).toBe(0)
    expect(normalized.digest).toHaveLength(1)
    expect(normalized.decisions[0]!.text.length).toBeLessThanOrEqual(240)
    expect(normalized.notes!.length).toBeLessThanOrEqual(800)
    expect(roomMemoryBlock(normalized, { maxChars: DEFAULT_MEMORY_MAX_CHARS }).length).toBeLessThanOrEqual(DEFAULT_MEMORY_MAX_CHARS)
    expect(normalizeRoomMemory(null)).toBeUndefined()
    expect(normalizeRoomMemory('bad')).toBeUndefined()
    expect(createEmptyRoomMemory(1).coveredCount).toBe(0)
  })
})

describe('bounded turnPrompt sliding window & routing preservation', () => {
  it('retains early decisions, constraints, and artifact paths beyond the 20-message cliff', () => {
    const messages: RoomMessage[] = [
      { id: 'm0', author: 'User', text: 'Review the architecture and keep mobile sync intact.' },
      {
        id: 'm1',
        author: 'Muse',
        authorBotId: 'bot_muse',
        text: '[DECISION] Use deterministic local extraction with zero extra LLM calls.\n[CONSTRAINT] Keep sharded persistence compatible.\nWrote `src/renderer/src/rooms/roomMemory.ts`.'
      },
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `later_${i}`,
        author: i % 2 === 0 ? 'Dot' : 'Muse',
        authorBotId: i % 2 === 0 ? 'bot_dot' : 'bot_muse',
        text: `Turn ${i + 2} update\n\n${'```ts\nconst value = 42;\n```\n'.repeat(65)}`
      }))
    ]
    const maintained = advanceRoomMemory(makeRoom(messages), { now: 123 })
    for (const candidate of [makeRoom(messages), maintained]) {
      const prompt = turnPrompt(candidate, { ...roster[1]!, cursor: 0 }, messages.at(-1))
      expect(prompt.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)
      expect(prompt).toContain('Use deterministic local extraction with zero extra LLM calls.')
      expect(prompt).toContain('Keep sharded persistence compatible.')
      expect(prompt).toContain('src/renderer/src/rooms/roomMemory.ts')
      expect(prompt).toContain('[truncated')
    }
  })

  it('enforces configurable total char budget and per-message truncation', () => {
    const messages: RoomMessage[] = Array.from({ length: 25 }, (_, i) => ({
      id: `m_${i}`,
      author: i % 2 === 0 ? 'Muse' : 'Dot',
      authorBotId: i % 2 === 0 ? 'bot_muse' : 'bot_dot',
      text: `Report ${i}\n\n${'A'.repeat(6_000)}`
    }))
    const room = advanceRoomMemory(makeRoom(messages))
    const prompt = turnPrompt(room, roster[1]!, messages.at(-1), { maxChars: 3_000, maxMessageChars: 400, recentWindow: 6 })
    expect(prompt.length).toBeLessThanOrEqual(3_000)
    expect(prompt).not.toContain('A'.repeat(500))
    expect(prompt).toContain('[truncated')
  })

  it('preserves [HANDOFF], [FINAL], and @mention routing lines when truncating oversized messages', () => {
    const handoffHeader = `[HANDOFF] ["bot_dot"]\nPlease review this huge patch.\n\n${'code line\n'.repeat(800)}`
    const truncatedHandoff = truncateRoomMessage(handoffHeader, 300, roster)
    expect(truncatedHandoff.length).toBeLessThanOrEqual(300)
    expect(truncatedHandoff.startsWith('[HANDOFF] ["bot_dot"]\n')).toBe(true)
    expect(truncatedHandoff).toContain('Please review this huge patch.')

    const trailingHandoff = `${'body '.repeat(300)}\n[HANDOFF] ["bot_muse"]`
    const truncatedTrailing = truncateRoomMessage(trailingHandoff, 250, roster)
    expect(truncatedTrailing.length).toBeLessThanOrEqual(250)
    expect(truncatedTrailing.trimEnd().endsWith('[HANDOFF] ["bot_muse"]')).toBe(true)

    const finalWithMention = `[FINAL]\n@Dot final report is ready.\n\n${'table row\n'.repeat(400)}`
    const truncatedFinal = truncateRoomMessage(finalWithMention, 280, roster)
    expect(truncatedFinal.length).toBeLessThanOrEqual(280)
    expect(truncatedFinal.startsWith('[FINAL]\n@Dot final report is ready.')).toBe(true)

    const mentionFirst = `@Dot please check the following:\n\n${'x'.repeat(2_000)}`
    const truncatedMention = truncateRoomMessage(mentionFirst, 220, roster)
    expect(truncatedMention.startsWith('@Dot please check the following:')).toBe(true)
  })

  it('gives Hark a plain frame with earlier decisions and artifacts but no room protocol markers', () => {
    const messages: RoomMessage[] = [
      { id: 'm0', author: 'User', text: 'Check the release plan.' },
      { id: 'm1', author: 'Muse', authorBotId: 'bot_muse', text: '[FINAL]\n[DECISION] Ship build 42.\nSee `docs/build-42.md`.' },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `p_${i}`, author: 'Dot', authorBotId: 'bot_dot', text: `Checked item ${i}` }))
    ]
    const room = advanceRoomMemory(makeRoom(messages))
    const prompt = turnPrompt(room, roster[2]!, messages.at(-1))
    expect(prompt).toContain('Please help with the user’s request')
    expect(prompt).toContain('Ship build 42.')
    expect(prompt).toContain('docs/build-42.md')
    expect(prompt).not.toMatch(/Collaboration room:|Members:|\[FINAL\]|\[HANDOFF\]|Bot IDs:/)
  })

  it('emits a compact delta frame for continuing upstream sessions without losing Bot IDs or role', () => {
    const sessionMember: RoomMember = { ...roster[0]!, sessionId: 'sess_muse', cursor: 2 }
    const room = makeRoom([
      { id: 'm0', author: 'User', text: 'Long brief\n\n'.concat('detail '.repeat(300)) },
      { id: 'm1', author: 'Dot', authorBotId: 'bot_dot', text: 'Initial findings' },
      { id: 'm2', author: 'Dot', authorBotId: 'bot_dot', text: '@Muse please finalize the plan.' }
    ], { brief: 'Long brief\n\n'.concat('detail '.repeat(300)) })

    const prompt = turnPrompt(room, sessionMember, room.messages[2])
    expect(prompt).toContain('Collaboration room: Release Room. You are @Muse.')
    expect(prompt).toContain('@Muse = "bot_muse"')
    expect(prompt).toContain('[HANDOFF]')
    expect(prompt).toContain('[FINAL]')
    expect(prompt).toContain('[Dot] @Muse please finalize the plan.')
    expect(prompt).not.toContain('detail '.repeat(100))
    expect(prompt.length).toBeLessThan(1_500)
  })
})
