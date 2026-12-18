import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { deriveRoomTasks } from '@/workspace/roomTasks'
import type { ConnectionStatus } from '@adapters/types'
import {
  MAX_VISIBLE_ROOM_TASKS,
  RoomGoalStrip,
  RoomTaskStateBadge,
  collectOnlineBotIds,
  formatTaskAssignedBy,
  memberLiveStatusText,
  summarizeRoomStrip
} from './RoomGoalStrip'
import type { CollabRoom, RoomMember, RoomMessage } from './model'

const originalLocale = usePrefsStore.getState().locale

beforeEach(() => {
  usePrefsStore.setState({ locale: 'en' })
})

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
})

function member(botId: string, name = botId): RoomMember {
  return { botId, name, accountId: `acct-${botId}`, platform: 'meta-muse', cursor: 0 }
}

function room(overrides: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'room-1',
    title: 'Launch Review',
    brief: '',
    members: [member('muse', 'Muse'), member('dot', 'Dot')],
    mode: 'manual',
    limit: 8,
    messages: [],
    ...overrides
  }
}

function human(id: string, text: string, createdAt = 100): RoomMessage {
  return { id, author: 'User', text, createdAt }
}

function botPost(id: string, botId: string, name: string, text: string, createdAt = 200): RoomMessage {
  return { id, author: name, authorBotId: botId, text, createdAt }
}

function account(id: string, status: ConnectionStatus): BotAccount {
  return { id, platformId: 'meta-muse', displayName: id, handle: `@${id}`, status }
}

function bot(id: string, activeAccountId: string, accountIds = [activeAccountId]): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId: 'meta-muse',
    groupId: 'group-1',
    accountIds,
    activeAccountId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

describe('summarizeRoomStrip', () => {
  it('returns no chips for an unassigned manual brief', () => {
    const snapshot = deriveRoomTasks(room({ messages: [human('m1', 'Plan the launch')] }))
    const summary = summarizeRoomStrip(snapshot)
    expect(summary.goal).toBe('Plan the launch')
    expect(summary.chips).toEqual([])
    expect(summary.visibleTasks).toEqual([])
    expect(summary.hiddenTaskCount).toBe(0)
    expect(summary.isFinal).toBe(false)
  })

  it('summarizes open tasks waiting on members, then working tasks with shimmer state', () => {
    const target = room({ messages: [human('m1', '@Muse @Dot review the draft')] })

    const queued = summarizeRoomStrip(deriveRoomTasks(target))
    expect(queued.chips).toEqual([
      { kind: 'open', count: 2, label: '2 open' },
      { kind: 'waiting', count: 2, label: '2 waiting' }
    ])

    const speaking = summarizeRoomStrip(deriveRoomTasks(target, { speaker: 'Muse' }))
    expect(speaking.chips).toEqual([
      { kind: 'working', count: 1, label: '1 working' },
      { kind: 'waiting', count: 1, label: '1 waiting' }
    ])
  })

  it('surfaces failed tasks in the error chip and seals final deliverables', () => {
    const failed = summarizeRoomStrip(
      deriveRoomTasks(
        room({
          messages: [
            human('m1', '@Muse @Dot review'),
            botPost('m2', 'muse', 'Muse', 'Reviewed the draft', 210),
            { id: 'n1', author: 'BotArk', notice: true, text: '@Dot timed out', createdAt: 220 }
          ]
        })
      )
    )
    expect(failed.chips).toEqual([{ kind: 'failed', count: 1, label: '1 failed' }])

    const finalized = summarizeRoomStrip(
      deriveRoomTasks(
        room({
          messages: [
            human('m1', '@Muse write the final answer'),
            { ...botPost('m2', 'muse', 'Muse', '[FINAL]\nShip it', 210), final: true }
          ]
        })
      )
    )
    expect(finalized.isFinal).toBe(true)
    expect(finalized.chips).toContainEqual({ kind: 'final', label: 'Final' })
  })

  it('keeps only the latest 8 tasks and reports how many earlier tasks are hidden', () => {
    const messages: RoomMessage[] = [human('m1', '@Muse step 1')]
    for (let step = 2; step <= 10; step++) {
      const fromMuse = step % 2 === 0
      const next = fromMuse ? 'Dot' : 'Muse'
      messages.push(
        botPost(`m${step}`, fromMuse ? 'muse' : 'dot', fromMuse ? 'Muse' : 'Dot', `@${next} step ${step}`, 100 + step)
      )
    }
    const snapshot = deriveRoomTasks(room({ mode: 'auto', messages }))
    expect(snapshot.tasks).toHaveLength(10)

    const summary = summarizeRoomStrip(snapshot)
    expect(MAX_VISIBLE_ROOM_TASKS).toBe(8)
    expect(summary.visibleTasks).toHaveLength(8)
    expect(summary.visibleTasks[0]?.triggerMessageId).toBe('m3')
    expect(summary.visibleTasks.at(-1)?.triggerMessageId).toBe('m10')
    expect(summary.hiddenTaskCount).toBe(2)
  })

  it('localizes summary chip labels', () => {
    usePrefsStore.setState({ locale: 'zh' })
    const summary = summarizeRoomStrip(
      deriveRoomTasks(room({ messages: [human('m1', '@Muse @Dot review')] }), { speaker: 'Muse' })
    )
    expect(summary.chips.map((chip) => chip.label)).toEqual(['1 进行中', '1 待回复'])
  })
})

