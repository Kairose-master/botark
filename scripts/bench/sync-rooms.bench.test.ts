import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { serialize } from 'node:v8'
import { WebSocket } from 'ws'
import { afterEach, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterEvent, AdapterListener, PlatformAdapter } from '@adapters/types'
import { MobileSyncServer } from '@main/mobileSync/mobileSyncServer'
import { parsePairingUri, type MobileSyncStateView } from '@shared/mobileSync'
import { splitMentionSegments, type CollabRoom, type RoomMember, type RoomMessage } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { collectArtifacts, collectNeedsYou, memoizeWorkspaceSelector } from '@/workspace/canvasModel'
import { deriveRoomTasks } from '@/workspace/roomTasks'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

const IMAGE_BASE64 = Buffer.alloc(24 * 1024, 0x5a).toString('base64')

function buildMarkdownBlock(seed: number): string {
  return [
    `## Review section ${seed}`,
    '',
    `This paragraph reviews **adapter ${seed}** with \`inlineCode(${seed})\`, [docs](https://example.com/doc/${seed}), and ~~deprecated~~ notes.`,
    '',
    `- [x] Verify envelope framing for session ${seed}`,
    `- [ ] Check reconnect backoff for @Reviewer ${seed}`,
    '',
    '```ts',
    `export function checkSession${seed}(id: string): boolean {`,
    `  return id.length > 0 && id.startsWith('sess_${seed}')`,
    '}',
    '```'
  ].join('\n')
}

