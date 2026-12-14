import {
  isFinal,
  isHumanRoomMessage,
  mentions,
  normalizeMentionName,
  roomNoticeMember,
  stripFinalPrefix,
  type CollabRoom,
  type RoomMember,
  type RoomMessage
} from '@/rooms/model'
import { isToolRequest } from '@/rooms/toolRequests'

export function isRoomFinalDeliverable(room: CollabRoom, message: RoomMessage): boolean {
  if (!message.authorBotId) return false
  if (message.final === true || message.id === room.finalId) return true
  return (
    isFinal(message.text) &&
    !message.handoffBotIds?.length &&
    (!room.coordinatorId || message.authorBotId === room.coordinatorId)
  )
}

export type RoomTaskState = 'queued' | 'working' | 'done' | 'failed'

export const SUPERSEDED_TASK_DETAIL = '已被新消息打断，本轮未执行'

export interface RoomTask {
  id: string
  assigneeBotId: string
  assigneeName: string
  prompt: string
  assignedBy: string
  triggerMessageId: string
  state: RoomTaskState
  responseMessageId?: string
  updatedAt?: number
}

export interface RoomMemberStatus {
  botId: string
  name: string
  role: 'coordinator' | 'member'
  state: 'working' | 'waiting' | 'done' | 'failed' | 'idle'
  currentTaskId?: string
  detail?: string
}

export interface RoomTaskSnapshot {
  goal: string
  tasks: RoomTask[]
  counts: { open: number; working: number; done: number; failed: number; total: number }
  members: RoomMemberStatus[]
  isFinal: boolean
}

export interface DeriveRoomTasksOptions {
  speaker?: string
  error?: string
  onlineBotIds?: ReadonlySet<string>
}

interface TrackedRoomTask extends RoomTask {
  triggerIndex: number
}

interface FailureNotice {
  message: RoomMessage
  index: number
  failedBotId?: string
}

function parseHandoffHeader(text: string): { botIds: string[]; body: string } | undefined {
  const trimmed = text.trimStart()
  const header = /^\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*(?:\r?\n|$)/iu.exec(trimmed)
  if (!header) return undefined
  try {
    const parsed: unknown = JSON.parse(header[1]!)
    if (Array.isArray(parsed) && parsed.every((id): id is string => typeof id === 'string' && id.length > 0)) {
      return { botIds: [...new Set(parsed)], body: trimmed.slice(header[0].length).trimStart() }
    }
  } catch {
    return undefined
  }
  return undefined
}

interface RoutingContext {
  room: CollabRoom
  members: CollabRoom['members']
  membersById: ReadonlyMap<string, RoomMember>
  coordinatorId: string | undefined
  mode: CollabRoom['mode']
  finalId: string | undefined
  firstOnlineBotId: string | undefined
}

interface CachedMessageRouting {
  text: string
  author: string
  authorBotId: string | undefined
  notice: boolean | undefined
  final: boolean | undefined
  messageId: string
  handoffBotIds: string[] | undefined
  context: RoutingContext
  prompt: string
  assignees: RoomMember[]
}

const messageRoutingCache = new WeakMap<RoomMessage, CachedMessageRouting>()

function resolveAssigneesUncached(
  message: RoomMessage,
  context: RoutingContext,
  header: { botIds: string[]; body: string } | undefined
): RoomMember[] {
  const { room, members, membersById, coordinatorId, mode, firstOnlineBotId } = context
  if (message.notice || isToolRequest(message.text)) return []
  if (isRoomFinalDeliverable(room, message)) return []

  const explicitIds = [...new Set([...(message.handoffBotIds ?? []), ...(header?.botIds ?? [])])]
  if (explicitIds.length > 0) {
    const seen = new Set<string>()
    const result: RoomMember[] = []
    for (const botId of explicitIds) {
      const member = membersById.get(botId)
      if (!member || member.botId === message.authorBotId || seen.has(member.botId)) continue
      seen.add(member.botId)
      result.push(member)
    }
    return result
  }

  const isHuman = isHumanRoomMessage(message)
  if (isHuman && coordinatorId) {
    const coordinator = membersById.get(coordinatorId)
    return coordinator ? [coordinator] : []
  }

  const canRouteMentions =
    isHuman ||
    message.authorBotId === coordinatorId ||
    (!coordinatorId && mode === 'auto' && Boolean(message.authorBotId))
  if (!canRouteMentions) return []

  const mentioned = mentions(header ? header.body : message.text, members).filter(
    (member) => member.botId !== message.authorBotId
  )
  if (mentioned.length > 0) return mentioned
  if (!isHuman || mode !== 'auto') return []

  const first =
    (firstOnlineBotId !== undefined ? membersById.get(firstOnlineBotId) : undefined) ??
    members[0]
  return first ? [first] : []
}

