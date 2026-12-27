import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness, MockNotification } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import type { ConnectionStatus, IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { adapterRegistry } from '@adapters/registry'
import { OUTBOX_CHANNEL, outboxQueueKey, type OutboxRequest, type OutboxStateView } from '@shared/outbox'
import type { MobileSyncStateView, MobileWorkspaceSnapshotUpdate } from '@shared/mobileSync'
import {
  notifyOutboxRendererUnavailable,
  registerOutboxIpc,
  resetOutboxForTests
} from '@main/outbox/outboxIpc'
import { registerNotificationsIpc, resetNotificationsForTests } from '@main/notifications/notificationsIpc'
import type { CollabRoom } from '@/rooms/model'
import { stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { startOutboxBridge } from '@/services/outboxBridge'
import { armBotWatch, startTurnWatch } from '@/services/turnWatch'
import { useBotStore } from '@/store/botStore'
import { sanitizePersisted } from '@/store/delivery'
import { useOutboxStore } from '@/store/outboxStore'
import { selectIsWatched, useWatchStore } from '@/store/watchStore'
import type { Bot, BotAccount } from '@/types'

function request(raw: OutboxRequest | unknown): Promise<OutboxStateView> {
  return electronHarness.invokeIpc<OutboxStateView>(OUTBOX_CHANNEL, raw)
}

function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('Timed out waiting for condition'))
      setTimeout(poll, 15)
    }
    poll()
  })
}

