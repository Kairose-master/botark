import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopLiveRunView } from '@shared/dispatchMcp'
import {
  applyMobileSnapshotPatch,
  MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS,
  MOBILE_LIVE_RUNS_MAX_ENTRIES,
  MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES,
  type MobilePlatformId,
  type MobileSyncStateView,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { utf8ByteLength } from '@shared/transcriptExport'
import type { CollabRoom } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'
import { resetDesktopLiveRunsSyncForTests, useDesktopLiveRunsStore } from './desktopLiveRunsSync'
import {
  buildMobileTranscriptExport,
  mapDesktopRunsToMobileActiveRuns,
  startMobileSyncBridge
} from './mobileSyncBridge'

const AT = Date.UTC(2026, 11, 25, 8, 0, 0)

function makeBot(id: string, platformId: Bot['platformId'], name: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: [`acc_${id}`],
    activeAccountId: `acc_${id}`,
    activeSessionId: 'sess-secret-token',
    memory: [],
    notes: '',
    createdAt: AT,
    unread: 0
  }
}

function makeRoom(id: string, title: string): CollabRoom {
  return {
    id,
    title,
    mode: 'auto',
    limit: 8,
    brief: 'Ship it',
    members: [
      { botId: 'bot_hermes', accountId: 'acc_bot_hermes', platform: 'hermes', name: 'Hermes', cursor: 42, sessionId: 'sess-secret-token' },
      { botId: 'bot_qwen', accountId: 'acc_bot_qwen', platform: 'qwen', name: 'Qwen', cursor: 7, hermesSessionKey: 'hk-secret' }
    ],
    messages: [
      { id: 'r0', author: 'Tool', text: '[TOOL] internal call', createdAt: AT - 1 },
      { id: 'r1', author: 'User', text: 'Please review', createdAt: AT },
      {
        id: 'r2',
        author: 'Hermes',
        authorBotId: 'bot_hermes',
        text: '[FINAL] Approved. Inline blob: data:image/png;base64,QUJDREVGR0hJSktMTU5PUA==',
        final: true,
        createdAt: AT + 1_000,
        mediaSource: { accountId: 'acc_bot_hermes', platform: 'hermes', sessionId: 'sess-secret-token' },
        media: [{ kind: 'image', path: '/Users/alice/private/diagram.png', name: 'diagram.png' }]
      }
    ],
    createdAt: AT
  }
}

const SECRET_MESSAGES: ChatMessage[] = [
  {
    id: 'm1',
    botId: 'bot_hermes',
    accountId: 'acc_bot_hermes',
    role: 'user',
    text: 'Summarize the diff.',
    createdAt: AT,
    attachments: [{ id: 'a1', name: 'diff.patch', size: 120, mimeType: 'text/plain', dataBase64: 'SECRET_BASE64_BLOB' }]
  },
  {
    id: 'm2',
    botId: 'bot_hermes',
    accountId: 'acc_bot_hermes',
    role: 'bot',
    text: 'Looks good.',
    createdAt: AT + 1_000,
    tools: [
      { id: 't1', name: 'read_file', status: 'completed', summary: '2 files' },
      { id: 't2', name: 'request_secret', status: 'completed', summary: 'OPENAI_API_KEY' }
    ],
    media: [{ kind: 'image', path: '/home/vm/private/secret-diagram.png' }]
  }
]

function expectNoLeaks(content: string): void {
  for (const forbidden of [
    'acc_bot_hermes',
    'acc_bot_qwen',
    'sess-secret-token',
    'hk-secret',
    'SECRET_BASE64_BLOB',
    'QUJDREVGR0hJSktMTU5PUA',
    'request_secret',
    'OPENAI_API_KEY',
    '/home/vm/private',
    '/Users/alice/private',
    '"cursor"',
    'accountId',
    'sessionId',
    '[TOOL] internal call'
  ]) {
    expect(content, `leaked ${forbidden}`).not.toContain(forbidden)
  }
}