function routeMessage(message: RoomMessage, context: RoutingContext): { prompt: string; assignees: RoomMember[] } {
  const cached = messageRoutingCache.get(message)
  if (
    cached &&
    cached.text === message.text &&
    cached.author === message.author &&
    cached.authorBotId === message.authorBotId &&
    cached.notice === message.notice &&
    cached.final === message.final &&
    cached.messageId === message.id &&
    cached.handoffBotIds === message.handoffBotIds &&
    cached.context.members === context.members &&
    cached.context.coordinatorId === context.coordinatorId &&
    cached.context.mode === context.mode &&
    cached.context.finalId === context.finalId &&
    cached.context.firstOnlineBotId === context.firstOnlineBotId
  ) {
    return cached
  }
  const header = parseHandoffHeader(message.text)
  const body = (header?.body ?? message.text).trim()
  const prompt = message.authorBotId ? stripFinalPrefix(body).trim() || body : body
  const assignees = resolveAssigneesUncached(message, context, header)
  const entry: CachedMessageRouting = {
    text: message.text,
    author: message.author,
    authorBotId: message.authorBotId,
    notice: message.notice,
    final: message.final,
    messageId: message.id,
    handoffBotIds: message.handoffBotIds,
    context,
    prompt,
    assignees
  }
  messageRoutingCache.set(message, entry)
  return entry
}

