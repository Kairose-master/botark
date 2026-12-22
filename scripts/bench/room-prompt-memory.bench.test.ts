import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'
import * as roomModel from '@/rooms/model'
import type { CollabRoom, RoomMember, RoomMessage } from '@/rooms/model'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

/** Deterministic token estimate (~4 chars/token for mixed English prose, code, and markdown). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

function codeBlock(turn: number): string {
  const lines = [
    '```ts',
    `export function reconcileTurn${turn}(room: CollabRoom, member: RoomMember): ReconcileResult {`,
    '  const pending = room.messages.slice(member.cursor)',
    '  const seen = new Set<string>()',
    '  for (const entry of pending) {',
    '    if (seen.has(entry.id)) continue',
    '    seen.add(entry.id)',
    `    auditLog.push({ turn: ${turn}, author: entry.author, bytes: entry.text.length })`,
    '  }',
    '  return { applied: seen.size, cursor: room.messages.length }',
    '}',
    '```'
  ]
  return lines.join('\n')
}

function reportTable(turn: number): string {
  const rows = ['| Metric | Before | After | Delta |', '| :--- | ---: | ---: | ---: |']
  for (let i = 0; i < 10; i++) {
    rows.push(`| shard_flush_${turn}_${i} p95 latency (ms) | ${(142.5 + i * 3.1).toFixed(1)} | ${(38.2 + i * 1.4).toFixed(1)} | -${(62 + i).toFixed(1)}% |`)
  }
  return rows.join('\n')
}

function fullModuleListing(turn: number): string {
  const lines = [`\`\`\`ts`, `// Full proposed module: src/renderer/src/rooms/turn${turn}Pipeline.ts`]
  for (let i = 0; i < 55; i++) {
    lines.push(`export const step_${turn}_${i} = async (ctx: TurnContext): Promise<StepResult> => {`)
    lines.push(`  const snapshot = await ctx.store.load({ roomId: ctx.roomId, attempt: ${i}, signal: ctx.signal })`)
    lines.push(`  return { ok: snapshot.valid, bytes: snapshot.payload.length, checksum: "${(turn * 1000 + i).toString(16)}" }`)
    lines.push(`}`)
  }
  lines.push('```')
  return lines.join('\n')
}

function botReply(turn: number, author: RoomMember, next: RoomMember, heavy: boolean): string {
  const variant = turn % 4
  const header = turn % 12 === 3
    ? `[DECISION] Keep room shard writes debounced at 350ms and preserve schema v${(turn % 3) + 1} compatibility.`
    : turn % 12 === 7
      ? `[CONSTRAINT] Never emit raw data: URIs into mobile room snapshots (limit 6 MiB).`
      : `### Turn ${turn} analysis by ${author.name}`
  const body = variant === 0
    ? `${header}\n\nUpdated \`src/renderer/src/rooms/model.ts\` and \`src/renderer/src/rooms/roomStore.ts\` to settle turn ${turn}.\n\n${codeBlock(turn)}\n\nEdge cases checked: abort races, cursor monotonicity, duplicate delivery. See https://example.com/rfcs/room-${turn} for sequence diagrams.\n\n@${next.name} please review the patch above.`
    : variant === 1
      ? `${header}\n\nBenchmarked the round-${turn} pipeline across 10 rooms. Full report below:\n\n${reportTable(turn)}\n\nArtifacts: \`docs/perf/round-${turn}.md\`, \`scripts/bench/rooms-persistence.bench.test.tsx\`.\n\n@${next.name} can you verify the regression window?`
      : variant === 2
        ? `${header}\n\nReviewed \`src/main/mobileSync/mobileSyncServer.ts\` (lines 890-1045) and \`src/shared/mobileSync.ts\`.\n\n${codeBlock(turn)}\n\nFindings: incremental patches must preserve epoch/revision ordering; legacy clients receive full snapshots.\n\n@${next.name} please check iOS Codable compatibility.`
        : `${header}\n\n${reportTable(turn)}\n\nThe latency improvement holds under quota pressure. Relevant module: \`src/renderer/src/rooms/roomStorage.ts\`.\n\n${codeBlock(turn)}\n\n@${next.name} please confirm before we finalize.`
  if (!heavy) return body
  return `${body}\n\nProposed implementation for \`src/renderer/src/rooms/turn${turn}Pipeline.ts\`:\n\n${fullModuleListing(turn)}\n\nDetailed migration checklist:\n- Validate persisted envelope schema before applying shard writes\n- Rebind restored shard WeakMap entries after Zustand merge\n- Preserve \`hermesSessionKey\` across reconnect backoff\n- Keep legacy single-key snapshots readable without data loss\n- Verify iOS Swift Codable and Android Kotlin ignoreUnknownKeys behavior`
}

function buildLongRoom(turns: number, heavy = false): CollabRoom {
  const members: RoomMember[] = [
    { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', sessionId: 'sess_muse', cursor: 0 },
    { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', cursor: 0 },
    { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', sessionId: 'sess_dot', cursor: 0 },
    { botId: 'bot_hermes', accountId: 'acc_hermes', platform: 'hermes', name: 'Hermes', hermesSessionKey: 'hk_hermes', cursor: 0 }
  ]
  const messages: RoomMessage[] = [{
    id: 'm_0',
    author: 'User',
    text: '[CONSTRAINT] Keep all 6 locales translated and preserve sharded room storage.\n\n@Muse coordinate the room persistence & prompt optimization workstream.',
    references: [{ label: 'docs/spec/rooms.md', text: 'Rooms must survive 200+ turns without dropping agreed constraints or artifact paths.' }],
    createdAt: 1_760_000_000_000
  }]
  for (let i = 1; i < turns; i++) {
    const author = members[i % members.length]!
    const next = members[(i + 1) % members.length]!
    messages.push({
      id: `m_${i}`,
      author: author.name,
      authorBotId: author.botId,
      text: botReply(i, author, next, heavy),
      ...(i % 5 === 0 ? { references: [{ label: `src/rooms/turn-${i}.ts:1-20`, text: codeBlock(i) }] } : {}),
      createdAt: 1_760_000_000_000 + i * 60_000
    })
  }
  return {
    id: 'room_bench',
    title: 'Room Context & Persistence Optimization',
    members,
    messages,
    mode: 'auto',
    limit: 24,
    brief: messages[0]!.text,
    createdAt: 1_760_000_000_000
  }
}

const advanceMemory = (roomModel as unknown as Record<string, unknown>).advanceRoomMemory as
  | ((room: CollabRoom) => CollabRoom)
  | undefined

function maintainMemory(room: CollabRoom): { room: CollabRoom; elapsedMs: number } {
  if (!advanceMemory) return { room, elapsedMs: 0 }
  let current: CollabRoom = { ...room, messages: [] }
  const start = performance.now()
  for (let i = 0; i < room.messages.length; i++) {
    current = { ...current, messages: room.messages.slice(0, i + 1) }
    current = advanceMemory(current)
  }
  return { room: current, elapsedMs: performance.now() - start }
}

it('bench: measures turnPrompt size, token estimate, and build latency across 20/50/100/200/1000-turn rooms', () => {
  const sizes = [20, 50, 100, 200, 1_000]
  const workloads = [
    { name: 'standard', heavy: false },
    { name: 'heavy', heavy: true }
  ]
  const summary: Array<Record<string, unknown>> = []
  let errors = 0

  for (const { name: workload, heavy } of workloads) {
  for (const turns of sizes) {
    const rawRoom = buildLongRoom(turns, heavy)
    const { room, elapsedMs: memoryBuildMs } = maintainMemory(rawRoom)
    const trigger = room.messages.at(-1)!
    const freshMember: RoomMember = {
      ...room.members[1]!,
      sessionId: undefined,
      hermesSessionKey: undefined,
      cursor: 0
    }
    const deltaStart = Math.max(0, turns - 8)
    const sessionMember: RoomMember = {
      ...room.members[0]!,
      sessionId: 'sess_muse',
      cursor: deltaStart
    }

    const iterations = 200
    const freshStart = performance.now()
    let freshPrompt = ''
    for (let i = 0; i < iterations; i++) freshPrompt = roomModel.turnPrompt(room, freshMember, trigger)
    const freshMs = (performance.now() - freshStart) / iterations

    const deltaPromptStart = performance.now()
    let deltaPrompt = ''
    for (let i = 0; i < iterations; i++) deltaPrompt = roomModel.turnPrompt(room, sessionMember, trigger)
    const deltaMs = (performance.now() - deltaPromptStart) / iterations

    const compactRoom: CollabRoom = { ...room, promptBudget: { preset: 'compact' } }
    const largeRoom: CollabRoom = { ...room, promptBudget: { preset: 'large' } }
    const compactStart = performance.now()
    let compactPrompt = ''
    for (let i = 0; i < iterations; i++) compactPrompt = roomModel.turnPrompt(compactRoom, freshMember, trigger)
    const compactMs = (performance.now() - compactStart) / iterations

    const largeStart = performance.now()
    let largePrompt = ''
    for (let i = 0; i < iterations; i++) largePrompt = roomModel.turnPrompt(largeRoom, freshMember, trigger)
    const largeMs = (performance.now() - largeStart) / iterations

    // Steady-state single-turn incremental memory maintenance on a full-length room.
    let steadyRoom: CollabRoom = room
    const extraTurn: RoomMessage = {
      id: `m_${turns}_steady`,
      author: 'Muse',
      authorBotId: 'bot_muse',
      text: `[DECISION] Steady-state turn ${turns} keeps memory incremental.\nSee \`src/rooms/steady-${turns}.ts\`.`
    }
    const steadyStart = performance.now()
    for (let i = 0; i < 50; i++) {
      const withNew: CollabRoom = {
        ...room,
        messages: [...room.messages, { ...extraTurn, id: `m_${turns}_steady_${i}`, text: `${extraTurn.text} #${i}` }]
      }
      steadyRoom = advanceMemory ? advanceMemory(withNew) : withNew
    }
    const steadyTurnMs = (performance.now() - steadyStart) / 50

    // Cumulative prompt bytes pushed into one upstream bot session across `turns` messages
    // when that bot speaks every 4th message (provider-side history grows with each push).
    let cumulativeSessionPromptChars = 0
    const speaker = { ...room.members[0]!, cursor: 0, sessionId: 'sess_muse' }
    let rolling: CollabRoom = { ...room, messages: [] }
    for (let i = 0; i < room.messages.length; i++) {
      rolling = { ...rolling, messages: room.messages.slice(0, i + 1) }
      if (advanceMemory) rolling = advanceMemory(rolling)
      if (i % 4 === 0 || i === room.messages.length - 1) {
        const prompt = roomModel.turnPrompt(rolling, speaker, room.messages[i]!)
        cumulativeSessionPromptChars += prompt.length
        speaker.cursor = i + 1
      }
    }

    if (!freshPrompt || !deltaPrompt) errors++
    if (compactPrompt.length > 6_000) errors++
    if (largePrompt.length > 48_000) errors++
    const defaultMemoryChars = freshPrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0]?.length ?? 0
    const largeMemoryChars = largePrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0]?.length ?? 0
    if (defaultMemoryChars > 2_200) errors++
    if (largeMemoryChars > 8_000) errors++
    if (largePrompt.length <= freshPrompt.length) errors++
    // Beyond one Large recent window (16 msgs), Large injects substantially more folded memory.
    if (turns >= 50 && largeMemoryChars <= defaultMemoryChars) errors++
    if (advanceMemory) {
      // Verify early constraints, decisions, and artifact paths survive beyond the raw window.
      if (!freshPrompt.includes('Keep all 6 locales translated')) errors++
      if (!freshPrompt.includes('Never emit raw data: URIs into mobile room snapshots')) errors++
      if (!freshPrompt.includes('src/renderer/src/rooms/model.ts')) errors++
      if (freshPrompt.length > 12_000) errors++
      if (!steadyRoom.memory?.decisions.some((d) => d.text.includes('Steady-state'))) errors++
    }
    const memoryJsonChars = room.memory ? JSON.stringify(room.memory).length : 0
    const tag = `${workload}_${turns}t`
    record(`room_turnPrompt_${tag}_fresh_chars`, freshPrompt.length, turns, errors, {
      workload,
      turns,
      tokensEst: estimateTokens(freshPrompt.length),
      utf8Bytes: Buffer.byteLength(freshPrompt, 'utf8')
    })
    record(`room_turnPrompt_${tag}_fresh_tokens_est`, estimateTokens(freshPrompt.length), turns, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_fresh_build_ms`, freshMs, iterations, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_delta_chars`, deltaPrompt.length, turns, errors, {
      workload,
      turns,
      tokensEst: estimateTokens(deltaPrompt.length),
      utf8Bytes: Buffer.byteLength(deltaPrompt, 'utf8')
    })
    record(`room_turnPrompt_${tag}_delta_tokens_est`, estimateTokens(deltaPrompt.length), turns, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_delta_build_ms`, deltaMs, iterations, errors, { workload, turns })
    record(`room_session_${tag}_cumulative_prompt_chars`, cumulativeSessionPromptChars, turns, errors, {
      workload,
      turns,
      tokensEst: estimateTokens(cumulativeSessionPromptChars)
    })
    record(`room_memory_${tag}_maintain_ms`, memoryBuildMs, turns, errors, { workload, turns, memoryJsonChars })
    record(`room_memory_${tag}_json_chars`, memoryJsonChars, turns, errors, { workload, turns })
    record(`room_memory_${tag}_steady_turn_ms`, steadyTurnMs, 50, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_compact_chars`, compactPrompt.length, turns, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_compact_build_ms`, compactMs, iterations, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_large_chars`, largePrompt.length, turns, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_large_build_ms`, largeMs, iterations, errors, { workload, turns })
    record(`room_turnPrompt_${tag}_large_memory_chars`, largeMemoryChars, turns, errors, { workload, turns, defaultMemoryChars })

    summary.push({
      workload,
      turns,
      freshChars: freshPrompt.length,
      freshTokens: estimateTokens(freshPrompt.length),
      freshBuildMs: Number(freshMs.toFixed(4)),
      freshMemoryChars: defaultMemoryChars,
      deltaChars: deltaPrompt.length,
      deltaTokens: estimateTokens(deltaPrompt.length),
      deltaBuildMs: Number(deltaMs.toFixed(4)),
      compactChars: compactPrompt.length,
      compactBuildMs: Number(compactMs.toFixed(4)),
      largeChars: largePrompt.length,
      largeMemoryChars,
      largeBuildMs: Number(largeMs.toFixed(4)),
      cumulativeSessionChars: cumulativeSessionPromptChars,
      cumulativeSessionTokens: estimateTokens(cumulativeSessionPromptChars),
      memoryMaintainMs: Number(memoryBuildMs.toFixed(3)),
      memoryMaintainPerTurnMs: Number((memoryBuildMs / turns).toFixed(4)),
      steadyTurnMs: Number(steadyTurnMs.toFixed(4)),
      memoryJsonChars
    })
  }
  }

  expect(errors).toBe(0)
  console.log('ROOM_PROMPT_BENCH_JSON:' + JSON.stringify(summary))
})