const alpha: Bot = {
  id: 'bot-alpha',
  name: 'Alpha',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-alpha'],
  activeAccountId: 'acc-alpha',
  activeSessionId: 'sess-alpha',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const beta: Bot = { ...alpha, id: 'bot-beta', name: 'Beta', accountIds: ['acc-beta'], activeAccountId: 'acc-beta' }

function account(id: string, status: ConnectionStatus): BotAccount {
  return { id, platformId: 'hermes', displayName: id, handle: id, status }
}

function mockAdapter(opts: {
  getStatus: (accountId: string) => ConnectionStatus
  sendMessage: (msg: OutgoingMessage, emit: (m: IncomingMessage) => void) => Promise<SendReceipt | void>
}) {
  const listeners = new Set<(m: IncomingMessage) => void>()
  const adapter = {
    id: 'hermes',
    name: 'Hermes',
    listAccounts: async () => [],
    getStatus: opts.getStatus,
    connect: async (accountId: string) => opts.getStatus(accountId),
    disconnect: async () => {},
    subscribe: () => () => {},
    onMessage: (cb: (m: IncomingMessage) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    sendMessage: vi.fn(async (msg: OutgoingMessage): Promise<SendReceipt> => {
      const emit = (m: IncomingMessage) => {
        for (const listener of [...listeners]) listener(m)
      }
      const receipt = await opts.sendMessage(msg, emit)
      return receipt ?? { messageId: msg.userMessageId ?? 'rcpt', acceptedAt: Date.now(), sessionId: msg.sessionId }
    })
  } as unknown as PlatformAdapter
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  return adapter
}

describe('E2E: queued follow-ups / mailbox & one-shot watch (#244)', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalMessages = useBotStore.getState().messages
  const originalRooms = useRooms.getState().rooms
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let stopOutbox: (() => void) | undefined
  let stopWatch: (() => void) | undefined
  let stopMobile: (() => void) | undefined
  let alphaStatus: ConnectionStatus
  let betaStatus: ConnectionStatus

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetOutboxForTests()
    resetNotificationsForTests()
    registerNotificationsIpc(() => win as unknown as Electron.BrowserWindow)
    registerOutboxIpc(() => win as unknown as Electron.BrowserWindow)

    alphaStatus = 'online'
    betaStatus = 'online'
    useBotStore.setState({
      bots: [alpha, beta],
      accounts: { 'acc-alpha': account('acc-alpha', 'online'), 'acc-beta': account('acc-beta', 'online') },
      messages: {},
      typing: {},
      activity: {},
      replyingTo: {}
    })
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
    useOutboxStore.setState({ available: true, hydrated: false, queues: {}, forceSendIds: new Set<string>(), error: null })
    useWatchStore.setState({ watches: {} })

    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => false })
  })

  afterEach(() => {
    stopOutbox?.()
    stopWatch?.()
    stopMobile?.()
    stopOutbox = undefined
    stopWatch = undefined
    stopMobile = undefined
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    resetOutboxForTests()
    resetNotificationsForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts, messages: originalMessages, typing: {}, activity: {} })
    useRooms.setState({ rooms: originalRooms })
  })

  it('persists 0600 outbox over IPC, waits while offline, and auto-delivers on reconnect-to-idle', async () => {
    alphaStatus = 'offline'
    useBotStore.setState({ accounts: { ...useBotStore.getState().accounts, 'acc-alpha': account('acc-alpha', 'offline') } })
    const adapter = mockAdapter({
      getStatus: () => alphaStatus,
      sendMessage: async ({ onAccepted }) => {
        onAccepted?.('sess-alpha')
      }
    })

    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)

    const key = outboxQueueKey({ kind: 'bot', botId: alpha.id, accountId: 'acc-alpha' })
    await useOutboxStore.getState().enqueue({
      id: 'out_e2e_1',
      target: { kind: 'bot', botId: alpha.id, accountId: 'acc-alpha', sessionId: 'sess-alpha' },
      text: 'Queued while offline',
      attachments: [{ id: 'a1', name: 'notes.txt', size: 5, mimeType: 'text/plain', dataBase64: 'aGVsbG8=' }]
    })

    const filePath = join(electronHarness.userDataDir, 'outbox.json')
    if (process.platform !== 'win32') expect(statSync(filePath).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(filePath, 'utf8')).queues[0].items[0].id).toBe('out_e2e_1')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(adapter.sendMessage).not.toHaveBeenCalled()

    // Reconnect to idle -> auto-advance head-of-queue.
    alphaStatus = 'online'
    useBotStore.setState((s) => ({ accounts: { ...s.accounts, 'acc-alpha': account('acc-alpha', 'online') } }))
    await waitFor(() => !useOutboxStore.getState().queues[key])

    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(useBotStore.getState().messages[alpha.id]?.[0]?.text).toBe('Queued while offline')
    expect(JSON.parse(readFileSync(filePath, 'utf8')).queues).toEqual([])
  })

  it('never double-sends an accepted in-flight item across reloads and pauses unacknowledged sends', async () => {
    const sentTexts: string[] = []
    const adapter = mockAdapter({
      getStatus: () => 'online',
      sendMessage: async ({ onAccepted, text }) => {
        sentTexts.push(text)
        if (text === 'Second') return
        if (text === 'Accepted then reload') onAccepted?.('sess-alpha')
        // Simulate a renderer that goes away before the send promise settles.
        return new Promise<SendReceipt>(() => {})
      }
    })
    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)

    const target = { kind: 'bot' as const, botId: alpha.id, accountId: 'acc-alpha', sessionId: 'sess-alpha' }
    const key = outboxQueueKey(target)
    await useOutboxStore.getState().enqueue({ id: 'out_inflight', target, text: 'Accepted then reload' })
    await useOutboxStore.getState().enqueue({ id: 'out_tail', target, text: 'Second' })
    await waitFor(() => useOutboxStore.getState().queues[key]?.items[0]?.acknowledged === true)

    // Renderer reloads while the first reply is still streaming after ACK; old context never settles.
    stopOutbox()
    stopOutbox = undefined
    notifyOutboxRendererUnavailable()
    useBotStore.setState((s) => sanitizePersisted(s))
    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)
    await waitFor(() => !useOutboxStore.getState().queues[key])

    expect(sentTexts).toEqual(['Accepted then reload', 'Second'])

    // Now claim an item that has NOT been ACKed yet and reload: must recover to paused (never auto-retry).
    await useOutboxStore.getState().enqueue({ id: 'out_unacked', target, text: 'Unacked send' })
    await waitFor(() => sentTexts.includes('Unacked send'))
    stopOutbox()
    stopOutbox = undefined
    notifyOutboxRendererUnavailable()
    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)
    await new Promise((resolve) => setTimeout(resolve, 40))

    expect(sentTexts.filter((t) => t === 'Unacked send')).toHaveLength(1)
    expect(useOutboxStore.getState().queues[key]?.paused?.reason).toBe('interrupted')
    expect(adapter.sendMessage).toBeDefined()
  })

  it('enqueues room handoffs to busy members over IPC, pauses on stopRoom, and delivers FIFO when idle', async () => {
    const room: CollabRoom = {
      id: 'room-e2e',
      title: 'E2E Room',
      brief: '',
      members: [
        { botId: alpha.id, name: 'Alpha', accountId: 'acc-alpha', platform: 'hermes', cursor: 0 },
        { botId: beta.id, name: 'Beta', accountId: 'acc-beta', platform: 'hermes', cursor: 0 }
      ],
      mode: 'auto',
      limit: 4,
      messages: []
    }
    useRooms.setState({ rooms: [room] })
    betaStatus = 'offline'
    useBotStore.setState((s) => ({ accounts: { ...s.accounts, 'acc-beta': account('acc-beta', 'offline') } }))

    const adapter = mockAdapter({
      getStatus: (acc) => (acc === 'acc-beta' ? betaStatus : alphaStatus),
      sendMessage: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          id: `reply_${msg.accountId}_${Date.now()}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc-alpha' ? '[HANDOFF] ["bot-beta"]\nPlease review' : '[FINAL]\nReviewed',
          createdAt: Date.now()
        })
      }
    })

    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)

    await submitBrief(room.id, '@Alpha start review')
    const roomKey = `room:${room.id}:bot-beta`
    await waitFor(() => useOutboxStore.getState().queues[roomKey]?.items.length === 1)
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)

    // Stop the room while Beta is offline -> queue must pause and never fire paid turns.
    stopRoom(room.id)
    await waitFor(() => useOutboxStore.getState().queues[roomKey]?.paused?.reason === 'room-stopped')
    betaStatus = 'online'
    useBotStore.setState((s) => ({ accounts: { ...s.accounts, 'acc-beta': account('acc-beta', 'online') } }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)

    // Manual Resume delivers head-of-queue once Beta is idle & online.
    await useOutboxStore.getState().resume(roomKey)
    await waitFor(() => !useOutboxStore.getState().queues[roomKey])
    expect(adapter.sendMessage).toHaveBeenCalledTimes(2)
    expect(useRooms.getState().rooms[0]?.messages.at(-1)).toMatchObject({ author: 'Beta', final: true })
  })

  it('fires a one-shot DesktopNotificationCenter watch toast and keeps mobile snapshots byte-identical', async () => {
    mockAdapter({ getStatus: () => 'online', sendMessage: async () => {} })
    useBotStore.setState({
      typing: { [alpha.id]: true },
      messages: {
        [alpha.id]: [
          { id: 'u1', botId: alpha.id, accountId: 'acc-alpha', role: 'user', text: 'Run long task', createdAt: 1, delivery: 'accepted' }
        ]
      }
    })

    const connected: MobileSyncStateView = {
      running: true, port: 19472, hosts: [], primaryHost: null, hostName: '', fingerprint: '',
      pairUri: null, pairExpiresAtMs: null, includeDirectCredentials: false,
      bindMode: 'all', tailscaleDetected: false, recommendTailscaleBind: false,
      devices: [{ deviceId: 'phone', deviceName: 'Phone', pairedAtMs: 1, lastSeenAtMs: 1, connected: true }]
    }
    const snapshots: MobileWorkspaceSnapshotUpdate[] = []
    let onStateChanged: ((s: MobileSyncStateView) => void) | undefined
    vi.stubGlobal('window', {
      electron: electronHarness.buildRendererBridge({
        mobileSync: {
          getState: async () => connected,
          onStateChanged: (cb: typeof onStateChanged) => { onStateChanged = cb; return () => {} },
          onSendCommand: () => () => {},
          onSendRoomCommand: () => () => {},
          onCommand: () => () => {},
          pushSnapshot: (snap: MobileWorkspaceSnapshotUpdate) => { snapshots.push(snap) },
          pushEvent: () => {}
        }
      })
    })
    stopMobile = startMobileSyncBridge()
    onStateChanged?.({ ...connected, snapshotRequestId: 'before-outbox' })
    await waitFor(() => snapshots.some((s) => s.snapshotRequestId === 'before-outbox'))
    const stripRequestId = (snap: MobileWorkspaceSnapshotUpdate) => {
      const { updatedAtMs: _ts, syncRevision: _rev, snapshotRequestId: _req, ...payload } = snap
      return JSON.stringify(payload)
    }
    const baselineJson = stripRequestId(snapshots.find((s) => s.snapshotRequestId === 'before-outbox')!)

    stopWatch = startTurnWatch()
    armBotWatch(alpha)
    await request({
      op: 'enqueue',
      draft: { id: 'out_mobile_check', target: { kind: 'bot', botId: alpha.id, accountId: 'acc-alpha' }, text: 'Queued' }
    })
    await request({ op: 'pause', key: 'bot:bot-alpha:acc-alpha', reason: 'manual' })

    onStateChanged?.({ ...connected, snapshotRequestId: 'after-outbox' })
    await waitFor(() => snapshots.some((s) => s.snapshotRequestId === 'after-outbox'))
    const afterOutboxJson = stripRequestId(snapshots.find((s) => s.snapshotRequestId === 'after-outbox')!)
    expect(afterOutboxJson).toBe(baselineJson)
    expect(afterOutboxJson).not.toContain('outbox')
    expect(afterOutboxJson).not.toContain('Queued')

    useBotStore.setState((s) => ({
      typing: {},
      messages: {
        ...s.messages,
        [alpha.id]: [
          ...(s.messages[alpha.id] ?? []),
          { id: 'b1', botId: alpha.id, accountId: 'acc-alpha', role: 'bot', text: 'Finished with sk-proj-Secret123456', createdAt: 2 }
        ]
      }
    }))

    await waitFor(() => MockNotification.instances.length === 1)
    expect(selectIsWatched(`bot:${alpha.id}`)(useWatchStore.getState())).toBe(false)
    expect(MockNotification.instances[0]!.shown).toBe(true)
    expect(MockNotification.instances[0]!.options.body).toContain('Finished with')
    expect(MockNotification.instances[0]!.options.body).not.toContain('sk-proj-Secret123456')
  })

  it('hardens prototype-key ids and conversation gating over real main IPC', async () => {
    const adapter = mockAdapter({ getStatus: () => 'online', sendMessage: async ({ onAccepted }) => { onAccepted?.('sess-alpha') } })
    useBotStore.setState({ typing: { [alpha.id]: true } })
    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)

    // 'toString' must not read Object.prototype.toString as a forced Send now.
    await request({
      op: 'enqueue',
      draft: {
        id: 'toString',
        target: { kind: 'bot', botId: alpha.id, accountId: 'acc-alpha', sessionId: 'sess-alpha' },
        text: 'Must wait for idle'
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(adapter.sendMessage).not.toHaveBeenCalled()

    // Switching to a New Chat (activeSessionId undefined) must hold sess-alpha's queued item even when idle.
    useBotStore.setState((s) => ({
      typing: {},
      bots: s.bots.map((b) => (b.id === alpha.id ? { ...b, activeSessionId: undefined } : b))
    }))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(adapter.sendMessage).not.toHaveBeenCalled()

    // Switching back to sess-alpha releases head-of-queue normally.
    useBotStore.setState((s) => ({
      bots: s.bots.map((b) => (b.id === alpha.id ? { ...b, activeSessionId: 'sess-alpha' } : b))
    }))
    await waitFor(() => !useOutboxStore.getState().queues['bot:bot-alpha:acc-alpha'])
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)

    // rebindSession IPC updates unallocated draft items atomically in outbox.json.
    await request({
      op: 'enqueue',
      draft: { id: 'out_draft_ipc', target: { kind: 'bot', botId: alpha.id, accountId: 'acc-alpha' }, text: 'Draft item', draftEpoch: 3 }
    })
    useBotStore.setState((s) => ({
      bots: s.bots.map((b) => (b.id === alpha.id ? { ...b, activeSessionId: undefined } : b))
    }))
    await request({ op: 'rebindSession', key: 'bot:bot-alpha:acc-alpha', ids: ['out_draft_ipc'], sessionId: 'sess-rebound' })
    const disk = JSON.parse(readFileSync(join(electronHarness.userDataDir, 'outbox.json'), 'utf8'))
    expect(disk.queues[0].items[0].target.sessionId).toBe('sess-rebound')
    expect(disk.queues[0].items[0].draftEpoch).toBe(3)
  })
})