function computeRoomTasks(
  room: CollabRoom,
  opts: DeriveRoomTasksOptions,
  firstOnlineBotId: string | undefined
): RoomTaskSnapshot {
  const lastHumanIndex = room.messages.findLastIndex(isHumanRoomMessage)
  const goalMessage = lastHumanIndex >= 0 ? room.messages[lastHumanIndex] : undefined
  const goal = goalMessage?.text.trim() || room.brief.trim() || room.title
  const tasks: TrackedRoomTask[] = []
  const failures = new Map<string, string>()
  let isFinal = false
  let lastNotice: FailureNotice | undefined

  const findOpenTask = (botId: string): TrackedRoomTask | undefined => {
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i]!
      if (task.assigneeBotId === botId && (task.state === 'queued' || task.state === 'working')) return task
    }
    return undefined
  }

  const findLatestOpenTask = (): TrackedRoomTask | undefined => {
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i]!
      if (task.state === 'working') return task
    }
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i]!
      if (task.state === 'queued') return task
    }
    return undefined
  }

  const assign = (assignee: RoomMember, message: RoomMessage, index: number, prompt: string) => {
    const existing = findOpenTask(assignee.botId)
    if (existing) {
      existing.triggerMessageId = message.id
      existing.triggerIndex = index
      existing.prompt = prompt
      existing.assignedBy = message.author
      existing.updatedAt = message.createdAt
      return
    }
    tasks.push({
      id: `task:${message.id}:${assignee.botId}`,
      assigneeBotId: assignee.botId,
      assigneeName: assignee.name,
      prompt,
      assignedBy: message.author,
      triggerMessageId: message.id,
      triggerIndex: index,
      state: 'queued',
      ...(message.createdAt !== undefined ? { updatedAt: message.createdAt } : {})
    })
  }

  const membersById = new Map(room.members.map((member) => [member.botId, member]))
  const coordinator = room.coordinatorId ? membersById.get(room.coordinatorId) : undefined
  const speaker = opts.speaker?.trim()
  const speakerMember = speaker
    ? room.members.find((member) => normalizeMentionName(member.name) === normalizeMentionName(speaker))
    : undefined
  const routingContext: RoutingContext = {
    room,
    members: room.members,
    membersById,
    coordinatorId: room.coordinatorId,
    mode: room.mode,
    finalId: room.finalId,
    firstOnlineBotId
  }

  for (let index = 0; index < room.messages.length; index++) {
    const message = room.messages[index]!

    if (isHumanRoomMessage(message)) {
      isFinal = false
      const nextAssignees = new Set(routeMessage(message, routingContext).assignees.map((m) => m.botId))
      for (const task of tasks) {
        if ((task.state === 'queued' || task.state === 'working') &&
            !nextAssignees.has(task.assigneeBotId) && speakerMember?.botId !== task.assigneeBotId) {
          task.state = 'failed'
          task.updatedAt = message.createdAt
          failures.set(task.assigneeBotId, SUPERSEDED_TASK_DETAIL)
        }
      }
    }

    if (message.notice) {
      const noticeMember = roomNoticeMember(message.text, room.members)
      const failedTask =
        (noticeMember ? findOpenTask(noticeMember.botId) : undefined) ??
        (speakerMember ? findOpenTask(speakerMember.botId) : undefined) ??
        findLatestOpenTask()
      if (failedTask) {
        failedTask.state = 'failed'
        failedTask.updatedAt = message.createdAt
        failures.set(failedTask.assigneeBotId, message.text)
      }
      if (coordinator && failedTask?.assigneeBotId === coordinator.botId) {
        for (const task of tasks) {
          if (task.state === 'queued' || task.state === 'working') {
            task.state = 'failed'
            task.updatedAt = message.createdAt
            failures.set(task.assigneeBotId, message.text)
          }
        }
      }
      lastNotice = {
        message,
        index,
        ...(failedTask ? { failedBotId: failedTask.assigneeBotId } : {})
      }
      if (coordinator && failedTask?.assigneeBotId !== coordinator.botId) {
        assign(coordinator, message, index, message.text)
      }
      continue
    }

    if (message.authorBotId && !isToolRequest(message.text)) {
      const openTask = findOpenTask(message.authorBotId)
      if (openTask && openTask.triggerIndex < index) {
        openTask.state = 'done'
        openTask.responseMessageId = message.id
        openTask.updatedAt = message.createdAt
      }
    }

    if (index > lastHumanIndex && isRoomFinalDeliverable(room, message)) {
      isFinal = true
      for (const task of tasks) {
        if (task.state === 'queued' || task.state === 'working') {
          task.state = 'done'
          task.responseMessageId = message.id
          task.updatedAt = message.createdAt
        }
      }
      continue
    }

    if (message.authorBotId && !isToolRequest(message.text)) {
      const routed = routeMessage(message, routingContext)
      for (const assignee of routed.assignees) {
        assign(assignee, message, index, routed.prompt)
      }
      if (coordinator && message.authorBotId !== coordinator.botId) {
        assign(coordinator, message, index, routed.prompt)
      }
    } else if (isHumanRoomMessage(message)) {
      const routed = routeMessage(message, routingContext)
      for (const assignee of routed.assignees) {
        assign(assignee, message, index, message.text.trim())
      }
    }
  }

  const error = opts.error?.trim()
  if (error) {
    const waitingMarker = error.indexOf('待回复：')
    const waitingMembers = waitingMarker >= 0 ? mentions(error.slice(waitingMarker + '待回复：'.length), room.members) : []
    if (waitingMembers.length > 0) {
      for (const member of waitingMembers) {
        const open = findOpenTask(member.botId)
        if (open) {
          open.state = 'failed'
          failures.set(member.botId, error)
        }
      }
    } else {
      const active = findLatestOpenTask()
      if (active) {
        const failedMember = lastNotice?.failedBotId
          ? room.members.find((member) => member.botId === lastNotice.failedBotId)
          : undefined
        const alreadyRecordedByNotice =
          lastNotice !== undefined &&
          lastNotice.index === room.messages.length - 1 &&
          active.triggerMessageId === lastNotice.message.id &&
          failedMember !== undefined &&
          (error.includes(`@${failedMember.name}`) || error.startsWith(failedMember.name))
        if (!alreadyRecordedByNotice) {
          active.state = 'failed'
          failures.set(active.assigneeBotId, error)
        }
      }
    }
  }

  if (speakerMember) {
    const active = findOpenTask(speakerMember.botId)
    if (active) active.state = 'working'
  }

  const counts = { open: 0, working: 0, done: 0, failed: 0, total: tasks.length }
  for (const task of tasks) {
    if (task.state === 'queued' || task.state === 'working') counts.open++
    if (task.state === 'working') counts.working++
    else if (task.state === 'done') counts.done++
    else if (task.state === 'failed') counts.failed++
  }

  const members: RoomMemberStatus[] = room.members.map((member) => {
    const role = member.botId === room.coordinatorId ? 'coordinator' : 'member'
    const openTask = findOpenTask(member.botId)
    const latestTask = tasks.findLast((task) => task.assigneeBotId === member.botId)

    if (speakerMember?.botId === member.botId) {
      return {
        botId: member.botId,
        name: member.name,
        role,
        state: 'working',
        ...(openTask ? { currentTaskId: openTask.id } : {})
      }
    }
    if (latestTask && (latestTask.state === 'queued' || latestTask.state === 'working')) {
      return { botId: member.botId, name: member.name, role, state: 'waiting', currentTaskId: latestTask.id }
    }
    if (latestTask?.state === 'failed') {
      const detail = failures.get(member.botId) ?? error
      return {
        botId: member.botId,
        name: member.name,
        role,
        state: 'failed',
        ...(detail ? { detail } : {})
      }
    }
    if (latestTask?.state === 'done') {
      return { botId: member.botId, name: member.name, role, state: 'done' }
    }
    return { botId: member.botId, name: member.name, role, state: 'idle' }
  })

  return {
    goal,
    tasks: tasks.map((task) => ({
      id: task.id,
      assigneeBotId: task.assigneeBotId,
      assigneeName: task.assigneeName,
      prompt: task.prompt,
      assignedBy: task.assignedBy,
      triggerMessageId: task.triggerMessageId,
      state: task.state,
      ...(task.responseMessageId !== undefined ? { responseMessageId: task.responseMessageId } : {}),
      ...(task.updatedAt !== undefined ? { updatedAt: task.updatedAt } : {})
    })),
    counts,
    members,
    isFinal
  }
}

