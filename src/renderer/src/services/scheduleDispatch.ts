import { adapterRegistry } from '@adapters/registry'
import type { ConnectionStatus, PlatformId } from '@adapters/types'
import {
  sanitizeScheduleDispatchRequest,
  type ScheduleDispatchRequest,
  type ScheduleRunResult,
  type ScheduleSkipReason,
  type ScheduleTarget
} from '@shared/schedules'
import type { CollabRoom } from '@/rooms/model'
import { isRoomRunning, submitBrief, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, BotActivity, ChatMessage } from '@/types'

export interface ScheduleGateSnapshot {
  bots: readonly Bot[]
  accounts: Record<string, BotAccount | undefined>
  typing: Record<string, boolean | undefined>
  activity: Record<string, BotActivity | undefined>
  messages: Record<string, ChatMessage[] | undefined>
  rooms: readonly CollabRoom[]
  runningRoomIds: ReadonlySet<string>
  speakers: Record<string, string | undefined>
  turnProgress: Record<string, unknown>
  getAdapterStatus: (platformId: PlatformId, accountId: string) => ConnectionStatus | undefined
}

export type ScheduleGateResult =
  | { ok: true }
  | { ok: false; reason: ScheduleSkipReason; detail: string }

export interface ScheduleDispatchDeps {
  snapshot(): ScheduleGateSnapshot
  sendBot(
    botId: string,
    prompt: string,
    messageId: string,
    scheduleId?: string
  ): Promise<{ ok: boolean; error?: string }>
  submitRoom(
    roomId: string,
    prompt: string,
    messageId: string,
    scheduleId?: string,
    onAccepted?: () => void
  ): Promise<{ ok: boolean; error?: string }>
}

function isConnected(status: ConnectionStatus | undefined): boolean {
  return status === 'online' || status === 'attention' || status === 'busy'
}

function hasUnfinishedOutbound(bot: Bot, list: readonly ChatMessage[] | undefined): boolean {
  if (!list?.length) return false
  const start = Math.max(0, list.length - 20)
  let pendingUser = false
  for (let i = list.length - 1; i >= start; i--) {
    const message = list[i]!
    if (message.accountId !== bot.activeAccountId) continue
    if (bot.selectedAgentId && message.agentId && message.agentId !== bot.selectedAgentId) continue
    if (message.role === 'bot') return false
    if (message.role === 'user') {
      pendingUser = message.delivery === 'sending' || message.delivery === 'accepted'
      break
    }
  }
  return pendingUser
}

export function evaluateScheduleGate(target: ScheduleTarget, snapshot: ScheduleGateSnapshot): ScheduleGateResult {
  if (target.kind === 'bot') {
    const bot = snapshot.bots.find((candidate) => candidate.id === target.id)
    if (!bot) return { ok: false, reason: 'missing-target', detail: 'Target bot no longer exists' }
    const account = snapshot.accounts[bot.activeAccountId]
    if (!account) return { ok: false, reason: 'offline', detail: 'Bot has no connected account' }
    const adapterStatus = snapshot.getAdapterStatus(bot.platformId, bot.activeAccountId)
    if (
      snapshot.typing[bot.id] === true ||
      snapshot.activity[bot.activeAccountId]?.busy === true ||
      account.status === 'busy' ||
      adapterStatus === 'busy' ||
      account.pending === true ||
      hasUnfinishedOutbound(bot, snapshot.messages[bot.id])
    ) {
      return { ok: false, reason: 'busy', detail: 'Bot is busy with an active turn' }
    }
    if (!isConnected(account.status) && !isConnected(adapterStatus)) {
      return { ok: false, reason: 'offline', detail: 'Bot account is offline' }
    }
    return { ok: true }
  }

  const room = snapshot.rooms.find((candidate) => candidate.id === target.id)
  if (!room) return { ok: false, reason: 'missing-target', detail: 'Target room no longer exists' }
  if (
    snapshot.runningRoomIds.has(room.id) ||
    Boolean(snapshot.speakers[room.id]?.trim()) ||
    Boolean(snapshot.turnProgress[room.id])
  ) {
    return { ok: false, reason: 'busy', detail: 'Room already has an active turn' }
  }
  if (room.members.length === 0) {
    return { ok: false, reason: 'offline', detail: 'Room has no members' }
  }
  const anyOnline = room.members.some((member) => {
    const storeStatus = snapshot.accounts[member.accountId]?.status
    const adapterStatus = snapshot.getAdapterStatus(member.platform, member.accountId)
    return isConnected(storeStatus) || isConnected(adapterStatus)
  })
  if (!anyOnline) return { ok: false, reason: 'offline', detail: 'All room members are offline' }
  return { ok: true }
}

