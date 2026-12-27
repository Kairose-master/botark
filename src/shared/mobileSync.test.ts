import { describe, expect, it } from 'vitest'
import {
  applyMobileSnapshotPatch,
  didBindModeDropConnectedDevice,
  diffMobileSnapshots,
  MOBILE_ROOM_GOAL_MAX_CHARS,
  MOBILE_ROOM_TITLE_MAX_CHARS,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  mobilePlatformsForCapabilities,
  stripDecisionsFromMobileSnapshot,
  stripDecisionsFromMobileSnapshotPatch,
  stripLiveRunsFromMobileSnapshot,
  stripLiveRunsFromMobileSnapshotPatch,
  stripOrcaFromMobileSnapshot,
  stripRoomMemoryFromMobileSnapshot,
  stripRoomMemoryFromMobileSnapshotPatch,
  stripUnsupportedPlatformsFromMobileSnapshot,
  validateMobileRoomCreateInput,
  type MobileSyncedLiveRun,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch
} from './mobileSync'

function baseSnapshot(): MobileWorkspaceSnapshot {
  return {
    version: 1,
    updatedAtMs: 100,
    hostName: 'BotArk Desktop',
    selectedBotId: 'bot_1',
    groups: [{ id: 'g1', name: 'Work', collapsed: false }],
    bots: [
      { id: 'bot_1', platformId: 'hermes', name: 'Hermes', groupId: 'g1', activeAccountId: 'acc_1', lastActivityAt: 10 },
      { id: 'bot_2', platformId: 'grok', name: 'Grok', groupId: 'g1', activeAccountId: 'acc_2', lastActivityAt: 20 }
    ],
    accounts: {
      acc_1: { id: 'acc_1', platformId: 'hermes', displayName: 'Hermes', handle: 'h1', status: 'online' },
      acc_2: { id: 'acc_2', platformId: 'grok', displayName: 'Grok', handle: '@grok', status: 'busy' }
    },
    messages: {
      bot_1: [
        { id: 'm1', botId: 'bot_1', accountId: 'acc_1', role: 'user', text: 'Hello', createdAt: 1, delivery: 'sent' },
        { id: 'm2', botId: 'bot_1', accountId: 'acc_1', role: 'bot', text: 'Hi!', createdAt: 2 }
      ],
      bot_2: [
        { id: 'g1', botId: 'bot_2', accountId: 'acc_2', role: 'bot', text: 'Ready', createdAt: 3 }
      ]
    },
    approvals: {},
    rooms: [
      {
        id: 'room_1',
        title: 'Launch',
        mode: 'auto',
        coordinatorId: 'bot_1',
        goal: 'Ship v1',
        isFinal: false,
        running: false,
        turnLimit: 8,
        taskCounts: { open: 0, working: 0, done: 1, failed: 0, total: 1 },
        members: [{ botId: 'bot_1', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'done' }],
        tasks: [{ id: 't1', assigneeBotId: 'bot_1', assigneeName: 'Hermes', prompt: 'Ship v1', assignedBy: 'User', state: 'done' }],
        messages: [{ id: 'rm1', author: 'User', text: 'Ship v1', createdAt: 1 }],
        updatedAtMs: 1
      },
      {
        id: 'room_2',
        title: 'Research',
        pinned: true,
        mode: 'manual',
        goal: 'Compare protocols',
        isFinal: true,
        running: false,
        speaker: 'Grok',
        turn: 2,
        turnLimit: 6,
        error: 'transient',
        taskCounts: { open: 0, working: 0, done: 1, failed: 0, total: 1 },
        members: [{ botId: 'bot_2', name: 'Grok', platformId: 'grok', role: 'member', state: 'done' }],
        tasks: [],
        messages: [{ id: 'rm2', author: 'Grok', authorBotId: 'bot_2', text: '[FINAL]\nDone', final: true, createdAt: 5 }],
        liveReply: { id: 'draft', author: 'Grok', authorBotId: 'bot_2', text: 'partial' },
        updatedAtMs: 5
      }
    ]
  }
}