interface RoomTasksCacheEntry {
  messages: CollabRoom['messages']
  messageCount: number
  lastMessage: RoomMessage | undefined
  lastMessageText: string | undefined
  lastMessageFinal: boolean | undefined
  lastMessageNotice: boolean | undefined
  members: CollabRoom['members']
  finalId: string | undefined
  brief: string
  title: string
  coordinatorId: string | undefined
  mode: CollabRoom['mode']
  speaker: string | undefined
  error: string | undefined
  firstOnlineBotId: string | undefined
  snapshot: RoomTaskSnapshot
}

const ROOM_TASKS_CACHE_SLOTS = 4
const roomTasksCache = new WeakMap<CollabRoom, RoomTasksCacheEntry[]>()

export function deriveRoomTasks(room: CollabRoom, opts: DeriveRoomTasksOptions = {}): RoomTaskSnapshot {
  const speaker = opts.speaker
  const error = opts.error
  // Only the first online room member affects routing; comparing that scalar avoids
  // cache misses when callers build a fresh Set on every render or mobile snapshot.
  const firstOnlineBotId = opts.onlineBotIds
    ? room.members.find((member) => opts.onlineBotIds!.has(member.botId))?.botId
    : undefined
  const lastMessage = room.messages.at(-1)
  const entries = roomTasksCache.get(room)
  const hit = entries?.find((cached) =>
    cached.messages === room.messages &&
    cached.messageCount === room.messages.length &&
    cached.lastMessage === lastMessage &&
    cached.lastMessageText === lastMessage?.text &&
    cached.lastMessageFinal === lastMessage?.final &&
    cached.lastMessageNotice === lastMessage?.notice &&
    cached.members === room.members &&
    cached.finalId === room.finalId &&
    cached.brief === room.brief &&
    cached.title === room.title &&
    cached.coordinatorId === room.coordinatorId &&
    cached.mode === room.mode &&
    cached.speaker === speaker &&
    cached.error === error &&
    cached.firstOnlineBotId === firstOnlineBotId
  )
  if (hit) return hit.snapshot

  const snapshot = computeRoomTasks(room, { speaker, error }, firstOnlineBotId)
  const entry: RoomTasksCacheEntry = {
    messages: room.messages,
    messageCount: room.messages.length,
    lastMessage,
    lastMessageText: lastMessage?.text,
    lastMessageFinal: lastMessage?.final,
    lastMessageNotice: lastMessage?.notice,
    members: room.members,
    finalId: room.finalId,
    brief: room.brief,
    title: room.title,
    coordinatorId: room.coordinatorId,
    mode: room.mode,
    speaker,
    error,
    firstOnlineBotId,
    snapshot
  }
  const nextEntries = entries ? [entry, ...entries].slice(0, ROOM_TASKS_CACHE_SLOTS) : [entry]
  roomTasksCache.set(room, nextEntries)
  return snapshot
}
