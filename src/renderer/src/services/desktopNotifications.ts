import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, PlatformId } from '@adapters/types'
import {
  createBoundedKeySet,
  type DesktopNotificationClick,
  type DesktopNotificationPayload
} from '@shared/notifications'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { stripFinalPrefix } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import {
  collectApprovalDecisions,
  isExpiredApprovalStatus,
  isResolvedApprovalStatus,
  type DecisionItem
} from '@/workspace/decisionsModel'
import {
  credentialDecisionSourceName,
  mapCredentialApprovalToDecision
} from '@/workspace/credentialDecisionSource'
import {
  dispatchDecisionSourceName,
  mapDispatchApprovalToDecision
} from '@/workspace/dispatchDecisionSource'
import {
  buildApprovalNotificationPayload,
  buildReplyNotificationPayload,
  buildRoomErrorNotificationPayload,
  buildRoomFinalNotificationPayload,
  shouldSuppressNotification,
  type NotificationSuppressionContext,
  type NotificationSuppressionTarget
} from '@/workspace/notificationModel'

const seenKeys = createBoundedKeySet(2048)

function notificationContext(): NotificationSuppressionContext {
  const state = useBotStore.getState()
  const visibilityState = typeof document === 'undefined' ? 'visible' : document.visibilityState
  const hasFocusedWindow =
    typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : false
  return {
    visibilityState,
    hasFocusedWindow,
    selectedBotId: state.selectedBotId,
    settingsOpen: state.settingsOpen,
    canvasOpen: state.canvasOpen,
    webSessionOpen: state.webSessionOpen,
    canvasLens: state.canvasLens
  }
}

function deliver(payload: DesktopNotificationPayload, target: NotificationSuppressionTarget): void {
  const bridge = getBridge()?.notifications
  if (!bridge) return
  if (seenKeys.has(payload.key)) return
  if (shouldSuppressNotification(notificationContext(), target)) {
    // The user is looking at the exact target (or its Decision Inbox); record
    // the key so a later unrelated event does not replay a stale toast.
    seenKeys.add(payload.key)
    return
  }
  void bridge
    .request({ op: 'send', payload })
    .then((view) => {
      const result = view.sendResult
      // Only consume the renderer dedupe key once the OS accepted the toast
      // (or main already had it). Rate-limited/disabled/error sends stay
      // retryable by a later event for the same pending item.
      if (result?.shown || result?.reason === 'duplicate') seenKeys.add(payload.key)
    })
    .catch(() => {
      /* transient IPC failure: leave the key unconsumed for retry */
    })
}

function resolveBotForAccount(accountId: string): Bot | undefined {
  const store = useBotStore.getState()
  return (
    store.bots.find((bot) => bot.id === store.selectedBotId && bot.activeAccountId === accountId) ??
    store.bots.find((bot) => bot.activeAccountId === accountId)
  )
}

function localizedDecisionTitle(item: DecisionItem): string {
  if (item.source === 'muse-sentinel') {
    const match = /^Allow Muse to share information with (.+)\?$/.exec(item.title)
    if (match?.[1]) return t('Allow Muse to share information with {host}?', { host: match[1] })
  }
  return item.title
}

function decisionSourceLabel(item: DecisionItem): string | undefined {
  const credential = credentialDecisionSourceName(item)
  if (credential) return credential
  const dispatch = dispatchDecisionSourceName(item)
  if (dispatch) return dispatch
  const store = useBotStore.getState()
  if (item.roomId) {
    const room = useRooms.getState().rooms.find((candidate) => candidate.id === item.roomId)
    if (room) return room.title
  }
  if (item.botId) {
    const bot = store.bots.find((candidate) => candidate.id === item.botId)
    if (bot) return bot.name
  }
  const account = store.accounts[item.accountId]
  return account?.displayName ?? item.platformId
}