function roundTripPatch(
  prev: MobileWorkspaceSnapshot,
  next: MobileWorkspaceSnapshot,
  baseRevision = 1,
  revision = 2
): { patch: MobileWorkspaceSnapshotPatch | null; applied: MobileWorkspaceSnapshot } {
  const raw = diffMobileSnapshots(prev, next, 'epoch-test', baseRevision, revision)
  const patch = raw ? (JSON.parse(JSON.stringify(raw)) as MobileWorkspaceSnapshotPatch) : null
  const applied = patch ? applyMobileSnapshotPatch(prev, patch) : prev
  return { patch, applied }
}

describe('mobile snapshot dirty-section patches', () => {
  it('returns null when all sections are structurally shared', () => {
    const prev = baseSnapshot()
    const next: MobileWorkspaceSnapshot = { ...prev, updatedAtMs: 200 }
    const { patch, applied } = roundTripPatch(prev, next)
    expect(patch).toBeNull()
    expect(applied).toBe(prev)
  })

  it('patches only the streaming bot messages while sharing sibling bots and rooms', () => {
    const prev = baseSnapshot()
    const next: MobileWorkspaceSnapshot = {
      ...prev,
      updatedAtMs: 200,
      messages: {
        ...prev.messages,
        bot_1: [
          prev.messages.bot_1![0]!,
          { ...prev.messages.bot_1![1]!, text: 'Hi! Streaming a longer answer…' }
        ]
      }
    }
    const { patch, applied } = roundTripPatch(prev, next)
    expect(patch?.messages?.upsert).toEqual({ bot_1: next.messages.bot_1 })
    expect(patch?.messages?.remove).toEqual([])
    expect(patch?.rooms).toBeUndefined()
    expect(patch?.bots).toBeUndefined()
    expect(applied).toEqual(next)
    expect(applied.messages.bot_2).toBe(prev.messages.bot_2)
    expect(applied.rooms).toBe(prev.rooms)
  })

  it('sends only changed room fields during liveReply streaming and full room when optional fields clear', () => {
    const prev = baseSnapshot()
    const room1 = prev.rooms![0]!
    const streaming: MobileWorkspaceSnapshot = {
      ...prev,
      updatedAtMs: 200,
      rooms: [
        {
          ...room1,
          running: true,
          speaker: 'Hermes',
          turn: 1,
          liveReply: { id: 'live_1', author: 'Hermes', authorBotId: 'bot_1', text: 'Drafting…' }
        },
        prev.rooms![1]!
      ]
    }
    const first = roundTripPatch(prev, streaming)
    expect(first.patch?.rooms?.upsert).toEqual([
      {
        id: 'room_1',
        running: true,
        speaker: 'Hermes',
        turn: 1,
        liveReply: { id: 'live_1', author: 'Hermes', authorBotId: 'bot_1', text: 'Drafting…' }
      }
    ])
    expect(first.applied).toEqual(streaming)
    expect(first.applied.rooms?.[0]?.messages).toBe(room1.messages)
    expect(first.applied.rooms?.[0]?.tasks).toBe(room1.tasks)
    expect(first.applied.rooms?.[1]).toBe(prev.rooms![1])

    const cleared: MobileWorkspaceSnapshot = {
      ...streaming,
      updatedAtMs: 300,
      rooms: [
        { ...room1, isFinal: true },
        {
          ...prev.rooms![1]!,
          pinned: undefined,
          speaker: undefined,
          turn: undefined,
          error: undefined,
          liveReply: undefined
        }
      ]
    }
    const second = roundTripPatch(streaming, cleared, 2, 3)
    expect(second.applied).toEqual(cleared)
    expect(second.applied.rooms?.[0]?.speaker).toBeUndefined()
    expect(second.applied.rooms?.[0]?.liveReply).toBeUndefined()
    expect(second.applied.rooms?.[1]?.pinned).toBeUndefined()
    expect(second.applied.rooms?.[1]?.error).toBeUndefined()
  })

  it('merges partial patches that update both taskCounts and messages without dropping room metadata', () => {
    const prev = baseSnapshot()
    const room1 = prev.rooms![0]!
    const next: MobileWorkspaceSnapshot = {
      ...prev,
      updatedAtMs: 200,
      rooms: [
        {
          ...room1,
          taskCounts: { open: 1, working: 1, done: 1, failed: 0, total: 2 },
          messages: [...room1.messages, { id: 'rm_new', author: 'Hermes', authorBotId: 'bot_1', text: 'On it', createdAt: 9 }],
          updatedAtMs: 9
        },
        prev.rooms![1]!
      ]
    }
    const { patch, applied } = roundTripPatch(prev, next)
    expect(patch?.rooms?.upsert[0]).toEqual({
      id: 'room_1',
      taskCounts: next.rooms![0]!.taskCounts,
      messages: next.rooms![0]!.messages,
      updatedAtMs: 9
    })
    expect(applied).toEqual(next)
    expect(applied.rooms?.[0]?.title).toBe('Launch')
    expect(applied.rooms?.[0]?.members).toBe(room1.members)
    expect(applied.rooms?.[0]?.tasks).toBe(room1.tasks)
  })

  it('handles removed bots, removed rooms, selectedBotId null, and cleared approvals over JSON', () => {
    const prev: MobileWorkspaceSnapshot = {
      ...baseSnapshot(),
      approvals: { acc_1: [{ id: 'ap1', status: 'pending', title: 'Allow shell' }] }
    }
    const next: MobileWorkspaceSnapshot = {
      ...prev,
      updatedAtMs: 500,
      selectedBotId: null,
      groups: [{ id: 'g1', name: 'Work', collapsed: true }],
      messages: { bot_2: prev.messages.bot_2! },
      approvals: { acc_1: [] },
      rooms: []
    }
    const { patch, applied } = roundTripPatch(prev, next)
    expect(patch?.selectedBotId).toBeNull()
    expect(patch?.messages?.remove).toEqual(['bot_1'])
    expect(patch?.rooms?.remove).toEqual(['room_1', 'room_2'])
    expect(applied).toEqual(next)
  })
})