export function scheduleMessageId(runId: string): string {
  return `sched_${runId.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 128)
}

export async function executeScheduleDispatch(
  raw: unknown,
  deps: ScheduleDispatchDeps = defaultScheduleDispatchDeps,
  options: { onAccepted?: () => void } = {}
): Promise<ScheduleRunResult> {
  const request: ScheduleDispatchRequest | null = sanitizeScheduleDispatchRequest(raw)
  if (!request) {
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    return {
      scheduleId: typeof record['scheduleId'] === 'string' ? record['scheduleId'] : 'unknown',
      runId: typeof record['runId'] === 'string' ? record['runId'] : 'unknown',
      status: 'error',
      detail: 'Invalid schedule dispatch payload'
    }
  }
  const gate = evaluateScheduleGate(request.target, deps.snapshot())
  if (!gate.ok) {
    return {
      scheduleId: request.scheduleId,
      runId: request.runId,
      status: 'skipped',
      reason: gate.reason,
      detail: gate.detail
    }
  }
  const messageId = scheduleMessageId(request.runId)
  try {
    const outcome =
      request.target.kind === 'bot'
        ? await deps.sendBot(request.target.id, request.prompt, messageId, request.scheduleId)
        : await deps.submitRoom(
            request.target.id,
            request.prompt,
            messageId,
            request.scheduleId,
            options.onAccepted
          )
    if (!outcome.ok) {
      return {
        scheduleId: request.scheduleId,
        runId: request.runId,
        status: 'error',
        detail: outcome.error || 'Scheduled prompt failed to send'
      }
    }
    return { scheduleId: request.scheduleId, runId: request.runId, status: 'ok' }
  } catch (error) {
    return {
      scheduleId: request.scheduleId,
      runId: request.runId,
      status: 'error',
      detail: error instanceof Error ? error.message : String(error)
    }
  }
}

export const defaultScheduleDispatchDeps: ScheduleDispatchDeps = {
  snapshot(): ScheduleGateSnapshot {
    const botsState = useBotStore.getState()
    const roomsState = useRooms.getState()
    return {
      bots: botsState.bots,
      accounts: botsState.accounts,
      typing: botsState.typing,
      activity: botsState.activity,
      messages: botsState.messages,
      rooms: roomsState.rooms,
      runningRoomIds: new Set(roomsState.rooms.filter((room) => isRoomRunning(room.id)).map((room) => room.id)),
      speakers: roomsState.speakers,
      turnProgress: roomsState.turnProgress,
      getAdapterStatus: (platformId, accountId) => adapterRegistry.get(platformId)?.getStatus(accountId)
    }
  },
  async sendBot(botId, prompt, messageId, scheduleId) {
    return useBotStore.getState().sendScheduledMessage(botId, prompt, messageId, scheduleId)
  },
  async submitRoom(roomId, prompt, messageId, scheduleId, onAccepted) {
    const existingRoom = useRooms.getState().rooms.find((room) => room.id === roomId)
    if (!existingRoom) return { ok: false, error: 'Target room no longer exists' }
    if (existingRoom.messages.some((message) => message.id === messageId)) return { ok: true }
    // Clear any prior error so an identical failure on run 2+ is still attributed to this run.
    useRooms.setState((s) =>
      s.errors[roomId] === undefined ? s : { errors: { ...s.errors, [roomId]: undefined } }
    )
    const brief = submitBrief(roomId, prompt, { author: 'User', messageId, ...(scheduleId ? { scheduleId } : {}), onAccepted })
    const immediateError = useRooms.getState().errors[roomId]
    await brief
    const error = immediateError ?? useRooms.getState().errors[roomId]
    if (error) return { ok: false, error }
    return { ok: true }
  }
}
