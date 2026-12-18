import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AntigravityAdapter } from '@adapters/antigravity/AntigravityAdapter'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { OrcaAdapter } from '@adapters/orca/OrcaAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener } from '@adapters/types'
import type { OrcaRpcRequest, OrcaRpcResponse } from '@shared/ipc'
import {
  applyMobileSnapshotPatch,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncStateView,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { startMobileSyncBridge } from './mobileSyncBridge'

let stop: (() => void) | undefined
let onAdapterEvent: AdapterListener
let onCommand: (command: MobileRelayCommand) => void
let onStateChanged: (status: MobileSyncStateView) => void
let onSendCommand: (command: MobileSendCommand) => MobileSendResult
let onSendRoomCommand: (command: MobileRoomSendCommand) => MobileSendResult
let onCreateRoomCommand: (command: MobileRoomCreateCommand) => MobileRoomCreateResult
const accountId = 'snapshot-account'
const approval = { id: 'approval', status: 'pending', title: 'Fixture approval' }
const otherApproval = { id: 'other', status: 'pending', title: 'Other approval' }
const snapshots = vi.fn<(snapshot: MobileWorkspaceSnapshotUpdate) => void>()
const publishEvent = vi.fn()
let adapter: HermesAdapter

const noClient: MobileSyncStateView = {
  running: true, port: 19472, hosts: [], primaryHost: null, hostName: '', fingerprint: '',
  pairUri: null, pairExpiresAtMs: null, includeDirectCredentials: false, devices: []
}
const connected: MobileSyncStateView = {
  ...noClient,
  devices: [{ deviceId: 'phone', deviceName: 'Phone', pairedAtMs: 1, lastSeenAtMs: 1, connected: true }]
}

beforeEach(() => {
  vi.useFakeTimers()
  snapshots.mockClear()
  publishEvent.mockClear()
  useBotStore.setState({
    accounts: { [accountId]: { id: accountId, platformId: 'hermes', status: 'online', handle: '', displayName: 'Fixture' } },
    groups: [{ id: 'group', name: 'Fixture group' }], collapsedGroups: {}
  })
  useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  const unsubscribe = () => undefined
  vi.stubGlobal('window', { electron: { mobileSync: {
    pushSnapshot: snapshots,
    pushEvent: publishEvent,
    getState: async () => connected,
    onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
    onSendCommand: (listener: typeof onSendCommand) => { onSendCommand = listener; return unsubscribe },
    onSendRoomCommand: (listener: typeof onSendRoomCommand) => { onSendRoomCommand = listener; return unsubscribe },
    onCreateRoomCommand: (listener: typeof onCreateRoomCommand) => { onCreateRoomCommand = listener; return unsubscribe },
    onCommand: (listener: typeof onCommand) => { onCommand = listener; return unsubscribe }
  } } })
  adapter = new HermesAdapter()
  vi.spyOn(adapterRegistry, 'list').mockReturnValue([adapter])
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  vi.spyOn(adapter, 'subscribe').mockImplementation((listener) => { onAdapterEvent = listener; return unsubscribe })
  stop = startMobileSyncBridge()
  onStateChanged(connected)
})

afterEach(() => {
  stop?.()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('mobile snapshots', () => {
  it('skips idle changes and answers explicit snapshot requests with the latest state', async () => {
    onStateChanged({ ...noClient, running: false })
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(4000)
    onStateChanged(noClient)
    onAdapterEvent({ type: 'approvals', accountId, pending: [approval] })
    await vi.advanceTimersByTimeAsync(4000)
    expect(snapshots).not.toHaveBeenCalled()
    expect(publishEvent).not.toHaveBeenCalled()

    onStateChanged({ ...noClient, running: false, snapshotRequestId: 'export' })
    expect(snapshots).toHaveBeenCalledOnce()
    expect(snapshots.mock.lastCall?.[0]).toMatchObject({
      snapshotRequestId: 'export', publishSnapshot: false,
      groups: [{ id: 'group', collapsed: true }], approvals: { [accountId]: [approval] }
    })

    onStateChanged(connected)
    onStateChanged({ ...connected, snapshotRequestId: 'join' })
    await vi.advanceTimersByTimeAsync(4000)
    expect(snapshots).toHaveBeenCalledTimes(2)
    expect(snapshots.mock.lastCall?.[0].snapshotRequestId).toBe('join')
    useBotStore.getState().toggleGroup('group')
    onStateChanged(noClient)
    await vi.advanceTimersByTimeAsync(4000)
    expect(snapshots).toHaveBeenCalledTimes(2)
  })

  it('acknowledges a queued send before building one coalesced snapshot', async () => {
    const command = { botId: 'bot', text: 'Hi', clientMessageId: 'mobile-id' }
    const queue = vi.spyOn(useBotStore.getState(), 'queueMobileMessage').mockImplementation(() => {
      useBotStore.getState().toggleGroup('group')
      return { ok: true, messageId: command.clientMessageId }
    })
    expect(onSendCommand(command)).toEqual({ ok: true, messageId: command.clientMessageId })
    expect(queue).toHaveBeenCalledOnce()
    expect(snapshots).not.toHaveBeenCalled()
    for (let i = 0; i < 10; i++) {
      onAdapterEvent({ type: 'status', accountId, status: i % 2 === 0 ? 'busy' : 'online' })
      useBotStore.getState().toggleGroup('group')
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(publishEvent).toHaveBeenCalledTimes(10)
    expect(snapshots).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
  })

  it('publishes collapse-only and approval-only changes, including a cleared approval list', async () => {
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].groups[0]?.collapsed).toBe(true)

    onAdapterEvent({ type: 'approvals', accountId, pending: [approval] })
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].approvals[accountId]).toMatchObject([approval])

    onAdapterEvent({ type: 'approvals', accountId, pending: [] })
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].approvals[accountId]).toEqual([])
  })

  it('does not clear other pending approvals when the list refresh fails after a decision', async () => {
    onAdapterEvent({ type: 'approvals', accountId, pending: [approval, otherApproval] })
    vi.spyOn(adapter, 'decideApproval').mockResolvedValue(undefined)
    vi.spyOn(adapter, 'listApprovals').mockRejectedValue(new Error('Fixture unavailable'))
    onCommand({ kind: 'decideApproval', accountId, platformId: 'hermes', approvalId: approval.id, decision: 'deny' })
    await vi.advanceTimersByTimeAsync(750)

    expect(snapshots.mock.lastCall?.[0].approvals[accountId]).toMatchObject([otherApproval])
  })

  it('resolves Muse workspace image paths into inline data URLs for paired mobile clients', async () => {
    stop?.()
    const previewWorkspaceFile = vi.fn().mockResolvedValue({
      path: 'workspace/assistant/dog.png',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      byteLength: 68
    })
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        muse: { previewWorkspaceFile },
        mobileSync: {
          pushSnapshot: snapshots,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onCommand: () => unsubscribe
        }
      }
    })
    useBotStore.setState({
      accounts: {
        acc_m1: { id: 'acc_m1', platformId: 'meta-muse', status: 'online', handle: '', displayName: 'Muse 1' }
      },
      bots: [
        {
          id: 'bot_m1',
          name: 'Muse 1',
          emoji: '🤖',
          description: '',
          platformId: 'meta-muse',
          groupId: 'group',
          accountIds: ['acc_m1'],
          activeAccountId: 'acc_m1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        }
      ],
      messages: {
        bot_m1: [
          {
            id: 'msg_1',
            botId: 'bot_m1',
            accountId: 'acc_m1',
            role: 'bot',
            text: '画好啦，一只小狗。',
            createdAt: 2,
            media: [{ kind: 'image', path: 'workspace/assistant/dog.png', name: 'dog.png' }]
          }
        ]
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged({ ...connected, snapshotRequestId: 'join' })
    await vi.advanceTimersByTimeAsync(750)
    expect(previewWorkspaceFile).toHaveBeenCalledWith('acc_m1', 'workspace/assistant/dog.png')
    const latestMedia = snapshots.mock.lastCall?.[0].messages['bot_m1']?.[0]?.media?.[0]
    expect(latestMedia?.kind).toBe('image')
    expect(latestMedia?.path).toMatch(/^data:image\/png;base64,/)
  })

  it('does not call Muse previewWorkspaceFile for Hark or other non-Muse account media', async () => {
    stop?.()
    const previewWorkspaceFile = vi.fn()
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        muse: { previewWorkspaceFile },
        mobileSync: {
          pushSnapshot: snapshots,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onCommand: () => unsubscribe
        }
      }
    })
    useBotStore.setState({
      accounts: {
        acc_hark_1: { id: 'acc_hark_1', platformId: 'hark', status: 'online', handle: '', displayName: 'Qoder-2x' }
      },
      bots: [
        {
          id: 'bot_hark_1',
          name: 'Qoder-2x',
          emoji: '🤖',
          description: '',
          platformId: 'hark',
          groupId: 'group',
          accountIds: ['acc_hark_1'],
          activeAccountId: 'acc_hark_1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        }
      ],
      messages: {
        bot_hark_1: [
          {
            id: 'msg_h1',
            botId: 'bot_hark_1',
            accountId: 'acc_hark_1',
            role: 'bot',
            text: 'Hark attachment',
            createdAt: 2,
            media: [{ kind: 'image', path: 'workspace/hark/chart.png', name: 'chart.png' }]
          }
        ]
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged({ ...connected, snapshotRequestId: 'join' })
    await vi.advanceTimersByTimeAsync(750)
    expect(previewWorkspaceFile).not.toHaveBeenCalled()
  })
})

describe('Orca mobile delivery', () => {
  it('routes mobile sends to OrcaAdapter and reflects async send failures as failed in the next snapshot', async () => {
    const { mobileSync } = (window as unknown as { electron: { mobileSync: unknown } }).electron
    const rpc = vi.fn(async (req: OrcaRpcRequest): Promise<OrcaRpcResponse> => {
      if (req.op === 'sendMessage') {
        return { ok: true, data: { messageId: 'orca-reply-1', sessionId: 'sess-1', replyText: 'pong', noReply: false } }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', {
      electron: {
        mobileSync,
        orca: {
          authStatus: vi.fn().mockResolvedValue({
            accountId: 'acc_orca', signedIn: true, botName: 'scout', displayName: 'scout', handle: 'scout @ local'
          }),
          clearAuth: vi.fn(),
          rpc,
          onEvent: () => () => undefined
        }
      }
    })
    const orcaAdapter = new OrcaAdapter()
    const sendMessage = vi.spyOn(orcaAdapter, 'sendMessage')
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([orcaAdapter])
    vi.spyOn(adapterRegistry, 'has').mockImplementation((id) => id === 'orca')
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'orca' ? orcaAdapter : undefined))
    useBotStore.setState({
      queueMobileMessage: useBotStore.getInitialState().queueMobileMessage,
      accounts: {
        acc_orca: { id: 'acc_orca', platformId: 'orca', status: 'online', handle: 'scout @ local', displayName: 'scout' }
      },
      bots: [
        {
          id: 'bot_orca', name: 'scout', emoji: '', description: '', platformId: 'orca', groupId: 'group',
          accountIds: ['acc_orca'], activeAccountId: 'acc_orca', memory: [], notes: '', createdAt: 1, unread: 0
        }
      ],
      messages: {},
      replyingTo: {}
    })

    expect(onSendCommand({ botId: 'bot_orca', text: 'ping', clientMessageId: 'mobile-orca-1' }))
      .toEqual({ ok: true, messageId: 'mobile-orca-1' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      userMessageId: 'mobile-orca-1',
      conversationId: 'bot_orca',
      accountId: 'acc_orca',
      text: 'ping'
    })
    await vi.advanceTimersByTimeAsync(750)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'sendMessage', botId: 'bot_orca', text: 'ping' }))
    expect(snapshots).toHaveBeenCalledOnce()
    expect(snapshots.mock.lastCall?.[0].messages['bot_orca']).toMatchObject([
      { id: 'mobile-orca-1', role: 'user', text: 'ping', delivery: 'sent' }
    ])

    expect(onSendCommand({
      botId: 'bot_orca',
      text: 'see attachment',
      clientMessageId: 'mobile-orca-2',
      attachments: [{ name: 'note.txt', mimeType: 'text/plain', dataUrl: 'data:text/plain;base64,aGk=', size: 2 }]
    })).toEqual({ ok: true, messageId: 'mobile-orca-2' })
    expect(sendMessage).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(useBotStore.getState().messages['bot_orca']?.[1]).toMatchObject({
      id: 'mobile-orca-2',
      delivery: 'failed',
      error: 'Orca CLI adapter does not support attachments yet'
    })
    expect(snapshots).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledTimes(2)
    const next = snapshots.mock.lastCall?.[0]
    expect(next?.bots.map((b) => b.id)).toEqual(['bot_orca'])
    expect(next?.messages['bot_orca']).toMatchObject([
      { id: 'mobile-orca-1', role: 'user', text: 'ping', delivery: 'sent' },
      {
        id: 'mobile-orca-2',
        role: 'user',
        text: 'see attachment',
        delivery: 'failed',
        error: 'Orca CLI adapter does not support attachments yet'
      }
    ])
  })
})

