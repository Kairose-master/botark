import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopNotificationClick, NotificationState, NotificationsRequest, NotificationsView } from '@shared/notifications'
import type { DispatchMcpBridge, DispatchMcpStateView } from '@shared/dispatchMcp'
import type { PeerRoomView as PeerSyncRoom, PeerSyncStateView } from '@shared/peerSync'
import { useRooms } from '@/rooms/roomStore'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'
import { notifyBotReply, startDesktopNotifications } from './desktopNotifications'

const originalLocale = usePrefsStore.getState().locale
const originalRooms = useRooms.getState()
const originalBots = useBotStore.getState().bots
const originalAccounts = useBotStore.getState().accounts
const originalSelected = useBotStore.getState().selectedBotId

function makeBot(id: string, name: string, unread = 0): Bot {
  return {
    id,
    name,
    emoji: '🤖',
    description: '',
    platformId: 'meta-muse',
    groupId: 'grp-1',
    accountIds: [],
    activeAccountId: '',
    memory: [],
    notes: '',
    createdAt: Date.now(),
    unread
  }
}

function notificationView(request: NotificationsRequest): NotificationsView {
  return {
    state: { supported: true, enabled: true, categories: { approvals: true, replies: true, rooms: true } },
    ...(request.op === 'send' || request.op === 'test' ? { sendResult: { shown: true } } : {})
  }
}

function makePeerSyncState(roomIds: readonly string[]): PeerSyncStateView {
  const rooms: PeerSyncRoom[] = roomIds.map((roomId) => ({
    roomId,
    title: roomId,
    epoch: 1,
    joinedEpoch: 1,
    role: 'admin',
    muted: false,
    archived: false,
    left: false,
    adminRevoked: false,
    conflict: null,
    members: [],
    bots: []
  }))
  return {
    running: true,
    disabledReason: null,
    port: 1,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [],
    transcripts: {},
    rooms,
    roomTranscripts: {},
    localBots: [],
    pendingBots: [],
    botApprovals: [],
    relay: { enabled: false, url: null, status: 'off', error: null }
  }
}

