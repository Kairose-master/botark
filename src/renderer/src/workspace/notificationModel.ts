import { redactNotificationText, type DesktopNotificationPayload } from '@shared/notifications'
import type { ScheduleRunStatus, ScheduleSkipReason, ScheduleTarget } from '@shared/schedules'
import type { TFn } from '@/lib/i18n'
import { stripMarkdownForPreview } from './canvasModel'

export const NOTIFICATION_PREVIEW_MAX = 160

/** One-line, Markdown-free, lock-screen-safe preview for native OS notification bodies. */
export function notificationPreview(text: string, max = NOTIFICATION_PREVIEW_MAX): string {
  const stripped = stripMarkdownForPreview(text).trim()
  if (!stripped) return ''
  const safe = redactNotificationText(stripped)
  if (!safe) return ''
  const chars = Array.from(safe)
  if (chars.length <= max) return safe
  return `${chars.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`
}

export interface NotificationSuppressionContext {
  visibilityState: string
  hasFocusedWindow: boolean
  selectedBotId: string | null
  settingsOpen: boolean
  canvasOpen: boolean
  /** ChatArea unmounts the transcript/approvals when the embedded web session is open. */
  webSessionOpen?: boolean
  /** WorkspaceCanvas only mounts the Decision Inbox on the overview lens. */
  canvasLens?: 'overview' | 'artifacts'
}

export type NotificationSuppressionTarget =
  | { kind: 'approval' }
  | { kind: 'reply' | 'room-final' | 'room-error'; botId?: string; roomId?: string }

/**
 * Mirrors codex-host's foreground-target suppression: a focused BotArk window
 * already showing the exact chat/room (or the Decision Inbox for approvals)
 * does not need an OS banner. Everything else — another chat, settings, or a
 * blurred/hidden window — is a legitimate interruption.
 */
export function shouldSuppressNotification(
  context: NotificationSuppressionContext,
  target: NotificationSuppressionTarget
): boolean {
  if (context.visibilityState !== 'visible' || !context.hasFocusedWindow) return false
  if (target.kind === 'approval') {
    return !context.settingsOpen && context.canvasOpen && (context.canvasLens ?? 'overview') === 'overview'
  }
  if (context.settingsOpen || context.canvasOpen) return false
  if (target.roomId) return context.selectedBotId === target.roomId
  if (target.botId) {
    return context.selectedBotId === target.botId && !context.webSessionOpen
  }
  return false
}

export function buildReplyNotificationPayload(input: {
  botId: string
  messageId: string
  botName: string
  text: string
  hasMedia?: boolean
  tr: TFn
}): DesktopNotificationPayload | null {
  const body = notificationPreview(input.text) || (input.hasMedia ? input.tr('Sent an attachment') : '')
  if (!body) return null
  return {
    key: `reply:${input.botId}:${input.messageId}`,
    category: 'replies',
    kind: 'reply',
    title: input.botName.trim() || input.botId,
    body,
    botId: input.botId
  }
}

export function buildRoomFinalNotificationPayload(input: {
  roomId: string
  roomTitle: string
  messageId: string
  text: string
  hasMedia?: boolean
  tr: TFn
}): DesktopNotificationPayload {
  const body =
    notificationPreview(input.text) ||
    (input.hasMedia ? input.tr('Sent an attachment') : input.tr('Final answer ready'))
  return {
    key: `room-final:${input.roomId}:${input.messageId}`,
    category: 'rooms',
    kind: 'room-final',
    title: input.roomTitle.trim() || input.roomId,
    body,
    roomId: input.roomId
  }
}

export function buildRoomErrorNotificationPayload(input: {
  roomId: string
  roomTitle: string
  error: string
  tr: TFn
}): DesktopNotificationPayload {
  const title = input.roomTitle.trim() || input.roomId
  const body = notificationPreview(input.error) || input.tr('Review in Decision Inbox')
  return {
    key: `room-error:${input.roomId}:${body}`,
    category: 'rooms',
    kind: 'room-error',
    title: input.tr('{room} needs attention', { room: title }),
    body,
    roomId: input.roomId
  }
}

