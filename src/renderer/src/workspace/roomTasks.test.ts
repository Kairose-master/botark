import { describe, expect, it } from 'vitest'
import type { CollabRoom, RoomMember, RoomMessage } from '../rooms/model'
import { deriveRoomTasks, SUPERSEDED_TASK_DETAIL } from './roomTasks'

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

describe('deriveRoomTasks', () => {
  it('returns an empty snapshot for an empty room with title fallback', () => {
    const snapshot = deriveRoomTasks(room())
    expect(snapshot).toEqual({
      goal: 'Launch Review',
      tasks: [],
      counts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
      members: [
        { botId: 'muse', name: 'Muse', role: 'member', state: 'idle' },
        { botId: 'dot', name: 'Dot', role: 'member', state: 'idle' }
      ],
      isFinal: false
    })
    expect(deriveRoomTasks(room({ brief: 'Stored brief' })).goal).toBe('Stored brief')
  })

  it('uses the latest human message as the goal and assigns an unmentioned auto brief to the first member', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        brief: 'Original brief',
        messages: [
          human('m1', 'First brief'),
          botPost('m2', 'muse', 'Muse', 'Working on it'),
          human('m3', '  Review the launch checklist  ')
        ]
      })
    )
    expect(snapshot.goal).toBe('Review the launch checklist')
    expect(snapshot.tasks).toHaveLength(2)
    expect(snapshot.tasks[0]).toMatchObject({ id: 'task:m1:muse', state: 'done', responseMessageId: 'm2' })
    expect(snapshot.tasks[1]).toMatchObject({
      id: 'task:m3:muse',
      assigneeBotId: 'muse',
      assigneeName: 'Muse',
      prompt: 'Review the launch checklist',
      assignedBy: 'User',
      triggerMessageId: 'm3',
      state: 'queued'
    })
    expect(snapshot.members[0]).toMatchObject({ botId: 'muse', state: 'waiting', currentTaskId: 'task:m3:muse' })
    expect(snapshot.members[1]).toMatchObject({ botId: 'dot', state: 'idle' })
  })

  it('assigns plain briefs in a coordinator room to the coordinator', () => {
    const snapshot = deriveRoomTasks(
      room({ coordinatorId: 'dot', mode: 'auto', messages: [human('m1', 'Coordinate the release')] })
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ assigneeBotId: 'dot', state: 'queued' })
    expect(snapshot.members).toEqual([
      { botId: 'muse', name: 'Muse', role: 'member', state: 'idle' },
      { botId: 'dot', name: 'Dot', role: 'coordinator', state: 'waiting', currentTaskId: 'task:m1:dot' }
    ])
  })

  it('creates a task per @mentioned member and tracks queued -> working -> done', () => {
    const base = room({ messages: [human('m1', '@Muse @Dot review the draft')] })
    const initial = deriveRoomTasks(base)
    expect(initial.tasks.map((task) => [task.assigneeBotId, task.state])).toEqual([
      ['muse', 'queued'],
      ['dot', 'queued']
    ])
    expect(initial.counts).toEqual({ open: 2, working: 0, done: 0, failed: 0, total: 2 })

    const speaking = deriveRoomTasks(base, { speaker: 'Muse' })
    expect(speaking.tasks[0]?.state).toBe('working')
    expect(speaking.counts).toEqual({ open: 2, working: 1, done: 0, failed: 0, total: 2 })
    expect(speaking.members[0]).toMatchObject({ state: 'working', currentTaskId: 'task:m1:muse' })
    expect(speaking.members[1]).toMatchObject({ state: 'waiting', currentTaskId: 'task:m1:dot' })

    const withMuseReply = room({
      messages: [...base.messages, botPost('m2', 'muse', 'Muse', 'Draft reviewed', 250)]
    })
    const afterMuse = deriveRoomTasks(withMuseReply)
    expect(afterMuse.tasks[0]).toMatchObject({ state: 'done', responseMessageId: 'm2', updatedAt: 250 })
    expect(afterMuse.tasks[1]).toMatchObject({ state: 'queued' })
    expect(afterMuse.members[0]).toMatchObject({ state: 'done' })
    expect(afterMuse.members[1]).toMatchObject({ state: 'waiting' })

    const withBothReplies = room({
      messages: [...withMuseReply.messages, botPost('m3', 'dot', 'Dot', 'Checked as well', 300)]
    })
    const done = deriveRoomTasks(withBothReplies)
    expect(done.counts).toEqual({ open: 0, working: 0, done: 2, failed: 0, total: 2 })
    expect(done.members.map((m) => m.state)).toEqual(['done', 'done'])
  })

  it('routes multi-turn auto-room handoffs and parses raw [HANDOFF] headers with CRLF', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        messages: [
          human('m1', '@Muse investigate the bug'),
          botPost('m2', 'muse', 'Muse', '[HANDOFF] ["dot"]\r\n@Dot please verify the fix', 210),
          botPost('m3', 'dot', 'Dot', 'Verified on staging', 220)
        ]
      })
    )
    expect(snapshot.tasks).toHaveLength(2)
    expect(snapshot.tasks[0]).toMatchObject({ assigneeBotId: 'muse', state: 'done', responseMessageId: 'm2' })
    expect(snapshot.tasks[1]).toMatchObject({
      assigneeBotId: 'dot',
      assignedBy: 'Muse',
      prompt: '@Dot please verify the fix',
      triggerMessageId: 'm2',
      state: 'done',
      responseMessageId: 'm3'
    })
    expect(snapshot.counts).toEqual({ open: 0, working: 0, done: 2, failed: 0, total: 2 })
  })

  it('uses recorded handoffBotIds over inline mentions and ignores self handoffs', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        messages: [
          human('m1', 'Start'),
          botPost('m2', 'muse', 'Muse', 'Verify with @Muse as reference', 210)
        ]
      })
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ assigneeBotId: 'muse', state: 'done' })

    const recorded = deriveRoomTasks(
      room({
        mode: 'auto',
        messages: [
          human('m1', 'Start'),
          { ...botPost('m2', 'muse', 'Muse', 'Please check this', 210), handoffBotIds: ['dot'] },
          botPost('m3', 'dot', 'Dot', 'Checked', 220)
        ]
      })
    )
    expect(recorded.tasks.map((task) => task.assigneeBotId)).toEqual(['muse', 'dot'])
    expect(recorded.counts.done).toBe(2)
  })

  it('returns non-coordinator replies to the coordinator without duplicating an open return task', () => {
    const trio = [member('admin', 'Admin'), member('muse', 'Muse'), member('dot', 'Dot')]
    const snapshot = deriveRoomTasks(
      room({
        coordinatorId: 'admin',
        mode: 'auto',
        members: trio,
        messages: [
          human('m1', 'Review the PR'),
          { ...botPost('m2', 'admin', 'Admin', '@Muse check tests and @Dot check docs', 210), handoffBotIds: ['muse', 'dot'] },
          botPost('m3', 'muse', 'Muse', 'Tests pass', 220),
          botPost('m4', 'dot', 'Dot', 'Docs updated', 230)
        ]
      })
    )
    expect(snapshot.isFinal).toBe(false)
    expect(snapshot.tasks.map((task) => [task.assigneeBotId, task.state, task.triggerMessageId])).toEqual([
      ['admin', 'done', 'm1'],
      ['muse', 'done', 'm2'],
      ['dot', 'done', 'm2'],
      ['admin', 'queued', 'm4']
    ])
    expect(snapshot.members.map((m) => [m.botId, m.role, m.state])).toEqual([
      ['admin', 'coordinator', 'waiting'],
      ['muse', 'member', 'done'],
      ['dot', 'member', 'done']
    ])

    const speaking = deriveRoomTasks(
      room({
        coordinatorId: 'admin',
        mode: 'auto',
        members: trio,
        messages: [
          human('m1', 'Review the PR'),
          { ...botPost('m2', 'admin', 'Admin', '@Muse check tests', 210), handoffBotIds: ['muse'] },
          botPost('m3', 'muse', 'Muse', 'Tests pass', 220)
        ]
      }),
      { speaker: 'Admin' }
    )
    expect(speaking.tasks.at(-1)).toMatchObject({ assigneeBotId: 'admin', state: 'working', triggerMessageId: 'm3' })
    expect(speaking.members[0]).toMatchObject({ role: 'coordinator', state: 'working' })
  })

  it('keeps a worker failure failed when the coordinator posts a final recovery deliverable', () => {
    const snapshot = deriveRoomTasks(
      room({
        coordinatorId: 'muse',
        mode: 'auto',
        messages: [
          human('m1', 'Review'),
          { ...botPost('m2', 'muse', 'Muse', '@Dot review', 210), handoffBotIds: ['dot'] },
          { id: 'm3', author: 'BotArk', notice: true, text: 'Dot 本轮未送达。', createdAt: 220 },
          { ...botPost('m4', 'muse', 'Muse', '[FINAL]\nPartial result', 230), final: true }
        ],
        finalId: 'm4'
      }),
      { error: '@Dot：offline' }
    )
    expect(snapshot.isFinal).toBe(true)
    expect(snapshot.tasks.map((task) => [task.assigneeBotId, task.state])).toEqual([
      ['muse', 'done'],
      ['dot', 'failed'],
      ['muse', 'done']
    ])
    expect(snapshot.counts).toEqual({ open: 0, working: 0, done: 2, failed: 1, total: 3 })
    expect(snapshot.members[0]).toMatchObject({ state: 'done' })
    expect(snapshot.members[1]).toMatchObject({ state: 'failed', detail: 'Dot 本轮未送达。' })
  })

  it('leaves the coordinator recovery task queued when the worker failure notice is the latest message', () => {
    const snapshot = deriveRoomTasks(
      room({
        coordinatorId: 'muse',
        mode: 'auto',
        messages: [
          human('m1', 'Review'),
          { ...botPost('m2', 'muse', 'Muse', '@Dot review', 210), handoffBotIds: ['dot'] },
          { id: 'm3', author: 'BotArk', notice: true, text: 'Dot 本轮未送达。', createdAt: 220 }
        ]
      }),
      { error: '@Dot：offline' }
    )
    expect(snapshot.tasks.map((task) => [task.assigneeBotId, task.state])).toEqual([
      ['muse', 'done'],
      ['dot', 'failed'],
      ['muse', 'queued']
    ])
    expect(snapshot.members[0]).toMatchObject({ state: 'waiting', currentTaskId: 'task:m3:muse' })
    expect(snapshot.members[1].state).toBe('failed')
  })

  it('marks the active task failed on a failure notice in a non-coordinator room', () => {
    const snapshot = deriveRoomTasks(
      room({
        messages: [
          human('m1', '@Muse review'),
          { id: 'm2', author: 'BotArk', notice: true, text: 'Muse 已收到消息，本轮还没有回复。', createdAt: 220 }
        ]
      })
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ state: 'failed', updatedAt: 220 })
    expect(snapshot.counts).toEqual({ open: 0, working: 0, done: 0, failed: 1, total: 1 })
    expect(snapshot.members[0]).toMatchObject({ state: 'failed', detail: 'Muse 已收到消息，本轮还没有回复。' })
    expect(snapshot.members[1].state).toBe('idle')
  })

  it('marks the open task failed when opts.error is set without a newer notice', () => {
    const turnLimit = deriveRoomTasks(
      room({
        limit: 1,
        messages: [human('m1', '@Muse @Dot start'), botPost('m2', 'muse', 'Muse', 'My part is done', 210)]
      }),
      { error: '已达 1 轮上限，待回复：@Dot' }
    )
    expect(turnLimit.tasks.map((task) => [task.assigneeBotId, task.state])).toEqual([
      ['muse', 'done'],
      ['dot', 'failed']
    ])
    expect(turnLimit.members[1]).toMatchObject({ state: 'failed', detail: '已达 1 轮上限，待回复：@Dot' })

    const coordinatorFailure = deriveRoomTasks(
      room({ coordinatorId: 'muse', messages: [human('m1', 'Review')] }),
      { error: 'Muse session expired' }
    )
    expect(coordinatorFailure.tasks[0]?.state).toBe('failed')
    expect(coordinatorFailure.members[0]).toMatchObject({ state: 'failed', detail: 'Muse session expired' })
  })

  it('completes open tasks when room.finalId or message.final resolves the round', () => {
    const byFinalId = deriveRoomTasks(
      room({
        mode: 'auto',
        finalId: 'm3',
        messages: [
          human('m1', '@Muse @Dot check'),
          botPost('m2', 'muse', 'Muse', 'Checked my half', 210),
          { id: 'm3', author: 'Dot', authorBotId: 'dot', text: '[FINAL]\nAll verified', createdAt: 220 }
        ]
      })
    )
    expect(byFinalId.isFinal).toBe(true)
    expect(byFinalId.counts).toEqual({ open: 0, working: 0, done: 2, failed: 0, total: 2 })
  })

  it('resets isFinal when a new human brief starts after an earlier final', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        messages: [
          human('m1', 'First brief'),
          { ...botPost('m2', 'muse', 'Muse', '[FINAL]\nFirst answer', 210), final: true },
          human('m3', 'Follow-up brief', 220)
        ]
      })
    )
    expect(snapshot.goal).toBe('Follow-up brief')
    expect(snapshot.isFinal).toBe(false)
    expect(snapshot.tasks.map((task) => [task.triggerMessageId, task.state])).toEqual([
      ['m1', 'done'],
      ['m3', 'queued']
    ])
  })

  it('keeps a task open across a [TOOL] request and completes it on the substantive reply', () => {
    const snapshot = deriveRoomTasks(
      room({
        messages: [
          human('m1', '@Muse read the notes'),
          botPost('m2', 'muse', 'Muse', '[TOOL] {"name":"read","args":{"path":"notes.txt"}}', 210),
          { id: 'm3', author: 'Tool', text: 'Notes content', createdAt: 220 },
          botPost('m4', 'muse', 'Muse', 'Summary of the notes', 230)
        ]
      })
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ state: 'done', responseMessageId: 'm4' })
  })

  it('treats a media-only reply as a substantive completion', () => {
    const snapshot = deriveRoomTasks(
      room({
        messages: [
          human('m1', '@Muse draw the diagram'),
          {
            ...botPost('m2', 'muse', 'Muse', '', 210),
            localOnly: true,
            media: [{ kind: 'image', path: 'grokatt://diagram', name: 'diagram.png' }]
          }
        ]
      })
    )
    expect(snapshot.tasks[0]).toMatchObject({ state: 'done', responseMessageId: 'm2' })
    expect(snapshot.members[0].state).toBe('done')
  })

  it('resolves a raw [FINAL] text deliverable when final flags are omitted', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        messages: [
          human('m1', '@Muse @Dot check'),
          botPost('m2', 'muse', 'Muse', '[FINAL]\nAll verified, thanks @Dot', 210)
        ]
      })
    )
    expect(snapshot.isFinal).toBe(true)
    expect(snapshot.counts).toEqual({ open: 0, working: 0, done: 2, failed: 0, total: 2 })
  })

  it('returns a delegated [FINAL] draft to the coordinator instead of ending the round', () => {
    const snapshot = deriveRoomTasks(
      room({
        coordinatorId: 'muse',
        mode: 'auto',
        messages: [
          human('m1', 'Review'),
          { ...botPost('m2', 'muse', 'Muse', '@Dot draft the summary', 210), handoffBotIds: ['dot'] },
          botPost('m3', 'dot', 'Dot', '[FINAL]\nDraft summary', 220)
        ]
      })
    )
    expect(snapshot.isFinal).toBe(false)
    expect(snapshot.tasks.map((task) => [task.assigneeBotId, task.state])).toEqual([
      ['muse', 'done'],
      ['dot', 'done'],
      ['muse', 'queued']
    ])
    expect(snapshot.tasks[2]?.prompt).toBe('Draft summary')
  })

  it('deduplicates repeated assignments to a member who already has an open task', () => {
    const snapshot = deriveRoomTasks(
      room({
        coordinatorId: 'muse',
        messages: [
          human('m1', 'First brief'),
          human('m2', 'Updated brief', 210)
        ]
      })
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ triggerMessageId: 'm2', prompt: 'Updated brief', state: 'queued' })
  })

  it('returns a referentially stable snapshot for unchanged inputs and recomputes on change', () => {
    const target = room({ messages: [human('m1', '@Muse @Dot review')] })
    const first = deriveRoomTasks(target, { speaker: 'Muse' })
    const second = deriveRoomTasks(target, { speaker: 'Muse' })
    expect(second).toBe(first)

    const dotSpeaking = deriveRoomTasks(target, { speaker: 'Dot' })
    expect(dotSpeaking).not.toBe(first)
    expect(dotSpeaking.members[1].state).toBe('working')

    target.messages.push(botPost('m2', 'dot', 'Dot', 'Done', 220))
    const afterPush = deriveRoomTasks(target, { speaker: 'Dot' })
    expect(afterPush).not.toBe(dotSpeaking)
    expect(afterPush.tasks.find((task) => task.assigneeBotId === 'dot')?.state).toBe('done')
  })

  it('hits the cache across fresh onlineBotIds Sets with the same first online member and isolates error variants', () => {
    const target = room({
      mode: 'auto',
      members: [member('muse', 'Muse'), member('dot', 'Dot')],
      messages: [human('m1', 'Summarize status')]
    })
    const first = deriveRoomTasks(target, { speaker: 'Muse', error: 'boom', onlineBotIds: new Set(['dot']) })
    const second = deriveRoomTasks(target, { speaker: 'Muse', error: 'boom', onlineBotIds: new Set(['dot', 'other']) })
    expect(second).toBe(first)
    expect(second.tasks[0]?.assigneeBotId).toBe('dot')

    const withoutError = deriveRoomTasks(target, { speaker: 'Muse', onlineBotIds: new Set(['dot']) })
    const againWithError = deriveRoomTasks(target, { speaker: 'Muse', error: 'boom', onlineBotIds: new Set(['dot']) })
    expect(againWithError).toBe(first)
    expect(withoutError).not.toBe(first)

    const museOnline = deriveRoomTasks(target, { speaker: 'Muse', error: 'boom', onlineBotIds: new Set(['muse', 'dot']) })
    expect(museOnline).not.toBe(first)
    expect(museOnline.tasks[0]?.assigneeBotId).toBe('muse')
  })

  it('invalidates cached routing when new briefs supersede tasks or notices attribute failures to a specific member', () => {
    const target = room({
      mode: 'auto',
      members: [member('muse', 'Muse'), member('dot', 'Dot')],
      messages: [human('m1', '@Muse @Dot review', 100)]
    })
    const initial = deriveRoomTasks(target, { onlineBotIds: new Set(['muse', 'dot']) })
    expect(initial.counts).toMatchObject({ open: 2, total: 2 })

    const interrupted = { ...target, messages: [...target.messages, human('m2', '@Muse narrower scope', 200)] }
    const superseded = deriveRoomTasks(interrupted, { onlineBotIds: new Set(['muse', 'dot']) })
    expect(superseded.members.find((m) => m.botId === 'dot')).toMatchObject({
      state: 'failed',
      detail: SUPERSEDED_TASK_DETAIL
    })
    expect(superseded.members.find((m) => m.botId === 'muse')).toMatchObject({ state: 'waiting' })
    expect(deriveRoomTasks(interrupted, { onlineBotIds: new Set(['muse', 'dot']) })).toBe(superseded)

    const withNotice = {
      ...interrupted,
      messages: [
        ...interrupted.messages,
        human('m3', '@Muse @Dot retry', 260),
        { id: 'n2', author: 'BotArk', notice: true, text: 'Dot 本轮未送达。', createdAt: 300 }
      ]
    }
    const attributed = deriveRoomTasks(withNotice, { onlineBotIds: new Set(['muse']) })
    expect(attributed.members.find((m) => m.botId === 'dot')).toMatchObject({
      state: 'failed',
      detail: 'Dot 本轮未送达。'
    })
    expect(attributed.members.find((m) => m.botId === 'muse')).toMatchObject({ state: 'waiting' })
  })

  it('does not mutate the room or its messages', () => {
    const target = room({
      mode: 'auto',
      messages: [human('m1', '@Muse @Dot review'), botPost('m2', 'muse', 'Muse', 'Done', 210)]
    })
    const snapshot = structuredClone(target)
    deriveRoomTasks(target, { speaker: 'Dot', error: 'boom' })
    expect(target).toEqual(snapshot)
  })

  it('routes human briefs in coordinator rooms to the coordinator first, matching submitBrief', () => {
    const snapshot = deriveRoomTasks(
      room({
        coordinatorId: 'muse',
        mode: 'auto',
        messages: [human('m1', '@Dot check dates')]
      })
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ assigneeBotId: 'muse', state: 'queued' })
    expect(snapshot.members.map((m) => [m.botId, m.state])).toEqual([
      ['muse', 'waiting'],
      ['dot', 'idle']
    ])
  })

  it('does not invent a task for an unmentioned manual room brief, matching submitBrief rejection', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'manual',
        messages: [human('m1', 'Please review this without mentions')]
      })
    )
    expect(snapshot.goal).toBe('Please review this without mentions')
    expect(snapshot.tasks).toEqual([])
    expect(snapshot.counts).toEqual({ open: 0, working: 0, done: 0, failed: 0, total: 0 })
    expect(snapshot.members.map((m) => m.state)).toEqual(['idle', 'idle'])
  })

  it('assigns unmentioned auto-room briefs to the first online member when onlineBotIds is provided', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        members: [member('muse', 'Muse'), member('dot', 'Dot'), member('hark', 'Hark')],
        messages: [human('m1', 'Summarize launch status')]
      }),
      { onlineBotIds: new Set(['dot', 'hark']) }
    )
    expect(snapshot.tasks).toHaveLength(1)
    expect(snapshot.tasks[0]).toMatchObject({ assigneeBotId: 'dot', state: 'queued' })
  })

  it('ignores stale final flags from earlier rounds when a newer human brief starts', () => {
    const snapshot = deriveRoomTasks(
      room({
        mode: 'auto',
        messages: [
          human('m1', 'First brief'),
          { ...botPost('m2', 'muse', 'Muse', '[FINAL]\nFirst answer', 210), final: true },
          human('m3', '@Muse @Dot second brief', 220)
        ]
      })
    )
    expect(snapshot.isFinal).toBe(false)
    expect(snapshot.tasks.map((task) => [task.assigneeBotId, task.state])).toEqual([
      ['muse', 'done'],
      ['muse', 'queued'],
      ['dot', 'queued']
    ])
  })
})