describe('mapDesktopRunsToMobileActiveRuns', () => {
  const rooms = [makeRoom('room_1', 'Launch\u202e Room\nPlan')]

  it('whitelists, sanitizes, caps, resolves room titles, and preserves structural sharing', () => {
    const runs: DesktopLiveRunView[] = [
      {
        runId: 'bot:bot_hermes',
        kind: 'bot',
        botId: 'bot_hermes',
        botName: 'Hermes\u0007',
        platformId: 'hermes',
        phase: 'streaming',
        startedAt: AT,
        lastActivityAt: AT + 500,
        stuck: false,
        lastSummary: `${'x'.repeat(MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS - 2)}🚀tail`
      },
      {
        runId: 'room:room_1',
        kind: 'room',
        botId: '',
        botName: 'Room Bot',
        platformId: 'qwen',
        roomId: 'room_1',
        phase: 'waiting_approval',
        startedAt: AT + 10,
        lastActivityAt: AT + 20,
        stuck: true,
        lastSummary: 'Waiting for approval'
      },
      {
        runId: 'dispatch:unknown-platform',
        kind: 'bot',
        botId: 'agent_1',
        botName: 'Delegated',
        platformId: 'unknown',
        phase: 'connecting',
        startedAt: AT + 30,
        lastActivityAt: AT + 30,
        stuck: false,
        lastSummary: ''
      }
    ]
    const mapped = mapDesktopRunsToMobileActiveRuns(runs, rooms)
    expect(mapped).toHaveLength(3)
    expect(mapped[0]).toMatchObject({
      runId: 'bot:bot_hermes',
      kind: 'bot',
      botId: 'bot_hermes',
      botName: 'Hermes',
      platformId: 'hermes',
      phase: 'streaming',
      stuck: false
    })
    // Summary capped at 120 UTF-16 units without splitting the surrogate pair.
    expect(mapped[0]!.lastSummary!.length).toBe(MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS)
    expect(mapped[0]!.lastSummary!.endsWith('🚀')).toBe(true)
    // A pair straddling the cap never leaves a lone surrogate.
    const straddle = mapDesktopRunsToMobileActiveRuns(
      [{ ...runs[0]!, lastSummary: `${'x'.repeat(MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS - 1)}🚀tail` }],
      rooms
    )
    expect(straddle[0]!.lastSummary!.length).toBe(MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS)
    expect(straddle[0]!.lastSummary!.endsWith('\uFFFD')).toBe(true)

    // Room run: empty botId omitted, roomTitle resolved and stripped of bidi/newline.
    expect('botId' in mapped[1]!).toBe(false)
    expect(mapped[1]).toMatchObject({ roomId: 'room_1', roomTitle: 'Launch Room Plan', platformId: 'qwen', stuck: true })

    // Non-mobile platform id omitted; empty summary omitted.
    expect('platformId' in mapped[2]!).toBe(false)
    expect('lastSummary' in mapped[2]!).toBe(false)

    // Identical recompute returns the exact same array reference.
    const again = mapDesktopRunsToMobileActiveRuns([...runs], rooms, mapped)
    expect(again).toBe(mapped)

    // Changing one entry reuses the untouched entries.
    const updated = mapDesktopRunsToMobileActiveRuns(
      [{ ...runs[0]!, phase: 'retrying' }, runs[1]!, runs[2]!],
      rooms,
      mapped
    )
    expect(updated).not.toBe(mapped)
    expect(updated[0]!.phase).toBe('retrying')
    expect(updated[1]).toBe(mapped[1])
    expect(updated[2]).toBe(mapped[2])

    // 64-entry cap.
    const many: DesktopLiveRunView[] = Array.from({ length: 90 }, (_, i) => ({
      ...runs[0]!,
      runId: `bot:${i}`
    }))
    expect(mapDesktopRunsToMobileActiveRuns(many, [])).toHaveLength(MOBILE_LIVE_RUNS_MAX_ENTRIES)
  })
})