describe('stripOrcaFromMobileSnapshot', () => {
  function orcaSnapshot(): MobileWorkspaceSnapshot {
    const base = baseSnapshot()
    return {
      ...base,
      selectedBotId: 'bot_orca',
      bots: [
        ...base.bots,
        { id: 'bot_orca', platformId: 'orca', name: 'Orcy', groupId: 'g1', activeAccountId: 'acc_orca', lastActivityAt: 30 }
      ],
      accounts: {
        ...base.accounts,
        acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orcy', handle: 'Orcy @ local', status: 'online' }
      },
      messages: {
        ...base.messages,
        bot_orca: [{ id: 'o1', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'From Orca', createdAt: 3 }]
      },
      approvals: { acc_1: [{ id: 'ap1', status: 'pending', title: 'Allow' }], acc_orca: [] },
      rooms: base.rooms!.map((room, index) =>
        index === 0
          ? {
              ...room,
              members: [
                ...room.members,
                { botId: 'bot_orca', name: 'Orcy', platformId: 'orca' as const, role: 'member' as const, state: 'idle' as const }
              ]
            }
          : room
      )
    }
  }

  it('advertises the orca-platform-v1 capability name', () => {
    expect(MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY).toBe('orca-platform-v1')
  })

  it('removes orca bots, accounts, messages and approvals, clears selection, omits member platformId', () => {
    const snapshot = orcaSnapshot()
    const filtered = stripOrcaFromMobileSnapshot(snapshot)

    expect(filtered).not.toBe(snapshot)
    expect(filtered.bots.map((bot) => bot.id)).toEqual(['bot_1', 'bot_2'])
    expect(Object.keys(filtered.accounts)).toEqual(['acc_1', 'acc_2'])
    expect(Object.keys(filtered.messages)).toEqual(['bot_1', 'bot_2'])
    expect(Object.keys(filtered.approvals)).toEqual(['acc_1'])
    expect(filtered.selectedBotId).toBeNull()
    expect(filtered.rooms?.[0]?.members).toEqual([
      { botId: 'bot_1', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'done' },
      { botId: 'bot_orca', name: 'Orcy', role: 'member', state: 'idle' }
    ])
    // Untouched sections/rooms keep their references for the JSON encoder cache.
    expect(filtered.groups).toBe(snapshot.groups)
    expect(filtered.messages.bot_1).toBe(snapshot.messages.bot_1)
    expect(filtered.rooms?.[1]).toBe(snapshot.rooms?.[1])
    // The input snapshot is not mutated.
    expect(snapshot.bots).toHaveLength(3)
    expect(snapshot.rooms?.[0]?.members[1]?.platformId).toBe('orca')
    expect(JSON.stringify(filtered)).not.toContain('"orca"')
  })

  it('returns the same reference when there is no orca content', () => {
    const snapshot = baseSnapshot()
    expect(stripOrcaFromMobileSnapshot(snapshot)).toBe(snapshot)
  })

  it('keeps a non-orca selection and snapshots without rooms', () => {
    const snapshot: MobileWorkspaceSnapshot = {
      ...orcaSnapshot(),
      selectedBotId: 'bot_1',
      rooms: undefined
    }
    const filtered = stripOrcaFromMobileSnapshot(snapshot)
    expect(filtered.selectedBotId).toBe('bot_1')
    expect(filtered.rooms).toBeUndefined()
    expect('rooms' in filtered).toBe(false)
  })
})