function notifyDecisionItem(item: DecisionItem): void {
  if (item.status !== 'pending') return
  const sourceLabel = decisionSourceLabel(item)
  const payload = buildApprovalNotificationPayload({
    key: `approval:${item.id}`,
    decisionId: item.id,
    title: localizedDecisionTitle(item),
    ...(item.detail ? { detail: item.detail } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(item.botId ? { botId: item.botId } : {}),
    ...(item.roomId ? { roomId: item.roomId } : {}),
    tr: t
  })
  deliver(payload, { kind: 'approval' })
}

function handleAdapterApprovals(platformId: PlatformId, accountId: string, pending: readonly MuseApproval[]): void {
  if (pending.length === 0) return
  const store = useBotStore.getState()
  const account = store.accounts[accountId]
  if (!account || account.platformId !== platformId) return
  const bot = resolveBotForAccount(accountId)
  const target = {
    accountId,
    platformId,
    ...(bot ? { botId: bot.id } : {})
  }
  const mapped = collectApprovalDecisions({ [accountId]: pending }, [target], Date.now())
  const handled = new Set<string>()
  for (const item of mapped) {
    if (item.approvalId) handled.add(item.approvalId)
    notifyDecisionItem(item)
  }
  for (const approval of pending) {
    if (handled.has(approval.id)) continue
    if (isResolvedApprovalStatus(approval.status) || isExpiredApprovalStatus(approval.status)) continue
    const sourceLabel = bot?.name ?? account.displayName ?? platformId
    const payload = buildApprovalNotificationPayload({
      key: `approval:${platformId}:${accountId}:${approval.id}`,
      decisionId: approval.id,
      title: approval.title,
      detail: approval.detail ?? approval.reason ?? '',
      sourceLabel,
      ...(bot ? { botId: bot.id } : {}),
      tr: t
    })
    deliver(payload, { kind: 'approval' })
  }
}

export function notifyBotReply(
  bot: Bot,
  message: { id: string; accountId: string; text?: string; media?: readonly unknown[] }
): void {
  const payload = buildReplyNotificationPayload({
    botId: bot.id,
    messageId: message.id,
    botName: bot.name,
    text: message.text ?? '',
    hasMedia: Boolean(message.media?.length),
    tr: t
  })
  if (!payload) return
  deliver(payload, { kind: 'reply', botId: bot.id })
}

async function pullInternalDecisions(isActive: () => boolean): Promise<void> {
  const bridge = getBridge()
  if (!bridge) return
  const now = Date.now()
  const items: DecisionItem[] = []
  if (bridge.dispatchMcp) {
    try {
      const view = await bridge.dispatchMcp.request({ op: 'listPendingDecisions' })
      for (const card of view.decisions ?? []) items.push(mapDispatchApprovalToDecision(card, now))
    } catch {
      /* connector unavailable */
    }
  }
  if (!isActive()) return
  if (bridge.credentialVault) {
    try {
      const view = await bridge.credentialVault.request({ op: 'listPendingDecisions' })
      for (const card of view.decisions ?? []) items.push(mapCredentialApprovalToDecision(card, now))
    } catch {
      /* vault locked or unavailable */
    }
  }
  if (!isActive()) return
  for (const item of items) notifyDecisionItem(item)
}

type RoomsSnapshot = ReturnType<typeof useRooms.getState>

function notifyRoomChanges(state: RoomsSnapshot, prev: RoomsSnapshot): void {
  if (state.rooms !== prev.rooms) {
    const previousRooms = new Map(prev.rooms.map((room) => [room.id, room]))
    for (const room of state.rooms) {
      const finalId = room.finalId
      if (!finalId || finalId === previousRooms.get(room.id)?.finalId) continue
      const message = room.messages.find((candidate) => candidate.id === finalId)
      const payload = buildRoomFinalNotificationPayload({
        roomId: room.id,
        roomTitle: room.title,
        messageId: finalId,
        text: message?.text ? stripFinalPrefix(message.text) : '',
        hasMedia: Boolean(message?.media?.length),
        tr: t
      })
      deliver(payload, { kind: 'room-final', roomId: room.id })
    }
  }
  if (state.errors !== prev.errors) {
    for (const [roomId, error] of Object.entries(state.errors)) {
      if (!error || error === prev.errors[roomId]) continue
      const room = state.rooms.find((candidate) => candidate.id === roomId)
      if (!room) continue
      const payload = buildRoomErrorNotificationPayload({
        roomId,
        roomTitle: room.title,
        error,
        tr: t
      })
      deliver(payload, { kind: 'room-error', roomId })
    }
  }
}

function isPeerSyncRoom(roomId: string): boolean {
  return Boolean(usePeerSyncState.getState().state?.rooms.some((room) => room.roomId === roomId))
}

function openPeerSyncRoom(roomId: string): void {
  useBotStore.setState({
    selectedBotId: null,
    infoPanelOpen: false,
    settingsOpen: false,
    canvasOpen: false,
    webSessionOpen: false,
    webSessionTargetUrl: null
  })
  usePeerSelection.getState().selectRoom(roomId)
}

function routeNotificationClick(payload: DesktopNotificationClick): void {
  const store = useBotStore.getState()
  if (payload.kind === 'approval') {
    if (payload.roomId && isPeerSyncRoom(payload.roomId)) {
      openPeerSyncRoom(payload.roomId)
      return
    }
    store.openCanvas()
    return
  }
  if (payload.roomId) {
    if (useRooms.getState().rooms.some((room) => room.id === payload.roomId)) {
      store.selectBot(payload.roomId)
    } else if (isPeerSyncRoom(payload.roomId)) {
      openPeerSyncRoom(payload.roomId)
    }
    return
  }
  if (payload.botId && store.bots.some((bot) => bot.id === payload.botId)) {
    store.selectBot(payload.botId)
  }
}

/**
 * Start renderer-side notification producers: adapter/internal approvals,
 * live bot replies, room finals/errors, badge sync, and click routing.
 */
export function startDesktopNotifications(): () => void {
  const bridge = getBridge()?.notifications
  if (!bridge) return () => {}
  let active = true

  const unsubscribeAdapters = adapterRegistry.list().map((adapter) =>
    adapter.subscribe((event) => {
      if (!active) return
      if (event.type === 'approvals') handleAdapterApprovals(adapter.id, event.accountId, event.pending)
    })
  )

  const unsubDispatch = getBridge()?.dispatchMcp?.onDecisionsChanged?.(() => {
    void pullInternalDecisions(() => active)
  })
  const unsubCredential = getBridge()?.credentialVault?.onDecisionsChanged?.(() => {
    void pullInternalDecisions(() => active)
  })
  void pullInternalDecisions(() => active)

  let lastBadge = -1
  let badgeEnabled = true
  let lastKnownEnabled: boolean | undefined
  const peerRoomUnreadCount = (): number => {
    const state = usePeerSyncState.getState().state
    if (!state) return 0
    const lastRead = usePeerRoomPrefs.getState().lastRead
    let total = 0
    for (const room of state.rooms) {
      const read = lastRead[room.roomId] ?? 0
      const transcript = state.roomTranscripts[room.roomId] ?? []
      total += transcript.filter((message) => message.direction === 'in' && message.at > read).length
    }
    return total
  }
  const syncBadge = () => {
    if (!active) return
    const count = badgeEnabled
      ? useBotStore.getState().bots.reduce((sum, bot) => sum + (bot.unread ?? 0), 0) +
        useRooms.getState().rooms.reduce((sum, room) => sum + (room.unread ?? 0), 0) +
        peerRoomUnreadCount()
      : 0
    if (count === lastBadge) return
    lastBadge = count
    void bridge.request({ op: 'setBadgeCount', count }).catch(() => undefined)
  }
  const unsubscribeRooms = useRooms.subscribe((state, prevState) => {
    if (!active) return
    notifyRoomChanges(state, prevState)
    syncBadge()
  })
  const unsubscribePeerRoomPrefs = usePeerRoomPrefs.subscribe(syncBadge)
  const unsubscribePeerState = usePeerSyncState.subscribe(syncBadge)
  const unsubscribeClick = bridge.onClick((payload) => routeNotificationClick(payload))
  syncBadge()
  const unsubscribeBots = useBotStore.subscribe(syncBadge)
  const unsubscribeState = bridge.onStateChanged?.((state) => {
    if (!active || state.enabled === lastKnownEnabled) return
    lastKnownEnabled = state.enabled
    badgeEnabled = state.enabled
    lastBadge = -1
    syncBadge()
  })

  return () => {
    active = false
    for (const unsubscribe of unsubscribeAdapters) unsubscribe()
    unsubDispatch?.()
    unsubCredential?.()
    unsubscribeRooms()
    unsubscribePeerRoomPrefs()
    unsubscribePeerState()
    unsubscribeBots()
    unsubscribeState?.()
    unsubscribeClick()
    void bridge.request({ op: 'setBadgeCount', count: 0 }).catch(() => undefined)
  }
}