export function buildApprovalNotificationPayload(input: {
  key: string
  decisionId?: string
  title: string
  detail?: string
  sourceLabel?: string
  botId?: string
  roomId?: string
  tr: TFn
}): DesktopNotificationPayload {
  const title = input.title.trim() || input.tr('Approval needed')
  const detail = notificationPreview(input.detail ?? '') || input.tr('Review in Decision Inbox')
  const source = input.sourceLabel?.trim()
  const body = source ? `${source} · ${detail}` : detail
  return {
    key: input.key,
    category: 'approvals',
    kind: 'approval',
    title,
    body,
    ...(input.decisionId ? { decisionId: input.decisionId } : {}),
    ...(input.botId ? { botId: input.botId } : {}),
    ...(input.roomId ? { roomId: input.roomId } : {})
  }
}

export function buildScheduleRunNotificationPayload(input: {
  scheduleId: string
  scheduleName: string
  runId: string
  status: ScheduleRunStatus
  reason?: ScheduleSkipReason | 'missed' | string
  detail?: string
  target: ScheduleTarget
  tr: TFn
}): DesktopNotificationPayload {
  const name = notificationPreview(input.scheduleName, 80) || input.tr('Scheduled prompt')
  const title =
    input.status === 'ok'
      ? input.tr('Schedule ran: {name}', { name })
      : input.status === 'skipped'
        ? input.tr('Schedule skipped: {name}', { name })
        : input.tr('Schedule failed: {name}', { name })
  const reasonText =
    input.status === 'skipped'
      ? input.reason === 'busy'
        ? input.tr('Target is busy with an active turn.')
        : input.reason === 'offline'
          ? input.tr('Target account is offline.')
          : input.reason === 'missing-target'
            ? input.tr('Target bot or room no longer exists.')
            : input.reason === 'missed'
              ? input.tr('Scheduled time passed while BotArk was away.')
              : ''
      : ''
  const detail = notificationPreview(input.detail ?? '')
  const body =
    (input.status === 'skipped' ? [reasonText, detail].filter(Boolean).join(' ') : detail) ||
    (input.status === 'ok' ? input.tr('Prompt sent.') : reasonText || input.tr('Open schedule history for details.'))
  return {
    key: `schedule:${input.scheduleId}:${input.runId}:${input.status}`,
    category: input.target.kind === 'room' ? 'rooms' : 'replies',
    kind: 'schedule',
    title,
    body,
    ...(input.target.kind === 'room' ? { roomId: input.target.id } : { botId: input.target.id })
  }
}

export function buildWatchNotificationPayload(input: {
  watchKey: string
  outcome: 'finished' | 'approval' | 'error'
  target: { kind: 'bot' | 'room'; id: string; name: string }
  preview?: string
  detail?: string
  tr: TFn
}): DesktopNotificationPayload {
  const name = notificationPreview(input.target.name, 80) || input.target.id
  const isRoom = input.target.kind === 'room'
  const title =
    input.outcome === 'approval'
      ? input.tr('{name} needs input', { name })
      : input.outcome === 'error'
        ? isRoom
          ? input.tr('{room} stopped with an error', { room: name })
          : input.tr('{name} turn failed', { name })
        : isRoom
          ? input.tr('{room} finished', { room: name })
          : input.tr('{name} finished', { name })
  const detail = notificationPreview(input.detail ?? '') || notificationPreview(input.preview ?? '')
  const fallback =
    input.outcome === 'approval'
      ? input.tr('Approval needed to continue.')
      : input.outcome === 'error'
        ? input.tr('Review in Decision Inbox')
        : isRoom
          ? input.tr('Room run completed.')
          : input.tr('Turn completed.')
  const category = input.outcome === 'approval' ? 'approvals' : isRoom ? 'rooms' : 'replies'
  return {
    key: `watch:${input.watchKey}:${input.outcome}:${Date.now()}`,
    category,
    kind: 'watch',
    title,
    body: detail || fallback,
    ...(isRoom ? { roomId: input.target.id } : { botId: input.target.id })
  }
}