describe('extended platforms & room memory gating', () => {
  function extendedSnapshot(): MobileWorkspaceSnapshot {
    const base = baseSnapshot()
    const extended = ['qwen', 'doubao', 'today', 'gemini', 'gemini-web'] as const
    return {
      ...base,
      selectedBotId: 'bot_qwen',
      bots: [
        ...base.bots,
        ...extended.map((platformId) => ({
          id: `bot_${platformId}`,
          platformId,
          name: platformId,
          groupId: 'g1',
          activeAccountId: `acc_${platformId}`,
          lastActivityAt: 40
        }))
      ],
      accounts: {
        ...base.accounts,
        ...Object.fromEntries(
          extended.map((platformId) => [
            `acc_${platformId}`,
            { id: `acc_${platformId}`, platformId, displayName: platformId, handle: `@${platformId}`, status: 'online' as const }
          ])
        )
      },
      messages: {
        ...base.messages,
        ...Object.fromEntries(
          extended.map((platformId) => [
            `bot_${platformId}`,
            [{ id: `m_${platformId}`, botId: `bot_${platformId}`, accountId: `acc_${platformId}`, role: 'bot' as const, text: 'hi', createdAt: 4 }]
          ])
        )
      },
      approvals: {
        acc_1: [{ id: 'ap1', status: 'pending', title: 'Allow' }],
        acc_qwen: [{ id: 'apq', status: 'pending', title: 'Qwen allow' }]
      },
      rooms: [
        {
          ...base.rooms![0]!,
          members: [
            ...base.rooms![0]!.members,
            ...extended.map((platformId) => ({
              botId: `bot_${platformId}`,
              name: platformId,
              platformId,
              role: 'member' as const,
              state: 'idle' as const
            }))
          ],
          memory: {
            coveredCount: 3,
            foldedCount: 3,
            decisions: ['[Hermes] Ship'],
            artifacts: ['docs/a.md'],
            notes: 'note',
            updatedAtMs: 9
          },
          promptBudget: { preset: 'compact' as const, maxChars: 4_000 }
        },
        base.rooms![1]!
      ],
      decisions: [
        {
          id: 'hermes:acc_qwen:apq',
          source: 'hermes',
          accountId: 'acc_qwen',
          platformId: 'qwen',
          approvalId: 'apq',
          title: 'Qwen approval',
          createdAt: 1,
          status: 'pending',
          options: []
        },
        {
          id: 'credential:qwen-1',
          source: 'internal',
          sourceName: 'Password Vault',
          botId: 'bot_qwen',
          accountId: 'acc_qwen',
          platformId: 'qwen',
          title: 'Fill password for Qwen',
          createdAt: 2,
          status: 'pending',
          options: []
        },
        {
          id: 'miniapp:1',
          source: 'internal',
          sourceName: 'Mini App',
          accountId: '',
          platformId: 'grok',
          title: 'Approve mini app',
          createdAt: 3,
          status: 'pending',
          options: []
        },
        {
          // Room-targeted stop_run on a Qwen-coordinated room: internal, no accountId/botId.
          id: 'dispatch:stop_qwen_room',
          source: 'internal',
          sourceName: 'Dispatch MCP',
          roomId: 'room_qwen',
          accountId: '',
          platformId: 'qwen',
          title: 'Allow Claude to manage Qwen Room?',
          createdAt: 4,
          status: 'pending',
          options: []
        }
      ]
    }
  }

  it('advertises the extended-platforms-v1 and room-memory-v1 capability names', () => {
    expect(MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY).toBe('extended-platforms-v1')
    expect(MOBILE_SYNC_ROOM_MEMORY_CAPABILITY).toBe('room-memory-v1')
  })

  it('strips all five extended platforms for orca-platform-v1 clients, including internal decisions on extended platforms', () => {
    const snapshot = extendedSnapshot()
    const filtered = stripUnsupportedPlatformsFromMobileSnapshot(
      snapshot,
      mobilePlatformsForCapabilities({ supportsOrcaPlatform: true })
    )
    expect(filtered.bots.map((b) => b.id)).toEqual(['bot_1', 'bot_2'])
    expect(Object.keys(filtered.accounts)).toEqual(['acc_1', 'acc_2'])
    expect(Object.keys(filtered.messages)).toEqual(['bot_1', 'bot_2'])
    expect(Object.keys(filtered.approvals)).toEqual(['acc_1'])
    expect(filtered.selectedBotId).toBeNull()
    expect(filtered.rooms?.[0]?.members.map((m) => m.platformId)).toEqual(['hermes', undefined, undefined, undefined, undefined, undefined])
    expect(filtered.decisions?.map((d) => d.id)).toEqual(['miniapp:1'])
    expect(JSON.stringify(filtered)).not.toContain('"platformId":"qwen"')
    // Untouched room keeps its reference; memory is preserved until room-memory stripping runs.
    expect(filtered.rooms?.[1]).toBe(snapshot.rooms?.[1])
    expect(filtered.rooms?.[0]?.memory).toBe(snapshot.rooms?.[0]?.memory)

    const withExtended = stripUnsupportedPlatformsFromMobileSnapshot(
      snapshot,
      mobilePlatformsForCapabilities({ supportsOrcaPlatform: true, supportsExtendedPlatforms: true })
    )
    expect(withExtended).toBe(snapshot)
  })

  it('strips memory and promptBudget from snapshots and patches for clients without room-memory-v1', () => {
    const snapshot = extendedSnapshot()
    const stripped = stripRoomMemoryFromMobileSnapshot(snapshot)
    expect(stripped.rooms?.[0] && 'memory' in stripped.rooms[0]).toBe(false)
    expect(stripped.rooms?.[0] && 'promptBudget' in stripped.rooms[0]).toBe(false)
    expect(stripped.rooms?.[1]).toBe(snapshot.rooms?.[1])
    expect(stripRoomMemoryFromMobileSnapshot(stripped)).toBe(stripped)

    const prev = baseSnapshot()
    const patch: MobileWorkspaceSnapshotPatch = {
      epoch: 'e',
      baseRevision: 1,
      revision: 2,
      updatedAtMs: 2,
      rooms: {
        upsert: [
          { id: 'room_1', memory: snapshot.rooms![0]!.memory, promptBudget: { preset: 'large' } },
          { id: 'room_2', title: 'Renamed' }
        ],
        remove: []
      }
    }
    const strippedPatch = stripRoomMemoryFromMobileSnapshotPatch(patch)
    expect(strippedPatch.rooms?.upsert).toEqual([{ id: 'room_1' }, { id: 'room_2', title: 'Renamed' }])
    expect(applyMobileSnapshotPatch(prev, strippedPatch).rooms?.[0]?.title).toBe('Launch')
    const untouchedPatch: MobileWorkspaceSnapshotPatch = { epoch: 'e', baseRevision: 2, revision: 3, updatedAtMs: 3 }
    expect(stripRoomMemoryFromMobileSnapshotPatch(untouchedPatch)).toBe(untouchedPatch)
  })

  it('diffs branchOrigin additions and falls back to a full room upsert when branchOrigin clears', () => {
    const prev = baseSnapshot()
    const branchOrigin = { parentRoomId: 'room_2', parentMessageId: 'rm2', parentRoomTitle: 'Research', branchedAt: 50 }
    const withBranch: MobileWorkspaceSnapshot = {
      ...prev,
      updatedAtMs: 200,
      rooms: [{ ...prev.rooms![0]!, branchOrigin }, prev.rooms![1]!]
    }
    const added = roundTripPatch(prev, withBranch)
    expect(added.patch?.rooms?.upsert).toEqual([{ id: 'room_1', branchOrigin }])
    expect(added.applied).toEqual(withBranch)

    const cleared: MobileWorkspaceSnapshot = { ...prev, updatedAtMs: 300 }
    const removed = roundTripPatch(withBranch, cleared, 2, 3)
    expect(removed.patch?.rooms?.upsert[0]).toMatchObject({ id: 'room_1', title: 'Launch' })
    expect(removed.applied.rooms?.[0]?.branchOrigin).toBeUndefined()
    expect(removed.applied).toEqual(cleared)
  })
})