describe('buildMobileTranscriptExport', () => {
  const allPlatforms: MobilePlatformId[] = ['hermes', 'qwen', 'grok', 'orca']

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      bots: [makeBot('bot_hermes', 'hermes', 'Hermes / Reviewer'), makeBot('bot_qwen', 'qwen', 'Qwen')],
      accounts: {
        acc_bot_hermes: { id: 'acc_bot_hermes', platformId: 'hermes', status: 'online', handle: '', displayName: 'Hermes' },
        acc_bot_qwen: { id: 'acc_bot_qwen', platformId: 'qwen', status: 'online', handle: '', displayName: 'Qwen' }
      },
      messages: { bot_hermes: SECRET_MESSAGES }
    })
    useRooms.setState({ rooms: [makeRoom('room_1', 'Release / Room: v1?')], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  })

  it('exports bot transcripts (md + json) with sanitized filenames and zero secret/id/base64/path leaks', () => {
    for (const format of ['md', 'json'] as const) {
      const result = buildMobileTranscriptExport({
        target: { kind: 'bot', botId: 'bot_hermes' },
        format,
        allowedPlatforms: allPlatforms
      })
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      expect(result.format).toBe(format)
      expect(result.truncated).toBe(false)
      expect(result.filename).toBe(`Hermes-Reviewer-Hermes.${format}`)
      expect(result.mimeType).toBe(format === 'md' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8')
      expect(result.content).toContain('Summarize the diff.')
      expect(result.content).toContain('read_file')
      expect(result.content).toContain('diff.patch')
      expectNoLeaks(result.content)
      if (format === 'json') {
        const parsed = JSON.parse(result.content) as { kind: string; messages: unknown[] }
        expect(parsed.kind).toBe('bot')
        expect(parsed.messages).toHaveLength(2)
      }
    }
  })

  it('exports room transcripts (md + json) excluding [TOOL] rows and stripping inline base64 and local paths', () => {
    for (const format of ['md', 'json'] as const) {
      const result = buildMobileTranscriptExport({
        target: { kind: 'room', roomId: 'room_1' },
        format,
        allowedPlatforms: allPlatforms
      })
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      expect(result.filename).toBe(`Release-Room-v1.${format}`)
      expect(result.content).toContain('Approved.')
      expect(result.content).toContain('[inline file]')
      // Markdown renders image attachments as `[Image]`; JSON keeps the basename-only attachment name.
      expect(result.content).toContain(format === 'md' ? '[Image]' : 'diagram.png')
      expect(result.content).not.toContain('[FINAL]')
      expectNoLeaks(result.content)
    }
  })

  it('returns 404 for unknown targets and bots on platforms the client cannot decode', () => {
    expect(buildMobileTranscriptExport({ target: { kind: 'bot', botId: 'missing' }, format: 'md', allowedPlatforms: allPlatforms }))
      .toMatchObject({ ok: false, status: 404, code: 'not_found' })
    expect(buildMobileTranscriptExport({ target: { kind: 'room', roomId: 'missing' }, format: 'json', allowedPlatforms: allPlatforms }))
      .toMatchObject({ ok: false, status: 404, code: 'not_found' })
    expect(buildMobileTranscriptExport({ target: { kind: 'bot', botId: 'bot_qwen' }, format: 'md', allowedPlatforms: ['hermes', 'grok'] }))
      .toMatchObject({ ok: false, status: 404, code: 'not_found' })
    expect(buildMobileTranscriptExport({ target: { kind: 'bot', botId: 'bot_qwen' }, format: 'md', allowedPlatforms: allPlatforms }).ok)
      .toBe(true)
  })

  it('caps content at 2 MiB surrogate-safely with truncated: true', () => {
    useBotStore.setState({
      messages: {
        bot_hermes: [
          { id: 'big', botId: 'bot_hermes', accountId: 'acc_bot_hermes', role: 'bot', text: `${'中'.repeat(700_000)}🚀end`, createdAt: AT }
        ]
      }
    })
    const result = buildMobileTranscriptExport({ target: { kind: 'bot', botId: 'bot_hermes' }, format: 'md', allowedPlatforms: allPlatforms })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.truncated).toBe(true)
    expect(utf8ByteLength(result.content)).toBeLessThanOrEqual(MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES)
    expect(result.content).not.toContain('\uFFFD')
  })
})