describe('desktop notification service', () => {
  const notificationRequests: NotificationsRequest[] = []
  const clickListeners = new Set<(payload: DesktopNotificationClick) => void>()
  const stateListeners = new Set<(state: NotificationState) => void>()
  let sendResults: Array<NotificationsView['sendResult'] | undefined> = []
  let dispatchDecisions: NonNullable<DispatchMcpStateView['decisions']> = []
  let dispatchListener: (() => void) | undefined
  let focusState: { visibilityState: string; focused: boolean }
  let unsubscribe: (() => void) | undefined

  beforeEach(() => {
    notificationRequests.length = 0
    clickListeners.clear()
    stateListeners.clear()
    sendResults = []
    dispatchListener = undefined
    focusState = { visibilityState: 'hidden', focused: false }
    usePrefsStore.setState({ locale: 'en' })
    useRooms.setState({ rooms: [], errors: {} })
    usePeerSelection.getState().clear()
    usePeerSyncState.setState({ state: null })
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
    useBotStore.setState({
      bots: [],
      accounts: {},
      selectedBotId: null,
      canvasOpen: false,
      canvasLens: 'overview',
      settingsOpen: false,
      webSessionOpen: false
    })

    dispatchDecisions = [
      {
        id: 'dispatch:1',
        tokenId: 'tok-1',
        tokenLabel: 'Claude Desktop',
        clientAddress: '127.0.0.1',
        tool: 'delegate_task',
        category: 'send',
        target: 'acc-1:agent-1',
        agentName: 'Research Bot',
        summary: 'Summarize the notes',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        status: 'pending'
      }
    ]
    const dispatchState = (): DispatchMcpStateView => ({
      config: {
        allowedTargets: [],
        confirmEachTask: true,
        categoryPolicies: { read: 'allow', send: 'ask', manage: 'deny', file: 'deny', credentials: 'deny', payment: 'deny' },
        hasToken: false,
        tokens: []
      },
      runtime: { running: false },
      decisions: dispatchDecisions
    })
    const dispatchMcp: Partial<DispatchMcpBridge> = {
      request: vi.fn(async (request: { op: string }) =>
        request.op === 'listPendingDecisions' ? dispatchState() : { ...dispatchState(), decisions: [] }
      ),
      onDecisionsChanged: (listener) => {
        dispatchListener = listener
        return () => {
          if (dispatchListener === listener) dispatchListener = undefined
        }
      }
    }
    const bridge = {
      notifications: {
        request: vi.fn(async (request: NotificationsRequest) => {
          notificationRequests.push(request)
          const view = notificationView(request)
          if (request.op === 'send' && sendResults.length > 0) {
            const next = sendResults.shift()
            return next ? { ...view, sendResult: next } : view
          }
          return view
        }),
        onClick: (listener: (payload: DesktopNotificationClick) => void) => {
          clickListeners.add(listener)
          return () => clickListeners.delete(listener)
        },
        onStateChanged: (listener: (state: NotificationState) => void) => {
          stateListeners.add(listener)
          return () => stateListeners.delete(listener)
        }
      },
      dispatchMcp,
      credentialVault: {
        request: vi.fn(async () => ({ decisions: [] })),
        onDecisionsChanged: () => () => {}
      }
    }
    vi.stubGlobal('window', { electron: bridge })
    vi.stubGlobal('document', {
      get visibilityState() {
        return focusState.visibilityState
      },
      hasFocus: () => focusState.focused
    })
  })

  afterEach(() => {
    unsubscribe?.()
    unsubscribe = undefined
    useRooms.setState({ rooms: originalRooms.rooms, errors: originalRooms.errors })
    usePeerSelection.getState().clear()
    usePeerSyncState.setState({ state: null })
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
    useBotStore.setState({
      bots: originalBots,
      accounts: originalAccounts,
      selectedBotId: originalSelected,
      canvasOpen: false,
      canvasLens: 'overview',
      settingsOpen: false,
      webSessionOpen: false
    })
    usePrefsStore.setState({ locale: originalLocale })
    vi.unstubAllGlobals()
  })

  it('notifies internal Decision Inbox approvals, room finals/errors, and bot replies', async () => {
    useRooms.setState({
      rooms: [
        { id: 'room-1', title: 'Launch room', members: [], messages: [], mode: 'auto', limit: 8, brief: '' }
      ],
      errors: {}
    })
    unsubscribe = startDesktopNotifications()
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'approval:dispatch:1')).toBe(true)
    })
    const dispatchNotice = notificationRequests.find((r) => r.op === 'send' && r.payload.key === 'approval:dispatch:1')
    expect(dispatchNotice).toMatchObject({
      op: 'send',
      payload: {
        category: 'approvals',
        kind: 'approval',
        title: 'Allow Claude Desktop to send a task to Research Bot?',
        decisionId: 'dispatch:1'
      }
    })

    useRooms.setState({
      rooms: [
        {
          id: 'room-1',
          title: 'Launch room',
          members: [],
          messages: [{ id: 'post-1', author: 'Muse', authorBotId: 'bot-1', text: '[FINAL]\nShip it', final: true }],
          mode: 'auto',
          limit: 8,
          brief: 'Launch',
          finalId: 'post-1'
        }
      ]
    })
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'room-final:room-1:post-1')).toBe(true)
    })
    expect(notificationRequests.find((r) => r.op === 'send' && r.payload.key === 'room-final:room-1:post-1')).toMatchObject({
      payload: { category: 'rooms', kind: 'room-final', title: 'Launch room', body: 'Ship it', roomId: 'room-1' }
    })

    useRooms.setState({ errors: { 'room-1': '@Muse 正忙或已断开连接' } })
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'send' && r.payload.kind === 'room-error')).toBe(true)
    })
    expect(notificationRequests.find((r) => r.op === 'send' && r.payload.kind === 'room-error')).toMatchObject({
      payload: { title: 'Launch room needs attention', body: '@Muse 正忙或已断开连接', roomId: 'room-1' }
    })

    const bot = makeBot('bot-1', 'Muse')
    notifyBotReply(bot, { id: 'msg-1', accountId: 'acc-1', text: 'All **done** here' })
    expect(notificationRequests.find((r) => r.op === 'send' && r.payload.key === 'reply:bot-1:msg-1')).toMatchObject({
      payload: { category: 'replies', kind: 'reply', title: 'Muse', body: 'All done here', botId: 'bot-1' }
    })
  })

  it('suppresses a reply while its chat is focused and routes notification clicks', async () => {
    useBotStore.setState({ bots: [makeBot('bot-1', 'Muse'), makeBot('bot-2', 'Hermes', 2)], selectedBotId: 'bot-1' })
    focusState = { visibilityState: 'visible', focused: true }
    unsubscribe = startDesktopNotifications()
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'setBadgeCount' && r.count === 2)).toBe(true)
    })

    notifyBotReply(makeBot('bot-1', 'Muse'), { id: 'msg-2', accountId: 'acc-1', text: 'Visible reply' })
    expect(notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'reply:bot-1:msg-2')).toBe(false)

    for (const listener of clickListeners) listener({ kind: 'reply', botId: 'bot-1' })
    expect(useBotStore.getState().selectedBotId).toBe('bot-1')
    for (const listener of clickListeners) listener({ kind: 'approval' })
    expect(useBotStore.getState().canvasOpen).toBe(true)
    usePeerSyncState.setState({ state: makePeerSyncState(['peer-room-1']) })
    for (const listener of clickListeners) {
      listener({ kind: 'approval', roomId: 'peer-room-1', decisionId: 'peersync:approval-1' })
    }
    expect(usePeerSelection.getState().selectedRoomId).toBe('peer-room-1')
    expect(useBotStore.getState().canvasOpen).toBe(false)
  })

  it('routes local credential approvals in a collaboration room to the Decision Inbox', () => {
    useRooms.setState({
      rooms: [
        { id: 'collab-room-1', title: 'Launch room', members: [], messages: [], mode: 'auto', limit: 8, brief: '' }
      ],
      errors: {}
    })
    unsubscribe = startDesktopNotifications()

    for (const listener of clickListeners) {
      listener({ kind: 'approval', roomId: 'collab-room-1', decisionId: 'credential:cred-1' })
    }
    expect(useBotStore.getState().canvasOpen).toBe(true)
    expect(usePeerSelection.getState().selectedRoomId).toBeNull()

    useBotStore.setState({ canvasOpen: false })
    usePeerSyncState.setState({ state: makePeerSyncState(['peer-room-1']) })
    for (const listener of clickListeners) {
      listener({ kind: 'approval', roomId: 'left-peer-room', decisionId: 'peersync:stale' })
    }
    expect(useBotStore.getState().canvasOpen).toBe(true)
    expect(usePeerSelection.getState().selectedRoomId).toBeNull()
  })

  it('routes non-approval room clicks to local collaboration rooms or known PeerSync rooms', () => {
    useRooms.setState({
      rooms: [
        { id: 'collab-room-1', title: 'Launch room', members: [], messages: [], mode: 'auto', limit: 8, brief: '' }
      ],
      errors: {}
    })
    usePeerSyncState.setState({ state: makePeerSyncState(['peer-room-1']) })
    unsubscribe = startDesktopNotifications()

    for (const listener of clickListeners) listener({ kind: 'room-final', roomId: 'collab-room-1' })
    expect(useBotStore.getState().selectedBotId).toBe('collab-room-1')
    expect(usePeerSelection.getState().selectedRoomId).toBeNull()

    useBotStore.setState({ canvasOpen: true, webSessionOpen: true, webSessionTargetUrl: 'https://example.test' })
    for (const listener of clickListeners) listener({ kind: 'reply', roomId: 'peer-room-1' })
    expect(usePeerSelection.getState().selectedRoomId).toBe('peer-room-1')
    expect(useBotStore.getState().selectedBotId).toBeNull()
    expect(useBotStore.getState().canvasOpen).toBe(false)
    expect(useBotStore.getState().webSessionOpen).toBe(false)
    expect(useBotStore.getState().webSessionTargetUrl).toBeNull()

    for (const listener of clickListeners) listener({ kind: 'reply', roomId: 'missing-room' })
    expect(usePeerSelection.getState().selectedRoomId).toBe('peer-room-1')
    expect(useBotStore.getState().selectedBotId).toBeNull()
  })

  it('retries rate-limited sends and only consumes renderer dedupe keys after shown or foreground-suppressed', async () => {
    const bot = makeBot('bot-rl', 'Muse')
    useBotStore.setState({ bots: [bot], selectedBotId: 'bot-rl' })
    sendResults = [{ shown: false, reason: 'rate-limited' }, { shown: true }]

    notifyBotReply(bot, { id: 'msg-rl', accountId: 'acc-1', text: 'Rate limited reply' })
    await vi.waitFor(() => {
      expect(
        notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'reply:bot-rl:msg-rl')
      ).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    notifyBotReply(bot, { id: 'msg-rl', accountId: 'acc-1', text: 'Rate limited reply' })
    await vi.waitFor(() => {
      expect(
        notificationRequests.filter((r) => r.op === 'send' && r.payload.key === 'reply:bot-rl:msg-rl')
      ).toHaveLength(2)
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    notifyBotReply(bot, { id: 'msg-rl', accountId: 'acc-1', text: 'Rate limited reply' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      notificationRequests.filter((r) => r.op === 'send' && r.payload.key === 'reply:bot-rl:msg-rl')
    ).toHaveLength(2)

    focusState = { visibilityState: 'visible', focused: true }
    notifyBotReply(bot, { id: 'msg-suppressed', accountId: 'acc-1', text: 'Visible reply' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'reply:bot-rl:msg-suppressed')
    ).toBe(false)
    focusState = { visibilityState: 'hidden', focused: false }
    notifyBotReply(bot, { id: 'msg-suppressed', accountId: 'acc-1', text: 'Visible reply' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'reply:bot-rl:msg-suppressed')
    ).toBe(false)
  })

  it('suppresses only visible targets: Decision Inbox overview lens and non-web-session chat', async () => {
    const bot = makeBot('bot-web', 'Muse')
    useBotStore.setState({ bots: [bot], selectedBotId: 'bot-web' })
    focusState = { visibilityState: 'visible', focused: true }
    unsubscribe = startDesktopNotifications()

    notifyBotReply(bot, { id: 'msg-visible', accountId: 'acc-1', text: 'Visible' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'reply:bot-web:msg-visible')
    ).toBe(false)

    useBotStore.setState({ webSessionOpen: true })
    notifyBotReply(bot, { id: 'msg-websession', accountId: 'acc-1', text: 'Web session reply' })
    await vi.waitFor(() => {
      expect(
        notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'reply:bot-web:msg-websession')
      ).toBe(true)
    })

    useBotStore.setState({ webSessionOpen: false, selectedBotId: null, canvasOpen: true, canvasLens: 'artifacts' })
    dispatchDecisions = [
      {
        ...dispatchDecisions[0]!,
        id: 'dispatch:artifacts',
        summary: 'Not visible on artifacts lens'
      }
    ]
    dispatchListener?.()
    await vi.waitFor(() => {
      expect(
        notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'approval:dispatch:artifacts')
      ).toBe(true)
    })

    useBotStore.setState({ canvasLens: 'overview' })
    dispatchDecisions = [
      {
        ...dispatchDecisions[0]!,
        id: 'dispatch:overview',
        summary: 'Visible in Decision Inbox'
      }
    ]
    dispatchListener?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      notificationRequests.some((r) => r.op === 'send' && r.payload.key === 'approval:dispatch:overview')
    ).toBe(false)
  })

  it('includes local collaboration room and PeerSync room unread counts in the app badge', async () => {
    useBotStore.setState({ bots: [makeBot('bot-badge', 'Muse', 2)] })
    useRooms.setState({
      rooms: [
        { id: 'local-1', title: 'Local', members: [], messages: [], mode: 'auto', limit: 8, brief: '', unread: 3 }
      ],
      errors: {}
    })
    const peerState = makePeerSyncState(['peer-room-1', 'peer-room-2'])
    usePeerSyncState.setState({
      state: {
        ...peerState,
        roomTranscripts: {
          'peer-room-1': [
            { id: 'p1', roomId: 'peer-room-1', epoch: 1, lamport: 1, from: 'p2', body: 'old', at: 40, direction: 'in' },
            { id: 'p2', roomId: 'peer-room-1', epoch: 1, lamport: 2, from: 'p2', body: 'new', at: 100, direction: 'in' },
            { id: 'p3', roomId: 'peer-room-1', epoch: 1, lamport: 3, from: 'me', body: 'mine', at: 110, direction: 'out' }
          ],
          'peer-room-2': [
            { id: 'p4', roomId: 'peer-room-2', epoch: 1, lamport: 1, from: 'p3', body: 'one', at: 120, direction: 'in' },
            { id: 'p5', roomId: 'peer-room-2', epoch: 1, lamport: 2, from: 'p3', body: 'two', at: 130, direction: 'in' }
          ]
        }
      }
    })
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: { 'peer-room-1': 50 }, appearance: {} })
    unsubscribe = startDesktopNotifications()
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'setBadgeCount' && r.count === 8)).toBe(true)
    })

    usePeerRoomPrefs.getState().markRead('peer-room-1', 100)
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'setBadgeCount' && r.count === 7)).toBe(true)
    })

    useRooms.setState({
      rooms: [
        { id: 'local-1', title: 'Local', members: [], messages: [], mode: 'auto', limit: 8, brief: '' }
      ]
    })
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'setBadgeCount' && r.count === 4)).toBe(true)
    })
  })

  it('recomputes the app badge when notifications are toggled and unread counts change', async () => {
    useBotStore.setState({ bots: [makeBot('bot-badge', 'Muse', 3)] })
    unsubscribe = startDesktopNotifications()
    await vi.waitFor(() => {
      expect(notificationRequests.some((r) => r.op === 'setBadgeCount' && r.count === 3)).toBe(true)
    })

    for (const listener of stateListeners) {
      listener({ supported: true, enabled: false, categories: { approvals: true, replies: true, rooms: true } })
    }
    await vi.waitFor(() => {
      const counts = notificationRequests.filter((r) => r.op === 'setBadgeCount').map((r) => r.count)
      expect(counts[counts.length - 1]).toBe(0)
    })

    for (const listener of stateListeners) {
      listener({ supported: true, enabled: true, categories: { approvals: true, replies: true, rooms: true } })
    }
    await vi.waitFor(() => {
      const counts = notificationRequests.filter((r) => r.op === 'setBadgeCount').map((r) => r.count)
      expect(counts[counts.length - 1]).toBe(3)
    })
  })
})