describe('validateMobileRoomCreateInput', () => {
  it('advertises the room-create-v1 capability name', () => {
    expect(MOBILE_SYNC_ROOM_CREATE_CAPABILITY).toBe('room-create-v1')
  })

  it('accepts minimal and full room creation payloads and trims optional text', () => {
    const minimal = validateMobileRoomCreateInput({ memberIds: ['bot_1', 'bot_2'] })
    expect(minimal).toEqual({ ok: true, command: { memberIds: ['bot_1', 'bot_2'] } })

    const full = validateMobileRoomCreateInput({
      title: '  发布互审  ',
      goal: '  请审阅发布方案\n',
      memberIds: ['bot_1', 'bot_2', 'bot_3'],
      mode: 'manual',
      turnLimit: 6,
      clientRequestId: 'ios_roomcreate_abc-123'
    })
    expect(full).toEqual({
      ok: true,
      command: {
        title: '发布互审',
        goal: '请审阅发布方案',
        memberIds: ['bot_1', 'bot_2', 'bot_3'],
        mode: 'manual',
        turnLimit: 6,
        clientRequestId: 'ios_roomcreate_abc-123'
      }
    })
  })

  it('enforces member count, uniqueness, bot ID shape, text limits, mode, turn limit and request ID', () => {
    expect(validateMobileRoomCreateInput(null)).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput([])).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({})).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: 'bot_1' })).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: ['bot_1'] })).toMatchObject({ ok: false, code: 'invalid_member_count' })
    expect(validateMobileRoomCreateInput({ memberIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'] }))
      .toMatchObject({ ok: false, code: 'invalid_member_count' })
    expect(validateMobileRoomCreateInput({ memberIds: ['bot_1', 'bot_1'] }))
      .toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: ['bot_1', 2] }))
      .toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: ['bot_1', ' bot_2'] }))
      .toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: ['bot_1', ''] }))
      .toMatchObject({ ok: false, code: 'invalid_request' })

    expect(validateMobileRoomCreateInput({
      memberIds: ['b1', 'b2'],
      title: '标'.repeat(MOBILE_ROOM_TITLE_MAX_CHARS + 1)
    })).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({
      memberIds: ['b1', 'b2'],
      goal: 'g'.repeat(MOBILE_ROOM_GOAL_MAX_CHARS + 1)
    })).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: ['b1', 'b2'], title: 42 }))
      .toMatchObject({ ok: false, code: 'invalid_request' })
    expect(validateMobileRoomCreateInput({ memberIds: ['b1', 'b2'], goal: null }))
      .toMatchObject({ ok: false, code: 'invalid_request' })

    expect(validateMobileRoomCreateInput({ memberIds: ['b1', 'b2'], mode: 'coordinator' }))
      .toMatchObject({ ok: false, code: 'invalid_request' })
    for (const turnLimit of [0, 25, 1.5, Number.NaN, '8']) {
      expect(validateMobileRoomCreateInput({ memberIds: ['b1', 'b2'], turnLimit }))
        .toMatchObject({ ok: false, code: 'invalid_request' })
    }
    for (const clientRequestId of ['', 'has space', 'slash/id', 'x'.repeat(129)]) {
      expect(validateMobileRoomCreateInput({ memberIds: ['b1', 'b2'], clientRequestId }))
        .toMatchObject({ ok: false, code: 'invalid_request' })
    }
  })
})