describe('startMobileSyncBridge P1 wiring', () => {
  const connected: MobileSyncStateView = {
    running: true,
    port: 19472,
    hosts: [],
    primaryHost: null,
    hostName: '',
    fingerprint: '',
    pairUri: null,
    pairExpiresAtMs: null,
    includeDirectCredentials: false,
    bindMode: 'all',
    tailscaleDetected: false,
    recommendTailscaleBind: false,
    devices: [{ deviceId: 'phone', deviceName: 'Phone', pairedAtMs: 1, lastSeenAtMs: 1, connected: true }]
  }
  let stop: (() => void) | undefined
  const snapshots = vi.fn<(snapshot: MobileWorkspaceSnapshotUpdate) => void>()
  const patches = vi.fn<(patch: MobileWorkspaceSnapshotPatch) => void>()
  let onStateChanged: (state: MobileSyncStateView) => void
  let onExportTranscriptCommand: (command: MobileTranscriptExportCommand) => Promise<MobileTranscriptExportResult> | MobileTranscriptExportResult

  beforeEach(() => {
    vi.useFakeTimers()
    snapshots.mockClear()
    patches.mockClear()
    resetDesktopLiveRunsSyncForTests()
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      bots: [makeBot('bot_hermes', 'hermes', 'Hermes')],
      accounts: { acc_bot_hermes: { id: 'acc_bot_hermes', platformId: 'hermes', status: 'online', handle: '', displayName: 'Hermes' } },
      groups: [{ id: 'g1', name: 'Workspace' }],
      collapsedGroups: {},
      messages: { bot_hermes: SECRET_MESSAGES }
    })
    useRooms.setState({ rooms: [makeRoom('room_1', 'Launch Room')], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          pushSnapshot: snapshots,
          pushSnapshotPatch: patches,
          pushEvent: vi.fn(),
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onSendRoomCommand: () => unsubscribe,
          onExportTranscriptCommand: (listener: typeof onExportTranscriptCommand) => {
            onExportTranscriptCommand = listener
            return unsubscribe
          },
          onCommand: () => unsubscribe
        }
      }
    })
    stop = startMobileSyncBridge()
  })

  afterEach(() => {
    stop?.()
    resetDesktopLiveRunsSyncForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('includes activeRuns in full snapshots and pushes snapshot_patch on live-run changes', async () => {
    onStateChanged(connected)
    useBotStore.getState().toggleGroup('g1')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
    const base = snapshots.mock.lastCall![0]!
    expect(base.activeRuns).toEqual([])

    useDesktopLiveRunsStore.getState().applySnapshot({
      now: AT,
      stuckThresholdMs: 120_000,
      runs: [
        {
          runId: 'room:room_1',
          kind: 'room',
          botId: '',
          botName: 'Launch Room',
          platformId: 'hermes',
          roomId: 'room_1',
          phase: 'streaming',
          startedAt: AT,
          lastActivityAt: AT + 10,
          stuck: false,
          lastSummary: 'Streaming reply'
        }
      ]
    })
    await vi.advanceTimersByTimeAsync(750)
    expect(patches).toHaveBeenCalledOnce()
    const patch = patches.mock.lastCall![0]!
    expect(patch.baseRevision).toBe(1)
    expect(patch.revision).toBe(2)
    expect(patch.activeRuns).toEqual([
      {
        runId: 'room:room_1',
        kind: 'room',
        botName: 'Launch Room',
        platformId: 'hermes',
        roomId: 'room_1',
        roomTitle: 'Launch Room',
        phase: 'streaming',
        startedAt: AT,
        lastActivityAt: AT + 10,
        stuck: false,
        lastSummary: 'Streaming reply'
      }
    ])
    const merged = applyMobileSnapshotPatch(base, patch)
    expect(merged.activeRuns).toEqual(patch.activeRuns)

    // Run finishes -> patch clears activeRuns to [].
    useDesktopLiveRunsStore.getState().applySnapshot({ now: AT + 20, stuckThresholdMs: 120_000, runs: [] })
    await vi.advanceTimersByTimeAsync(750)
    expect(patches).toHaveBeenCalledTimes(2)
    expect(patches.mock.lastCall![0]!.activeRuns).toEqual([])
  })

  it('answers transcript export commands from the renderer bridge', () => {
    const result = onExportTranscriptCommand({
      target: { kind: 'room', roomId: 'room_1' },
      format: 'md',
      allowedPlatforms: ['hermes', 'qwen']
    })
    expect(result).toMatchObject({ ok: true, format: 'md', filename: 'Launch-Room.md', truncated: false })
  })
})