function makeWorkspace(botCount: number, msgsPerBot: number, roomCount: number, msgsPerRoom: number) {
  const base = 1_760_000_000_000
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = []
  const messages: Record<string, ChatMessage[]> = {}
  const block = buildMarkdownBlock(7)

  for (let i = 0; i < botCount; i++) {
    const botId = `bot_${i}`
    const accountId = `acc_${i}`
    accounts[accountId] = {
      id: accountId,
      platformId: i % 3 === 0 ? 'meta-muse' : 'hermes',
      displayName: `Agent ${i}`,
      handle: `agent${i}`,
      status: i === 0 ? 'busy' : 'online'
    }
    bots.push({
      id: botId,
      name: `Agent ${i}`,
      emoji: '🤖',
      description: '',
      platformId: accounts[accountId]!.platformId,
      groupId: 'grp_1',
      accountIds: [accountId],
      activeAccountId: accountId,
      activeSessionId: `sess_${i}`,
      memory: [],
      notes: '',
      createdAt: base,
      unread: i % 4 === 1 ? 2 : 0
    })
    const list: ChatMessage[] = []
    for (let m = 0; m < msgsPerBot; m++) {
      const isUser = m % 2 === 0
      const withImage = !isUser && i < 3 && m === msgsPerBot - 2
      list.push({
        id: `msg_${botId}_${m}`,
        botId,
        accountId,
        role: isUser ? 'user' : 'bot',
        text: isUser ? `Task ${m}: please audit @Agent ${(i + 1) % botCount} on release item ${m}.` : `${block}\n\nAnalysis for turn ${m} of ${botId}.`,
        createdAt: base + m * 60_000,
        ...(isUser ? { delivery: 'sent' as const } : {}),
        ...(withImage
          ? { attachments: [{ name: `chart_${i}.png`, mimeType: 'image/png', dataBase64: IMAGE_BASE64 }] }
          : {})
      })
    }
    messages[botId] = list
  }

  const rooms: CollabRoom[] = []
  for (let r = 0; r < roomCount; r++) {
    const members: RoomMember[] = Array.from({ length: 4 }, (_, k) => {
      const idx = (r * 3 + k) % botCount
      return {
        botId: bots[idx]!.id,
        accountId: bots[idx]!.activeAccountId,
        platform: bots[idx]!.platformId,
        name: bots[idx]!.name,
        cursor: 0
      }
    })
    const roomMessages: RoomMessage[] = []
    for (let m = 0; m < msgsPerRoom; m++) {
      if (m % 20 === 0) {
        roomMessages.push({
          id: `room_${r}_m_${m}`,
          author: 'User',
          text: `@${members[0]!.name} @${members[1]!.name} please review milestone ${m} for room ${r}.\n\n${block}`,
          createdAt: base + m * 60_000
        })
      } else {
        const author = members[m % members.length]!
        const target = members[(m + 1) % members.length]!
        const isFinalMsg = m === msgsPerRoom - 1
        roomMessages.push({
          id: `room_${r}_m_${m}`,
          author: author.name,
          authorBotId: author.botId,
          text: isFinalMsg
            ? `[FINAL]\n# Room ${r} final report\n\n${block}\n\nAll checks passed for milestone ${m}.`
            : `@${target.name} could you check item ${m}?\n\n${block}`,
          ...(isFinalMsg ? { final: true } : {}),
          createdAt: base + m * 60_000
        })
      }
    }
    rooms.push({
      id: `room_${r}`,
      title: `Release Room ${r}`,
      members,
      messages: roomMessages,
      mode: 'auto',
      limit: 8,
      brief: `Coordinate release ${r}`,
      coordinatorId: members[0]!.botId,
      finalId: roomMessages.at(-1)?.id,
      createdAt: base
    })
  }

  return {
    accounts,
    bots,
    messages,
    rooms,
    groups: [{ id: 'grp_1', name: 'Personal Agents' }],
    collapsedGroups: {}
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('bench: mobile sync bridge + server while 1 bot and 1 room stream 200 deltas (15 bots, 5 rooms, 50 snapshot pushes)', async () => {
  const wsFixture = makeWorkspace(15, 80, 5, 120)
  useBotStore.setState({
    bots: wsFixture.bots,
    accounts: wsFixture.accounts,
    messages: wsFixture.messages,
    groups: wsFixture.groups,
    collapsedGroups: wsFixture.collapsedGroups,
    selectedBotId: wsFixture.bots[0]!.id
  })
  useRooms.setState({
    rooms: wsFixture.rooms,
    speakers: { room_0: wsFixture.rooms[0]!.members[0]!.name },
    liveReplies: {},
    turnProgress: { room_0: { turn: 1, limit: 8 } },
    errors: {}
  })

  const dir = mkdtempSync(join(tmpdir(), 'botark-bench-msync-'))
  const server = new MobileSyncServer({ storePath: join(dir, 'devices.json'), defaultPort: 0, hostName: 'Bench-Mac' })
  let stateListener: ((state: MobileSyncStateView) => void) | undefined
  const adapterListeners: AdapterListener[] = []
  const makeFakeAdapter = (id: string) => ({
    id,
    subscribe: (fn: AdapterListener) => { adapterListeners.push(fn); return () => undefined },
    getStatus: () => 'busy'
  } as unknown as PlatformAdapter)
  const fakeAdapters = [makeFakeAdapter('hermes'), makeFakeAdapter('meta-muse')]
  vi.spyOn(adapterRegistry, 'list').mockReturnValue(fakeAdapters)
  vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => fakeAdapters.find((a) => a.id === id))

  let rendererMs = 0
  let ipcCloneMs = 0
  let mainMs = 0
  let ipcBytes = 0
  let wsBytes = 0
  let wsPatchBytes = 0
  let framesReceived = 0
  let errors = 0
  let stopBridge: (() => void) | undefined
  let client: WebSocket | undefined
  let patchClient: WebSocket | undefined

  try {
    const started = await server.start()
    const pair = parsePairingUri(started.pairUri!)!
    const base = `http://127.0.0.1:${started.port}`
    const paired = await fetch(`${base}/api/mobile/v1/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairToken: pair.token, deviceName: 'Bench Phone', deviceModel: 'iPhone' })
    }).then((r) => r.json() as Promise<{ deviceToken: string }>)

    const noop = () => () => undefined
    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          getState: async () => server.getState(),
          pushSnapshot: (snapshot: Parameters<typeof server.updateSnapshot>[0]) => {
            const cloneStart = performance.now()
            const cloned = serialize(snapshot)
            ipcCloneMs += performance.now() - cloneStart
            ipcBytes += cloned.byteLength
            const start = performance.now()
            const { snapshotRequestId: _req, publishSnapshot: _pub, syncEpoch, syncRevision, ...workspace } = snapshot as typeof snapshot & {
              snapshotRequestId?: string
              publishSnapshot?: boolean
              syncEpoch?: string
              syncRevision?: number
            }
            server.updateSnapshot(workspace, true, { epoch: syncEpoch, revision: syncRevision })
            mainMs += performance.now() - start
          },
          pushSnapshotPatch: (patch: unknown) => {
            const cloneStart = performance.now()
            const cloned = serialize(patch)
            ipcCloneMs += performance.now() - cloneStart
            ipcBytes += cloned.byteLength
            const start = performance.now()
            ;(server as unknown as { applySnapshotPatch?: (p: unknown) => void }).applySnapshotPatch?.(patch)
            mainMs += performance.now() - start
          },
          pushEvent: (event: Parameters<typeof server.broadcastLiveEvent>[0]) => {
            const start = performance.now()
            server.broadcastLiveEvent(event)
            mainMs += performance.now() - start
          },
          onStateChanged: (fn: typeof stateListener) => { stateListener = fn; return noop() },
          onCommand: noop,
          onSendCommand: noop,
          onSendRoomCommand: noop
        }
      }
    })

    client = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}`)
    let sawInitialSnapshot!: () => void
    const initialSnapshot = new Promise<void>((ok) => { sawInitialSnapshot = ok })
    let counting = false
    client.on('message', (raw) => {
      if (!counting) {
        sawInitialSnapshot()
        return
      }
      framesReceived++
      wsBytes += Buffer.byteLength(raw as Buffer)
    })
    await new Promise<void>((ok, fail) => {
      client!.once('open', ok)
      client!.once('error', fail)
    })
    await initialSnapshot

    patchClient = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}&caps=snapshot-patch-v1`)
    let sawPatchInitial!: () => void
    const patchInitial = new Promise<void>((ok) => { sawPatchInitial = ok })
    let patchCounting = false
    patchClient.on('message', (raw) => {
      if (!patchCounting) {
        sawPatchInitial()
        return
      }
      wsPatchBytes += Buffer.byteLength(raw as Buffer)
    })
    await new Promise<void>((ok, fail) => {
      patchClient!.once('open', ok)
      patchClient!.once('error', fail)
    })
    await patchInitial
    await new Promise((r) => setTimeout(r, 10))

    vi.useFakeTimers()
    stopBridge = startMobileSyncBridge()
    stateListener?.(server.getState())
    await vi.advanceTimersByTimeAsync(0)
    counting = true
    patchCounting = true

    const steps = 200
    const flushEvery = 4
    const replyText = Array.from({ length: 20 }, (_, i) => buildMarkdownBlock(i)).join('\n\n')
    const roomReplyText = Array.from({ length: 12 }, (_, i) => `@Agent 2 section ${i}\n\n${buildMarkdownBlock(i)}`).join('\n\n')

    for (let i = 1; i <= steps; i++) {
      const botSlice = replyText.slice(0, Math.ceil((replyText.length * i) / steps))
      const roomSlice = roomReplyText.slice(0, Math.ceil((roomReplyText.length * i) / steps))
      try {
        useBotStore.getState().applyMessageDelta('msg_live_stream', 'bot_0', 'acc_0', botSlice)
        for (const listener of adapterListeners) {
          listener({
            type: 'message_delta',
            accountId: 'acc_0',
            conversationId: 'bot_0',
            messageId: 'msg_live_stream',
            text: botSlice
          } as AdapterEvent)
        }
        useRooms.setState((s) => ({
          liveReplies: {
            ...s.liveReplies,
            room_0: { id: 'room_live_0', author: 'Agent 0', authorBotId: 'bot_0', text: roomSlice }
          }
        }))
        if (i % flushEvery === 0) {
          const beforeClone = ipcCloneMs
          const beforeMain = mainMs
          const start = performance.now()
          await vi.advanceTimersByTimeAsync(3_000)
          rendererMs += performance.now() - start - (ipcCloneMs - beforeClone) - (mainMs - beforeMain)
        } else {
          await vi.advanceTimersByTimeAsync(100)
        }
      } catch {
        errors++
      }
    }
    vi.useRealTimers()
    await new Promise((r) => setTimeout(r, 80))

    expect(errors).toBe(0)
    expect(framesReceived).toBeGreaterThan(200)
    expect(wsBytes).toBeGreaterThan(0)
    record('mobile_sync_renderer_15bots_5rooms_50pushes_ms', rendererMs, steps, errors, { pushes: steps / flushEvery })
    record('mobile_sync_ipc_clone_50pushes_ms', ipcCloneMs, steps, errors, { pushes: steps / flushEvery })
    record('mobile_sync_main_ws_15bots_5rooms_50pushes_ms', mainMs, steps, errors, { pushes: steps / flushEvery, framesReceived })
    record('mobile_sync_ipc_mib_50pushes', ipcBytes / (1024 * 1024), steps, errors, { ipcBytes })
    record('mobile_sync_ws_mib_50pushes', wsBytes / (1024 * 1024), steps, errors, { wsBytes, framesReceived })
    record('mobile_sync_ws_patch_mib_50pushes', wsPatchBytes / (1024 * 1024), steps, errors, { wsPatchBytes })
  } finally {
    stopBridge?.()
    client?.terminate()
    patchClient?.terminate()
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('bench: derives room tasks across 5 rooms (120 messages each) over 200 updates with fresh online-bot sets', () => {
  const ws = makeWorkspace(15, 40, 5, 120)
  const speaker = ws.rooms[0]!.members[0]!.name
  const steps = 200
  let errors = 0
  let totalTasks = 0
  const start = performance.now()
  try {
    for (let step = 0; step < steps; step++) {
      const onlineBotIds = new Set(ws.bots.map((b) => b.id))
      const room = ws.rooms[step % ws.rooms.length]!
      const extra: RoomMessage = {
        id: `extra_${step}`,
        author: speaker,
        authorBotId: room.members[0]!.botId,
        text: `@${room.members[1]!.name} update ${step}\n\n${buildMarkdownBlock(step)}`,
        createdAt: 1_761_000_000_000 + step
      }
      room.messages = [...room.messages, extra]
      for (const target of ws.rooms) {
        totalTasks += deriveRoomTasks(target, {
          speaker: target.id === room.id ? speaker : undefined,
          onlineBotIds
        }).tasks.length
      }
    }
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(totalTasks).toBeGreaterThan(0)
  record('room_tasks_derive_5rooms_200updates_ms', elapsed, steps * ws.rooms.length, errors, { rooms: ws.rooms.length, updates: steps })
})

it('bench: parses mention segments for 300 room messages (HighlightMentions render path)', () => {
  const ws = makeWorkspace(15, 20, 3, 100)
  const members = ws.rooms[0]!.members
  const sample = ws.rooms.flatMap((r) => r.messages)
  const passes = 3
  let errors = 0
  let segments = 0
  const start = performance.now()
  try {
    for (let p = 0; p < passes; p++) {
      for (const msg of sample) {
        segments += splitMentionSegments(msg.text, members).length
      }
    }
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(segments).toBeGreaterThan(0)
  record('room_mentions_highlight_300messages_ms', elapsed, sample.length * passes, errors, { messages: sample.length, passes })
})

it('bench: recomputes WorkspaceCanvas artifacts and NeedsYou selectors across 200 streaming deltas (15 bots, 5 rooms)', () => {
  const ws = makeWorkspace(15, 60, 5, 100)
  const selectArtifacts = memoizeWorkspaceSelector(collectArtifacts)
  const selectNeedsYou = memoizeWorkspaceSelector(collectNeedsYou)
  const replyText = Array.from({ length: 16 }, (_, i) => buildMarkdownBlock(i)).join('\n\n')
  const steps = 200
  let artifactMs = 0
  let needsYouMs = 0
  let errors = 0
  let artifactCount = 0
  let needsYouCount = 0
  let messages = ws.messages

  try {
    for (let step = 1; step <= steps; step++) {
      const slice = replyText.slice(0, Math.ceil((replyText.length * step) / steps))
      const bot0 = messages['bot_0']!
      const nextList = step === 1
        ? [...bot0, { id: 'canvas_live', botId: 'bot_0', accountId: 'acc_0', role: 'bot' as const, text: slice, createdAt: 1_762_000_000_000 }]
        : (() => {
            const copy = bot0.slice()
            copy[copy.length - 1] = { ...copy[copy.length - 1]!, text: slice }
            return copy
          })()
      messages = { ...messages, bot_0: nextList }

      const aStart = performance.now()
      artifactCount = selectArtifacts({ bots: ws.bots, messages, rooms: ws.rooms }).length
      artifactMs += performance.now() - aStart

      const nStart = performance.now()
      needsYouCount = selectNeedsYou({ bots: ws.bots, accounts: ws.accounts, messages, rooms: ws.rooms, roomErrors: {} }).length
      needsYouMs += performance.now() - nStart
    }
  } catch {
    errors++
  }
  expect(errors).toBe(0)
  expect(artifactCount).toBeGreaterThan(0)
  expect(needsYouCount).toBeGreaterThan(0)
  record('canvas_artifacts_15bots_5rooms_200deltas_ms', artifactMs, steps, errors, { deltas: steps, artifactCount })
  record('canvas_needs_you_15bots_5rooms_200deltas_ms', needsYouMs, steps, errors, { deltas: steps, needsYouCount })
})