describe('mobile collaboration rooms sync', () => {
  function seedRoom() {
    useBotStore.setState({
      accounts: {
        acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_gem: { id: 'acc_gem', platformId: 'gemini', status: 'online', handle: '@gem', displayName: 'Gemini' },
        acc_orca: { id: 'acc_orca', platformId: 'orca', status: 'online', handle: 'Orcy @ local', displayName: 'Orcy' }
      },
      bots: [
        {
          id: 'bot_grok', name: 'Grok 研究员', emoji: '', description: '', platformId: 'grok', groupId: 'group',
          accountIds: ['acc_grok'], activeAccountId: 'acc_grok', memory: [], notes: '', createdAt: 1, unread: 0
        },
        {
          id: 'bot_gem', name: 'Gemini 审阅', emoji: '', description: '', platformId: 'gemini', groupId: 'group',
          accountIds: ['acc_gem'], activeAccountId: 'acc_gem', memory: [], notes: '', createdAt: 1, unread: 0
        },
        {
          id: 'bot_orca', name: 'Orcy', emoji: '', description: '', platformId: 'orca', groupId: 'group',
          accountIds: ['acc_orca'], activeAccountId: 'acc_orca', memory: [], notes: '', createdAt: 1, unread: 0
        }
      ]
    })
    useRooms.setState({
      rooms: [
        {
          id: 'room_1',
          title: '发布方案评审',
          pinned: true,
          coordinatorId: 'bot_grok',
          mode: 'auto',
          limit: 8,
          brief: '审阅发布方案',
          createdAt: 10,
          members: [
            { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok 研究员', cursor: 0 },
            { botId: 'bot_gem', accountId: 'acc_gem', platform: 'gemini', name: 'Gemini 审阅', cursor: 0 },
            { botId: 'bot_orca', accountId: 'acc_orca', platform: 'orca', name: 'Orcy', cursor: 0 }
          ],
          messages: [
            { id: 'm1', author: 'User', text: '@Grok 研究员 请检查发布清单', createdAt: 20 },
            { id: 'm2', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '[FINAL]\n清单已确认。', final: true, createdAt: 30 }
          ],
          finalId: 'm2'
        }
      ]
    })
  }

  it('publishes rooms, task progress, and omits unsupported member platform enums', async () => {
    seedRoom()
    onStateChanged({ ...connected, snapshotRequestId: 'rooms-snapshot' })
    const snap = snapshots.mock.lastCall?.[0]
    const room = snap?.rooms?.[0]
    expect(room).toMatchObject({
      id: 'room_1',
      title: '发布方案评审',
      pinned: true,
      coordinatorId: 'bot_grok',
      running: false,
      isFinal: true,
      goal: '@Grok 研究员 请检查发布清单'
    })
    // Orca syncs (the server strips it for clients without `orca-platform-v1`);
    // gemini remains desktop-only.
    expect(snap?.accounts && Object.keys(snap.accounts)).toEqual(['acc_grok', 'acc_orca'])
    expect(snap?.bots?.map((b: { id: string }) => b.id)).toEqual(['bot_grok', 'bot_orca'])
    expect(room?.members).toEqual([
      { botId: 'bot_grok', name: 'Grok 研究员', platformId: 'grok', role: 'coordinator', state: 'done' },
      { botId: 'bot_gem', name: 'Gemini 审阅', role: 'member', state: 'idle' },
      { botId: 'bot_orca', name: 'Orcy', platformId: 'orca', role: 'member', state: 'idle' }
    ])
    expect(room?.taskCounts).toMatchObject({ done: 1, total: 1 })
    expect(room?.messages).toHaveLength(2)

    useRooms.setState((s) => ({
      speakers: { ...s.speakers, room_1: 'Grok 研究员' },
      turnProgress: { ...s.turnProgress, room_1: { turn: 2, limit: 8 } },
      liveReplies: { ...s.liveReplies, room_1: { id: 'draft', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '正在检查…' } }
    }))
    await vi.advanceTimersByTimeAsync(750)
    const liveRoom = snapshots.mock.lastCall?.[0].rooms?.[0]
    expect(liveRoom).toMatchObject({
      running: true,
      speaker: 'Grok 研究员',
      turn: 2,
      turnLimit: 8,
      liveReply: { text: '正在检查…' }
    })
  })

  it('queues mobile room briefs idempotently and stops running rooms', async () => {
    seedRoom()
    expect(onSendRoomCommand({ roomId: 'missing', text: 'Hi', clientMessageId: 'mobile_room_0' }))
      .toEqual({ ok: false, status: 404, message: 'Room no longer exists on the desktop' })
    expect(onSendRoomCommand({ roomId: 'room_1', text: '   ', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: false, status: 400, message: 'Message text is required' })

    expect(onSendRoomCommand({ roomId: 'room_1', text: '@Grok 研究员 再核对一遍', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: true, messageId: 'mobile_room_1' })
    expect(useRooms.getState().rooms[0]?.messages.at(-1)).toMatchObject({
      id: 'mobile_room_1',
      author: 'User',
      text: '@Grok 研究员 再核对一遍'
    })
    expect(onSendRoomCommand({ roomId: 'room_1', text: '@Grok 研究员 再核对一遍', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: true, messageId: 'mobile_room_1' })
    expect(onSendRoomCommand({ roomId: 'room_1', text: 'Different text', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: false, status: 409, message: 'Message ID is already in use' })

    useRooms.setState((s) => ({ speakers: { ...s.speakers, room_1: 'Grok 研究员' } }))
    onCommand({ kind: 'stopRoom', roomId: 'room_1' })
    expect(useRooms.getState().speakers.room_1).toBeUndefined()
  })

  it('creates collaboration rooms from mobile commands, submits an optional goal, and rejects ineligible or offline bots', async () => {
    useBotStore.setState({
      accounts: {
        acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'busy', handle: '@muse', displayName: 'Muse' },
        acc_off: { id: 'acc_off', platformId: 'hark', status: 'offline', handle: '@hark', displayName: 'Hark' },
        acc_gem: { id: 'acc_gem', platformId: 'gemini', status: 'online', handle: '@gem', displayName: 'Gemini' },
        acc_gemweb: { id: 'acc_gemweb', platformId: 'gemini-web', status: 'online', handle: '@gemweb', displayName: 'Gemini Web' },
        acc_orca: { id: 'acc_orca', platformId: 'orca', status: 'online', handle: 'Orcy @ local', displayName: 'Orcy' }
      },
      bots: [
        { id: 'bot_grok', name: 'Grok 研究', emoji: '', description: '', platformId: 'grok', groupId: 'group', accountIds: ['acc_grok'], activeAccountId: 'acc_grok', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_muse', name: 'Muse 审阅', emoji: '', description: '', platformId: 'meta-muse', groupId: 'group', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_off', name: 'Hark 离线', emoji: '', description: '', platformId: 'hark', groupId: 'group', accountIds: ['acc_off'], activeAccountId: 'acc_off', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_gem', name: 'Gemini', emoji: '', description: '', platformId: 'gemini', groupId: 'group', accountIds: ['acc_gem'], activeAccountId: 'acc_gem', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_gemweb', name: 'Gemini Web', emoji: '', description: '', platformId: 'gemini-web', groupId: 'group', accountIds: ['acc_gemweb'], activeAccountId: 'acc_gemweb', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_orca', name: 'Orcy', emoji: '', description: '', platformId: 'orca', groupId: 'group', accountIds: ['acc_orca'], activeAccountId: 'acc_orca', memory: [], notes: '', createdAt: 1, unread: 0 }
      ]
    })
    onStateChanged({ ...connected, snapshotRequestId: 'base' })
    snapshots.mockClear()

    expect(onCreateRoomCommand({ memberIds: ['bot_grok'] }))
      .toMatchObject({ ok: false, status: 400, code: 'invalid_member_count' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_missing'] }))
      .toMatchObject({ ok: false, status: 404, code: 'unknown_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_orca'] }))
      .toMatchObject({ ok: false, status: 400, code: 'ineligible_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_gem'] }))
      .toMatchObject({ ok: false, status: 400, code: 'ineligible_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_gemweb'] }))
      .toMatchObject({ ok: false, status: 400, code: 'ineligible_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_off'] }))
      .toMatchObject({ ok: false, status: 409, code: 'bot_offline' })
    expect(useRooms.getState().rooms).toHaveLength(0)

    const created = onCreateRoomCommand({
      title: '  移动端新建评审  ',
      goal: '请审阅发布清单',
      memberIds: ['bot_grok', 'bot_muse'],
      mode: 'manual',
      turnLimit: 6,
      clientRequestId: 'ios_roomcreate_e2e'
    })
    expect(created).toMatchObject({
      ok: true,
      room: {
        title: '移动端新建评审',
        mode: 'manual',
        turnLimit: 6,
        goal: '请审阅发布清单'
      }
    })
    const roomId = created.ok ? created.roomId : ''
    const desktopRoom = useRooms.getState().rooms.find((r) => r.id === roomId)
    expect(desktopRoom).toBeDefined()
    expect(desktopRoom?.members.map((m) => m.botId)).toEqual(['bot_grok', 'bot_muse'])
    expect(desktopRoom?.limit).toBe(6)
    expect(desktopRoom?.messages[0]).toMatchObject({
      id: 'ios_roomcreate_e2e_brief',
      author: 'User',
      text: '请审阅发布清单'
    })
    expect(snapshots).toHaveBeenCalledOnce()
    expect(snapshots.mock.lastCall?.[0].rooms?.some((r) => r.id === roomId)).toBe(true)

    const duplicateRetry = onCreateRoomCommand({
      title: '移动端新建评审',
      goal: '请审阅发布清单',
      memberIds: ['bot_grok', 'bot_muse'],
      mode: 'manual',
      turnLimit: 6,
      clientRequestId: 'ios_roomcreate_e2e'
    })
    expect(duplicateRetry).toEqual({ ok: true, roomId })
    expect(useRooms.getState().rooms).toHaveLength(1)
    expect(onCreateRoomCommand({
      title: 'Changed',
      memberIds: ['bot_grok', 'bot_muse'],
      clientRequestId: 'ios_roomcreate_e2e'
    })).toMatchObject({ ok: false, status: 409, code: 'duplicate_request' })

    const unnamed = onCreateRoomCommand({ title: '   ', memberIds: ['bot_grok', 'bot_muse'] })
    expect(unnamed).toMatchObject({ ok: true, room: { title: 'Grok 研究 · Muse 审阅', mode: 'auto', turnLimit: 8 } })
    expect(useRooms.getState().rooms).toHaveLength(2)
  })

  it('sends dirty-section IPC patches after the base snapshot and skips no-op updates', async () => {
    stop?.()
    seedRoom()
    const patches = vi.fn<(patch: MobileWorkspaceSnapshotPatch) => void>()
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          pushSnapshot: snapshots,
          pushSnapshotPatch: patches,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onSendRoomCommand: () => unsubscribe,
          onCommand: () => unsubscribe
        }
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged(connected)
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
    expect(patches).not.toHaveBeenCalled()
    let serverState = snapshots.mock.lastCall![0] as MobileWorkspaceSnapshotUpdate
    expect(serverState.syncRevision).toBe(1)

    useRooms.setState((s) => ({
      liveReplies: { ...s.liveReplies, room_1: { id: 'draft', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '流式输出' } }
    }))
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
    expect(patches).toHaveBeenCalledOnce()
    const patch = patches.mock.lastCall![0]!
    expect(patch.baseRevision).toBe(1)
    expect(patch.revision).toBe(2)
    expect(patch.rooms?.upsert).toEqual([
      { id: 'room_1', running: true, liveReply: { id: 'draft', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '流式输出' } }
    ])
    serverState = applyMobileSnapshotPatch(serverState, patch)
    expect(serverState.rooms?.[0]?.liveReply?.text).toBe('流式输出')

    // Stopping an already-idle room updates wrapper maps but produces no semantic diff.
    onCommand({ kind: 'stopRoom', roomId: 'missing' })
    await vi.advanceTimersByTimeAsync(750)
    expect(patches).toHaveBeenCalledOnce()
    expect(snapshots).toHaveBeenCalledOnce()

    // Server restart clears its in-memory snapshot, forcing a fresh full base snapshot.
    onStateChanged({ ...connected, running: false })
    onStateChanged(connected)
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledTimes(2)
    expect(snapshots.mock.lastCall?.[0].syncRevision).toBe(3)
  })
})

