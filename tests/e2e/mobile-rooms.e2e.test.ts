import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener, OutgoingMessage, PlatformAdapter } from '@adapters/types'
import { parsePairingUri, type MobileRelayCommand, type MobileRoomCreateCommand, type MobileRoomCreateResult, type MobileRoomSendCommand, type MobileSendCommand, type MobileWorkspaceSnapshot } from '@shared/mobileSync'
import { MobileSyncServer } from '@main/mobileSync/mobileSyncServer'
import { addRoom, roomRunFinished, useRooms } from '@/rooms/roomStore'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'

function createMockAgent(
  id: PlatformAdapter['id'],
  name: string,
  replyFor: (message: OutgoingMessage) => string,
  latencyMs = 10
): PlatformAdapter & { prompts: string[] } {
  const listeners = new Set<AdapterListener>()
  const prompts: string[] = []
  return {
    id,
    name,
    prompts,
    listAccounts: async () => [],
    connect: async () => 'online',
    disconnect: async () => {},
    getStatus: () => 'online',
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onMessage: (listener) => {
      const wrapped: AdapterListener = (ev) => { if (ev.type === 'message') listener(ev.message) }
      listeners.add(wrapped)
      return () => listeners.delete(wrapped)
    },
    sendMessage: async (message) => {
      prompts.push(message.text)
      message.onAccepted?.()
      const text = replyFor(message)
      const seq = prompts.length
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          for (const listener of listeners) {
            listener({
              type: 'message',
              message: {
                id: `${id}_reply_${seq}`,
                conversationId: message.conversationId,
                accountId: message.accountId,
                text,
                createdAt: Date.now()
              }
            })
          }
          resolve()
        }, latencyMs)
      })
      return { messageId: `${id}_sent_${seq}`, acceptedAt: Date.now(), sessionId: `${id}_session` }
    }
  }
}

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
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

