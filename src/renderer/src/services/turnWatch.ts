import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval } from '@adapters/types'
import type { DesktopNotificationPayload } from '@shared/notifications'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import type { CollabRoom } from '@/rooms/model'
import { stripFinalPrefix } from '@/rooms/model'
import { isRoomRunning, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useWatchStore, watchKeyFor, type WatchEntry } from '@/store/watchStore'
import type { Bot } from '@/types'
import { isExpiredApprovalStatus, isResolvedApprovalStatus } from '@/workspace/decisionsModel'
import {
  buildWatchNotificationPayload,
  shouldSuppressNotification,
  type NotificationSuppressionContext
} from '@/workspace/notificationModel'

function suppressionContext(): NotificationSuppressionContext {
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

function fireWatch(
  key: string,
  outcome: 'finished' | 'approval' | 'error',
  details: { preview?: string; detail?: string } = {}
): void {
  const entry = useWatchStore.getState().take(key)
  if (!entry) return
  const target =
    entry.target.kind === 'bot'
      ? { kind: 'bot' as const, id: entry.target.botId, name: entry.target.name }
      : { kind: 'room' as const, id: entry.target.roomId, name: entry.target.name }
  if (shouldSuppressNotification(suppressionContext(), { kind: 'reply', ...(target.kind === 'room' ? { roomId: target.id } : { botId: target.id }) })) {
    return
  }
  const bridge = getBridge()?.notifications
  if (!bridge) return
  const payload: DesktopNotificationPayload = buildWatchNotificationPayload({
    watchKey: key,
    outcome,
    target,
    ...(details.preview ? { preview: details.preview } : {}),
    ...(details.detail ? { detail: details.detail } : {}),
    tr: t
  })
  void bridge.request({ op: 'send', payload }).catch(() => undefined)
}

export function armBotWatch(bot: Bot): void {
  const state = useBotStore.getState()
  const list = state.messages[bot.id] ?? []
  const lastReply = list.findLast((m) => m.role === 'bot' && m.accountId === bot.activeAccountId)
  useWatchStore.getState().arm(
    { kind: 'bot', botId: bot.id, accountId: bot.activeAccountId, name: bot.name },
    { baselineReplyId: lastReply?.id }
  )
}

export function armRoomWatch(room: CollabRoom): void {
  const state = useRooms.getState()
  const lastReply = room.messages.findLast((m) => Boolean(m.authorBotId) && !m.notice)
  useWatchStore.getState().arm(
    { kind: 'room', roomId: room.id, name: room.title },
    {
      baselineReplyId: lastReply?.id,
      baselineFinalId: room.finalId,
      baselineError: state.errors[room.id]
    }
  )
}

function checkBotWatches(): void {
  const watches = Object.values(useWatchStore.getState().watches)
  if (watches.length === 0) return
  const state = useBotStore.getState()
  for (const entry of watches) {
    if (entry.target.kind !== 'bot') continue
    const { botId, accountId } = entry.target
    const list = state.messages[botId] ?? []
    const lastUser = list.findLast((m) => m.role === 'user' && m.accountId === accountId)
    const lastReply = list.findLast((m) => m.role === 'bot' && m.accountId === accountId)
    const busy = state.typing[botId] === true || state.activity[accountId]?.busy === true

    if (!busy && lastUser && (lastUser.delivery === 'failed' || (lastUser.delivery === 'no-reply' && Boolean(lastUser.error)))) {
      // A newer reply after that user turn means the turn actually completed.
      if (!lastReply || lastReply.createdAt < lastUser.createdAt) {
        fireWatch(entry.key, 'error', { detail: lastUser.error })
        continue
      }
    }
    if (lastReply && lastReply.id !== entry.baselineReplyId && (!lastUser || lastReply.createdAt >= lastUser.createdAt)) {
      fireWatch(entry.key, 'finished', { preview: lastReply.text })
    }
  }
}

function checkRoomWatches(): void {
  const watches: WatchEntry[] = Object.values(useWatchStore.getState().watches)
  if (watches.length === 0) return
  const state = useRooms.getState()
  for (const entry of watches) {
    if (entry.target.kind !== 'room') continue
    const roomId = entry.target.roomId
    const room = state.rooms.find((candidate) => candidate.id === roomId)
    if (!room) {
      useWatchStore.getState().disarm(entry.key)
      continue
    }
    const error = state.errors[roomId]
    if (error && error !== entry.baselineError) {
      fireWatch(entry.key, 'error', { detail: error })
      continue
    }
    if (room.finalId && room.finalId !== entry.baselineFinalId) {
      const finalMessage = room.messages.find((m) => m.id === room.finalId)
      fireWatch(entry.key, 'finished', { preview: finalMessage?.text ? stripFinalPrefix(finalMessage.text) : '' })
      continue
    }
    const lastReply = room.messages.findLast((m) => Boolean(m.authorBotId) && !m.notice)
    if (!isRoomRunning(roomId) && lastReply && lastReply.id !== entry.baselineReplyId) {
      fireWatch(entry.key, 'finished', { preview: stripFinalPrefix(lastReply.text) })
    }
  }
}

function hasPendingApproval(pending: readonly MuseApproval[]): MuseApproval | undefined {
  return pending.find((item) => !isResolvedApprovalStatus(item.status) && !isExpiredApprovalStatus(item.status))
}

export function startTurnWatch(): () => void {
  let active = true
  const unsubscribeAdapters = adapterRegistry.list().map((adapter) =>
    adapter.subscribe((event) => {
      if (!active || event.type !== 'approvals' || event.pending.length === 0) return
      const approval = hasPendingApproval(event.pending)
      if (!approval) return
      const watches = Object.values(useWatchStore.getState().watches)
      for (const entry of watches) {
        const target = entry.target
        if (target.kind === 'bot' && target.accountId === event.accountId) {
          fireWatch(entry.key, 'approval', { detail: approval.title })
        } else if (target.kind === 'room') {
          const room = useRooms.getState().rooms.find((candidate) => candidate.id === target.roomId)
          if (room && isRoomRunning(room.id) && room.members.some((m) => m.accountId === event.accountId)) {
            fireWatch(entry.key, 'approval', { detail: approval.title })
          }
        }
      }
    })
  )

  const unsubscribeBots = useBotStore.subscribe(() => {
    if (active) checkBotWatches()
  })
  const unsubscribeRooms = useRooms.subscribe(() => {
    if (active) checkRoomWatches()
  })

  return () => {
    active = false
    for (const unsubscribe of unsubscribeAdapters) unsubscribe()
    unsubscribeBots()
    unsubscribeRooms()
  }
}

export function toggleBotWatch(bot: Bot): boolean {
  const key = watchKeyFor({ kind: 'bot', botId: bot.id, accountId: bot.activeAccountId, name: bot.name })
  if (Object.hasOwn(useWatchStore.getState().watches, key)) {
    useWatchStore.getState().disarm(key)
    return false
  }
  armBotWatch(bot)
  return true
}

export function toggleRoomWatch(room: CollabRoom): boolean {
  const key = watchKeyFor({ kind: 'room', roomId: room.id, name: room.title })
  if (Object.hasOwn(useWatchStore.getState().watches, key)) {
    useWatchStore.getState().disarm(key)
    return false
  }
  armRoomWatch(room)
  return true
}