describe('Antigravity adapter correlation', () => {
  it('ignores same-conversation events from another send and resumes after approval', async () => {
    type TurnEvent = import('../../../main/antigravity/antigravityProtocol').AntigravityTurnEvent
    let emit!: (event: TurnEvent) => void
    let messageId!: string
    const onAccepted = vi.fn()
    vi.stubGlobal('window', { electron: { antigravity: {
      onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
      sendMessage: async (request: { clientMessageId: string }) => {
        messageId = request.clientMessageId
        return { ok: true, cascadeId: 'cascade', messageId }
      },
      cancelRun: async () => undefined
    } } })
    const adapter = new AntigravityAdapter()
    const receive = vi.fn()
    adapter.onMessage(receive)
    const send = adapter.sendMessage({ accountId: 'account', conversationId: 'bot', text: 'Test', onAccepted })
    const activity = { type: 'activity' as const, accountId: 'account', activityCode: 'needs_approval', busy: false }
    const stream = { type: 'stream' as const, accountId: 'account', conversationId: 'bot', sessionId: 'cascade' }
    emit({ ...activity, messageId: 'other' })
    emit({ ...stream, messageId: 'other', text: 'Wrong reply', done: true })
    expect(adapter.getStatus('account')).toBe('busy')
    expect(receive).not.toHaveBeenCalled()

    emit({ ...activity, messageId })
    emit({ ...stream, messageId, text: 'Pending confirmation', done: false, waitingForApproval: true })
    expect((await send).sessionId).toBe('cascade')
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(adapter.getStatus('account')).toBe('attention')
    emit({ ...activity, messageId, activityCode: 'thinking', busy: true })
    emit({ ...stream, messageId, text: 'Resumed answer', done: true })
    expect(adapter.getStatus('account')).toBe('online')
    expect(receive.mock.calls.map(([event]) => event.text)).toEqual(['Pending confirmation', 'Resumed answer'])
  })
})