describe('Mobile collaboration rooms continuation (Issue #110)', () => {
  let stopBridge: (() => void) | undefined
  let server: MobileSyncServer | undefined

  beforeEach(() => {
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, groups: [{ id: 'g1', name: 'Workspace' }] })
  })

  afterEach(async () => {
    stopBridge?.()
    stopBridge = undefined
    await server?.stop()
    server = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('syncs an existing desktop room to a paired phone, dispatches @mentions, and streams progress back', async () => {
    const grok = createMockAgent('grok', 'Grok', () => '@Dot 审稿 请复核这份发布方案的风险点')
    const dot = createMockAgent('dot', 'Dot', () => '[FINAL]\n已复核：方案整体可行，建议补充回滚步骤。', 850)
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([grok, dot])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'grok' ? grok : id === 'dot' ? dot : undefined))

    const bots = [makeBot('bot_grok', 'grok', 'Grok 研究'), makeBot('bot_dot', 'dot', 'Dot 审稿')]
    useBotStore.setState({
      bots,
      accounts: {
        acc_bot_grok: { id: 'acc_bot_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_bot_dot: { id: 'acc_bot_dot', platformId: 'dot', status: 'online', handle: '@dot', displayName: 'Dot' }
      }
    })
    const room = addRoom('发布方案互审', bots.map((b) => b.id), 'manual', 6)

    let stateListener: ((state: import('@shared/mobileSync').MobileSyncStateView) => void) | undefined
    let commandListener: ((cmd: MobileRelayCommand) => void) | undefined
    let sendListener: ((cmd: MobileSendCommand) => import('@shared/mobileSync').MobileSendResult) | undefined
    let roomSendListener: ((cmd: MobileRoomSendCommand) => import('@shared/mobileSync').MobileSendResult) | undefined

    server = new MobileSyncServer({
      defaultPort: 0,
      onCommand: (cmd) => commandListener?.(cmd),
      onSendMessage: async (cmd) => sendListener?.(cmd) ?? { ok: false, status: 503, message: 'no renderer' },
      onSendRoomMessage: async (cmd) => roomSendListener?.(cmd) ?? { ok: false, status: 503, message: 'no renderer' },
      refreshSnapshot: async () => {
        stateListener?.({ ...server!.getState(), snapshotRequestId: 'refresh' })
      },
      onStateChange: (st) => stateListener?.(st)
    })

    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          getState: async () => server!.getState(),
          pushSnapshot: (snap: MobileWorkspaceSnapshot) => server!.updateSnapshot(snap),
          pushEvent: (ev: import('@shared/mobileSync').MobileBridgeLiveEvent) => server!.broadcastLiveEvent(ev),
          onStateChanged: (cb: typeof stateListener) => { stateListener = cb; return () => { stateListener = undefined } },
          onCommand: (cb: typeof commandListener) => { commandListener = cb; return () => { commandListener = undefined } },
          onSendCommand: (cb: typeof sendListener) => { sendListener = cb; return () => { sendListener = undefined } },
          onSendRoomCommand: (cb: typeof roomSendListener) => { roomSendListener = cb; return () => { roomSendListener = undefined } }
        }
      }
    })

    stopBridge = startMobileSyncBridge()
    const started = await server.start()
    stateListener?.(server.getState())
    const pair = parsePairingUri(started.pairUri!)!
    const base = `http://127.0.0.1:${started.port}`

    const pairRes = await fetch(`${base}/api/mobile/v1/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairToken: pair.token, deviceName: 'Test iPhone', deviceModel: 'iPhone' })
    })
    expect(pairRes.status).toBe(200)
    const paired = (await pairRes.json()) as { deviceToken: string; snapshot: MobileWorkspaceSnapshot }
    expect(paired.snapshot.rooms?.[0]).toMatchObject({
      id: room.id,
      title: '发布方案互审',
      mode: 'manual',
      members: [
        { botId: 'bot_grok', name: 'Grok 研究', platformId: 'grok' },
        { botId: 'bot_dot', name: 'Dot 审稿', platformId: 'dot' }
      ]
    })

    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}`)
    const snapshots: MobileWorkspaceSnapshot[] = []
    let sawRunningTurn = false
    try {
      await new Promise<void>((resolve, reject) => {
        let sentBrief = false
        const watchdog = setTimeout(() => reject(new Error('Timed out waiting for final room snapshot over WebSocket')), 8_000)
        ws.once('error', (e) => { clearTimeout(watchdog); reject(e) })
        ws.on('message', (raw) => {
          const env = JSON.parse(String(raw)) as { type: string; snapshot?: MobileWorkspaceSnapshot }
          if (env.type !== 'snapshot' || !env.snapshot) return
          snapshots.push(env.snapshot)
          if (env.snapshot.rooms?.[0]?.running) sawRunningTurn = true
          if (env.snapshot.rooms?.[0]?.isFinal) {
            clearTimeout(watchdog)
            resolve()
            return
          }
          if (!sentBrief) {
            sentBrief = true
            void fetch(`${base}/api/mobile/v1/rooms/${encodeURIComponent(room.id)}/send`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paired.deviceToken}` },
              body: JSON.stringify({ text: '@Grok 研究 请和 @Dot 审稿 一起检查发布方案', clientMessageId: 'ios_room_e2e_1' })
            }).then(async (res) => {
              if (res.status !== 200) reject(new Error(`Room send failed with HTTP ${res.status}`))
            }, reject)
          }
        })
      })
      await roomRunFinished(room.id)

      const finalRoom = snapshots.at(-1)?.rooms?.[0]
      expect(sawRunningTurn).toBe(true)
      expect(finalRoom?.isFinal).toBe(true)
      expect(finalRoom?.running).toBe(false)
      expect(finalRoom?.messages.map((m) => [m.author, m.text])).toEqual([
        ['User', '@Grok 研究 请和 @Dot 审稿 一起检查发布方案'],
        ['Grok 研究', '@Dot 审稿 请复核这份发布方案的风险点'],
        ['Dot 审稿', '[FINAL]\n已复核：方案整体可行，建议补充回滚步骤。']
      ])
      expect(finalRoom?.taskCounts.done).toBe(2)
      expect(grok.prompts[0]).toContain('Collaboration room: 发布方案互审')
      expect(dot.prompts[0]).toContain('[Grok 研究] @Dot 审稿 请复核这份发布方案的风险点')

      // Seamless continuation on desktop: the desktop store holds the exact same room and messages.
      const desktopRoom = useRooms.getState().rooms.find((r) => r.id === room.id)
      expect(desktopRoom?.messages).toHaveLength(3)
      expect(desktopRoom?.finalId).toBe(finalRoom?.messages.at(-1)?.id)
    } finally {
      ws.terminate()
    }
  })

  it('creates a room from the phone with an initial goal and streams the full collaboration to [FINAL]', async () => {
    const grok = createMockAgent('grok', 'Grok', () => '@Muse 审阅 请补充边界条件')
    const muse = createMockAgent('meta-muse', 'Muse', () => '[FINAL]\n方案已互审通过。', 30)
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([grok, muse])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'grok' ? grok : id === 'meta-muse' ? muse : undefined))

    const bots = [makeBot('bot_grok', 'grok', 'Grok 研究'), makeBot('bot_muse', 'meta-muse', 'Muse 审阅')]
    useBotStore.setState({
      bots,
      accounts: {
        acc_bot_grok: { id: 'acc_bot_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_bot_muse: { id: 'acc_bot_muse', platformId: 'meta-muse', status: 'online', handle: '@muse', displayName: 'Muse' }
      }
    })

    let stateListener: ((state: import('@shared/mobileSync').MobileSyncStateView) => void) | undefined
    let createRoomListener: ((cmd: MobileRoomCreateCommand) => MobileRoomCreateResult) | undefined

    server = new MobileSyncServer({
      defaultPort: 0,
      onCreateRoom: async (cmd) => createRoomListener?.(cmd) ?? { ok: false, status: 503, code: 'unavailable', message: 'no renderer' },
      refreshSnapshot: async () => {
        stateListener?.({ ...server!.getState(), snapshotRequestId: 'refresh' })
      },
      onStateChange: (st) => stateListener?.(st)
    })

    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          getState: async () => server!.getState(),
          pushSnapshot: (snap: MobileWorkspaceSnapshot) => server!.updateSnapshot(snap),
          pushEvent: (ev: import('@shared/mobileSync').MobileBridgeLiveEvent) => server!.broadcastLiveEvent(ev),
          onStateChanged: (cb: typeof stateListener) => { stateListener = cb; return () => { stateListener = undefined } },
          onCommand: () => () => undefined,
          onSendCommand: () => () => undefined,
          onSendRoomCommand: () => () => undefined,
          onCreateRoomCommand: (cb: typeof createRoomListener) => { createRoomListener = cb; return () => { createRoomListener = undefined } }
        }
      }
    })

    stopBridge = startMobileSyncBridge()
    const started = await server.start()
    stateListener?.(server.getState())
    const pair = parsePairingUri(started.pairUri!)!
    const base = `http://127.0.0.1:${started.port}`

    const pairRes = await fetch(`${base}/api/mobile/v1/pair?caps=orca-platform-v1,room-create-v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairToken: pair.token, deviceName: 'Test Android', deviceModel: 'Android' })
    })
    expect(pairRes.status).toBe(200)
    const paired = (await pairRes.json()) as { deviceToken: string; capabilities?: string[] }
    expect(paired.capabilities).toEqual(['room-create-v1'])

    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}&caps=orca-platform-v1,room-create-v1`)
    const snapshots: MobileWorkspaceSnapshot[] = []
    try {
      const roomId = await new Promise<string>((resolve, reject) => {
        let sentCreate = false
        const watchdog = setTimeout(() => reject(new Error('Timed out waiting for created room over WebSocket')), 8_000)
        ws.once('error', (e) => { clearTimeout(watchdog); reject(e) })
        ws.on('message', (raw) => {
          const env = JSON.parse(String(raw)) as { type: string; snapshot?: MobileWorkspaceSnapshot; capabilities?: string[] }
          if (env.type !== 'snapshot' || !env.snapshot) return
          expect(env.capabilities).toEqual(['room-create-v1'])
          snapshots.push(env.snapshot)
          if (!sentCreate) {
            sentCreate = true
            void fetch(`${base}/api/mobile/v1/rooms`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paired.deviceToken}` },
              body: JSON.stringify({
                title: '手机发起互审',
                goal: '@Grok 研究 请和 @Muse 审阅 一起检查方案',
                memberIds: ['bot_grok', 'bot_muse'],
                mode: 'manual',
                turnLimit: 6,
                clientRequestId: 'and_roomcreate_e2e_1'
              })
            }).then(async (res) => {
              const json = await res.json() as { ok: boolean; roomId?: string }
              if (res.status !== 201 || !json.roomId) {
                clearTimeout(watchdog)
                reject(new Error(`Room create failed with HTTP ${res.status}`))
                return
              }
              clearTimeout(watchdog)
              resolve(json.roomId)
            }, (err) => { clearTimeout(watchdog); reject(err) })
          }
        })
      })

      await vi.waitFor(async () => {
        const room = useRooms.getState().rooms.find((r) => r.id === roomId)
        expect(room?.finalId).toBeTruthy()
        await roomRunFinished(roomId)
      }, { timeout: 5_000 })

      const desktopRoom = useRooms.getState().rooms.find((r) => r.id === roomId)
      expect(desktopRoom?.title).toBe('手机发起互审')
      expect(desktopRoom?.messages.map((m) => [m.author, m.text])).toEqual([
        ['User', '@Grok 研究 请和 @Muse 审阅 一起检查方案'],
        ['Grok 研究', '@Muse 审阅 请补充边界条件'],
        ['Muse 审阅', '[FINAL]\n方案已互审通过。']
      ])
      expect(grok.prompts[0]).toContain('Collaboration room: 手机发起互审')
    } finally {
      ws.terminate()
    }
  })
})