describe('live-runs-v1 snapshot helpers', () => {
  const runHermes: MobileSyncedLiveRun = {
    runId: 'bot:bot_1',
    kind: 'bot',
    botId: 'bot_1',
    botName: 'Hermes',
    platformId: 'hermes',
    phase: 'streaming',
    startedAt: 10,
    lastActivityAt: 20,
    stuck: false,
    lastSummary: 'Streaming reply'
  }
  const runQwen: MobileSyncedLiveRun = {
    runId: 'room:room_q',
    kind: 'room',
    botName: 'Qwen',
    platformId: 'qwen',
    roomId: 'room_q',
    roomTitle: 'Qwen Room',
    phase: 'waiting_tool',
    startedAt: 11,
    lastActivityAt: 12,
    stuck: true,
    lastSummary: 'Waiting on tool'
  }

  it('diffs and applies activeRuns changes while ignoring identical references', () => {
    const prev: MobileWorkspaceSnapshot = { ...baseSnapshot(), activeRuns: [runHermes] }
    expect(diffMobileSnapshots(prev, { ...prev, updatedAtMs: 101 }, 'ep', 1, 2)).toBeNull()

    const nextRuns = [runHermes, runQwen]
    const next: MobileWorkspaceSnapshot = { ...prev, updatedAtMs: 102, activeRuns: nextRuns }
    const patch = diffMobileSnapshots(prev, next, 'ep', 1, 2)
    expect(patch).toMatchObject({ epoch: 'ep', baseRevision: 1, revision: 2, activeRuns: nextRuns })
    const applied = applyMobileSnapshotPatch(prev, patch!)
    expect(applied.activeRuns).toBe(nextRuns)
    expect(Object.keys(applied).at(-1)).toBe('activeRuns')

    const cleared = diffMobileSnapshots(next, { ...next, updatedAtMs: 103, activeRuns: [] }, 'ep', 2, 3)
    expect(cleared?.activeRuns).toEqual([])
    expect(applyMobileSnapshotPatch(next, cleared!).activeRuns).toEqual([])
  })

  it('strips activeRuns for legacy clients without disturbing key order or references', () => {
    const legacyBase = baseSnapshot()
    expect(stripLiveRunsFromMobileSnapshot(legacyBase)).toBe(legacyBase)

    const withRuns: MobileWorkspaceSnapshot = { ...legacyBase, decisions: [], activeRuns: [runHermes] }
    const stripped = stripLiveRunsFromMobileSnapshot(withRuns)
    expect('activeRuns' in stripped).toBe(false)
    expect(Object.keys(stripped)).toEqual(Object.keys(legacyBase).concat('decisions'))
    expect(stripped.rooms).toBe(withRuns.rooms)

    const patch: MobileWorkspaceSnapshotPatch = { epoch: 'ep', baseRevision: 1, revision: 2, updatedAtMs: 2 }
    expect(stripLiveRunsFromMobileSnapshotPatch(patch)).toBe(patch)
    const runPatch: MobileWorkspaceSnapshotPatch = { ...patch, activeRuns: [runQwen] }
    const strippedPatch = stripLiveRunsFromMobileSnapshotPatch(runPatch)
    expect('activeRuns' in strippedPatch).toBe(false)
    expect(strippedPatch).toEqual(patch)
    expect(stripDecisionsFromMobileSnapshotPatch({ ...runPatch, decisions: [] }).activeRuns).toEqual([runQwen])
  })

  it('omits disallowed platformId from activeRuns while keeping the run itself', () => {
    const snap: MobileWorkspaceSnapshot = { ...baseSnapshot(), activeRuns: [runHermes, runQwen] }
    const legacyPlatforms = mobilePlatformsForCapabilities({})
    const stripped = stripUnsupportedPlatformsFromMobileSnapshot(snap, legacyPlatforms)
    expect(stripped.activeRuns).toHaveLength(2)
    expect(stripped.activeRuns?.[0]).toBe(runHermes)
    const qwen = stripped.activeRuns?.[1]
    expect(qwen?.runId).toBe('room:room_q')
    expect(qwen && 'platformId' in qwen).toBe(false)
    expect(qwen?.roomTitle).toBe('Qwen Room')
    // Pure: the input snapshot is untouched.
    expect(snap.activeRuns?.[1]?.platformId).toBe('qwen')

    // Decisions stripping preserves activeRuns (including already-omitted platformId).
    const noDecisions = stripDecisionsFromMobileSnapshot({ ...stripped, decisions: [] })
    expect(noDecisions.activeRuns).toBe(stripped.activeRuns)
    expect('decisions' in noDecisions).toBe(false)

    const extended = mobilePlatformsForCapabilities({ supportsExtendedPlatforms: true })
    expect(stripUnsupportedPlatformsFromMobileSnapshot(snap, extended)).toBe(snap)
  })
})

describe('didBindModeDropConnectedDevice', () => {
  const phone = (deviceId: string, connected: boolean) => ({ deviceId, connected })

  it('is true only when a previously connected device is disconnected by the change', () => {
    expect(
      didBindModeDropConnectedDevice(
        [phone('lan_phone', true), phone('ts_phone', true)],
        [phone('lan_phone', false), phone('ts_phone', true)]
      )
    ).toBe(true)
    // Connected Tailscale device survives the switch: no drop.
    expect(
      didBindModeDropConnectedDevice([phone('ts_phone', true)], [phone('ts_phone', true)])
    ).toBe(false)
    // Already-offline devices staying offline do not count as dropped.
    expect(
      didBindModeDropConnectedDevice([phone('idle', false)], [phone('idle', false)])
    ).toBe(false)
    expect(didBindModeDropConnectedDevice([], [])).toBe(false)
    // A device reconnecting during the switch does not mask another device's drop.
    expect(
      didBindModeDropConnectedDevice(
        [phone('lan_phone', true), phone('ts_phone', false)],
        [phone('lan_phone', false), phone('ts_phone', true)]
      )
    ).toBe(true)
  })
})