describe('formatTaskAssignedBy', () => {
  it('formats human authors without @ and bot authors with a single @', () => {
    expect(formatTaskAssignedBy('User')).toBe('from User')
    expect(formatTaskAssignedBy('BotArk')).toBe('from BotArk')
    expect(formatTaskAssignedBy('Muse')).toBe('from @Muse')
    expect(formatTaskAssignedBy('@Muse')).toBe('from @Muse')
    expect(formatTaskAssignedBy('Slack #launch')).toBe('from Slack #launch')
  })

  it('localizes the attribution prefix', () => {
    usePrefsStore.setState({ locale: 'zh' })
    expect(formatTaskAssignedBy('Muse')).toBe('来自 @Muse')
    expect(formatTaskAssignedBy('User')).toBe('来自 User')
  })
})

describe('memberLiveStatusText', () => {
  it('describes coordinator idle, member idle, working, waiting, done, and failed states', () => {
    const idle = deriveRoomTasks(room({ coordinatorId: 'muse' }))
    expect(memberLiveStatusText(idle.members[0]!)).toBe('Coordinator · picks who answers')
    expect(memberLiveStatusText(idle.members[1]!)).toBeUndefined()

    const target = room({ messages: [human('m1', '@Muse @Dot review')] })
    const speaking = deriveRoomTasks(target, { speaker: 'Muse' })
    expect(memberLiveStatusText(speaking.members[0]!)).toBe('Working…')
    expect(memberLiveStatusText(speaking.members[1]!)).toBe('Task queued')

    const withMuseDone = deriveRoomTasks(
      room({
        messages: [
          human('m1', '@Muse @Dot review'),
          botPost('m2', 'muse', 'Muse', 'Looks good', 210),
          { id: 'n1', author: 'BotArk', notice: true, text: '@Dot failed', createdAt: 220 }
        ]
      })
    )
    expect(memberLiveStatusText(withMuseDone.members[0]!)).toBe('Done')
    expect(memberLiveStatusText(withMuseDone.members[1]!)).toBe('Failed')
  })

  it('localizes member status copy', () => {
    usePrefsStore.setState({ locale: 'zh' })
    const idle = deriveRoomTasks(room({ coordinatorId: 'muse' }))
    expect(memberLiveStatusText(idle.members[0]!)).toBe('管理员 · 决定由谁回复')
  })
})

describe('collectOnlineBotIds', () => {
  it('collects bots whose active account is online, busy, or attention', () => {
    const accounts: Record<string, BotAccount> = {
      'acct-online': account('acct-online', 'online'),
      'acct-busy': account('acct-busy', 'busy'),
      'acct-attention': account('acct-attention', 'attention'),
      'acct-offline': account('acct-offline', 'offline'),
      'acct-error': account('acct-error', 'error')
    }
    const bots = [
      bot('muse', 'acct-online'),
      bot('dot', 'acct-busy'),
      bot('hark', 'acct-attention'),
      bot('hermes', 'acct-offline'),
      bot('grok', 'acct-error'),
      bot('missing', 'acct-missing'),
      bot('secondary', 'acct-offline', ['acct-offline', 'acct-online'])
    ]
    expect([...collectOnlineBotIds(accounts, bots)].sort()).toEqual(['dot', 'hark', 'muse'])
  })
})

describe('RoomTaskStateBadge and RoomGoalStrip', () => {
  it('renders each task state with its badge treatment', () => {
    const working = renderToStaticMarkup(createElement(RoomTaskStateBadge, { state: 'working' }))
    expect(working).toContain('Working')
    expect(working).toContain('shimmer-text')

    const queued = renderToStaticMarkup(createElement(RoomTaskStateBadge, { state: 'queued' }))
    expect(queued).toContain('Queued')

    const done = renderToStaticMarkup(createElement(RoomTaskStateBadge, { state: 'done' }))
    expect(done).toContain('Done')
    expect(done).toContain('text-status-online-ink')

    const failed = renderToStaticMarkup(createElement(RoomTaskStateBadge, { state: 'failed' }))
    expect(failed).toContain('Failed')
    expect(failed).toContain('text-status-error')
  })

  it('renders nothing for an empty room so the scenario stage stays unobstructed', () => {
    expect(renderToStaticMarkup(createElement(RoomGoalStrip, { room: room() }))).toBe('')
  })

  it('expands by default when tasks exist and renders the goal, checklist, and attribution', () => {
    const html = renderToStaticMarkup(
      createElement(RoomGoalStrip, {
        room: room({ messages: [human('m1', '@Muse @Dot review the launch draft')] })
      })
    )
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('@Muse @Dot review the launch draft')
    expect(html).toContain('2 open')
    expect(html).toContain('2 waiting')
    expect(html).toContain('Task checklist')
    expect(html).toContain('Muse · from User')
    expect(html).toContain('Dot · from User')
    expect(html).toContain('Queued')
  })

  it('collapses by default when a non-empty room has no tasks yet', () => {
    const html = renderToStaticMarkup(
      createElement(RoomGoalStrip, {
        room: room({ messages: [human('m1', 'Think out loud without mentions')] })
      })
    )
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('Think out loud without mentions')
    expect(html).not.toContain('Task checklist')
  })
})
