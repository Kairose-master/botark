import { describe, expect, it } from 'vitest'
import type { MobileWorkspaceSnapshot } from '@shared/mobileSync'
import { MobileSnapshotJsonEncoder } from './snapshotJson'

function makeSnapshot(overrides: Partial<MobileWorkspaceSnapshot> = {}): MobileWorkspaceSnapshot {
  return {
    version: 1,
    updatedAtMs: 1_760_000_000_000,
    hostName: 'Timo’s "Mac" \\ \n',
    selectedBotId: 'bot_"1"',
    groups: [{ id: 'g1', name: '个人智能体 🤖', collapsed: false }],
    bots: [
      {
        id: 'bot_"1"',
        platformId: 'meta-muse',
        name: 'Muse\nBot',
        groupId: 'g1',
        activeAccountId: 'acc_1',
        lastActivityAt: 123
      }
    ],
    accounts: {
      acc_1: { id: 'acc_1', platformId: 'meta-muse', displayName: 'Muse', handle: '@muse', status: 'busy' }
    },
    messages: {
      '10': [{ id: 'int_key', botId: '10', accountId: 'acc_1', role: 'bot', text: 'numeric key', createdAt: 1 }],
      '2': [{ id: 'int_key_2', botId: '2', accountId: 'acc_1', role: 'bot', text: 'second numeric key', createdAt: 2 }],
      'bot_"1"': [
        {
          id: 'm1',
          botId: 'bot_"1"',
          accountId: 'acc_1',
          role: 'bot',
          text: 'Quote " slash \\ tab \t unicode 中文 🚀',
          createdAt: 3,
          media: [{ kind: 'image', path: 'data:image/png;base64,iVBORw0KGgo=', name: 'dot.png', mimeType: 'image/png' }]
        }
      ]
    },
    approvals: {},
    rooms: [
      {
        id: 'room_1',
        title: '协作 "发布"',
        mode: 'auto',
        goal: '@Muse 审阅',
        isFinal: false,
        running: true,
        speaker: 'Muse',
        turnLimit: 8,
        taskCounts: { open: 1, working: 1, done: 0, failed: 0, total: 1 },
        members: [],
        tasks: [],
        messages: [],
        liveReply: { id: 'live', author: 'Muse', text: 'line1\nline2' },
        updatedAtMs: 10
      }
    ],
    ...overrides
  }
}

describe('MobileSnapshotJsonEncoder', () => {
  it('matches JSON.stringify byte-for-byte across canonical, legacy, and revisioned envelopes', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const withRooms = makeSnapshot()
    expect(encoder.encodeSnapshotEvent(withRooms)).toBe(JSON.stringify({ type: 'snapshot', snapshot: withRooms }))
    expect(encoder.encodeSnapshotEvent(withRooms, 42)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withRooms, snapshotRevision: 42 })
    )

    const legacy = makeSnapshot({ rooms: undefined, selectedBotId: null, messages: {}, approvals: { acc_1: [] } })
    expect(encoder.encodeSnapshotEvent(legacy)).toBe(JSON.stringify({ type: 'snapshot', snapshot: legacy }))

    const emptyRooms = makeSnapshot({ rooms: [] })
    expect(encoder.encodeSnapshotEvent(emptyRooms)).toBe(JSON.stringify({ type: 'snapshot', snapshot: emptyRooms }))

    const capabilities = ['room-create-v1']
    expect(encoder.encodeSnapshotEvent(withRooms, 42, capabilities)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withRooms, snapshotRevision: 42, capabilities })
    )
    expect(encoder.encodeSnapshotEvent(legacy, undefined, capabilities)).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: legacy, capabilities })
    )
    expect(encoder.encodeSnapshotEvent(withRooms, undefined, [])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: withRooms })
    )
  })

  it('reuses cached fragments for structurally shared sections without serving stale data on replacement', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const first = makeSnapshot()
    expect(encoder.encodeSnapshotEvent(first)).toBe(JSON.stringify({ type: 'snapshot', snapshot: first }))

    const sharedTail = first.messages['bot_"1"']!
    const second: MobileWorkspaceSnapshot = {
      ...first,
      updatedAtMs: first.updatedAtMs + 1000,
      messages: {
        ...first.messages,
        '2': [{ id: 'replaced', botId: '2', accountId: 'acc_1', role: 'bot', text: 'updated', createdAt: 99 }]
      }
    }
    expect(second.messages['bot_"1"']).toBe(sharedTail)
    expect(encoder.encodeSnapshotEvent(second)).toBe(JSON.stringify({ type: 'snapshot', snapshot: second }))

    const third: MobileWorkspaceSnapshot = {
      ...second,
      updatedAtMs: second.updatedAtMs + 1000,
      messages: {
        ...second.messages,
        'bot_"1"': [{ id: 'm2', botId: 'bot_"1"', accountId: 'acc_1', role: 'bot', text: 'new tail', createdAt: 100 }]
      },
      rooms: [{ ...first.rooms![0]!, title: 'Renamed room' }]
    }
    expect(encoder.encodeSnapshotEvent(third)).toBe(JSON.stringify({ type: 'snapshot', snapshot: third }))
  })

  it('falls back to JSON.stringify when property order or shape is non-canonical', () => {
    const encoder = new MobileSnapshotJsonEncoder()
    const canonical = makeSnapshot()
    const shuffled = {
      hostName: canonical.hostName,
      version: canonical.version,
      messages: canonical.messages,
      updatedAtMs: canonical.updatedAtMs,
      selectedBotId: canonical.selectedBotId,
      groups: canonical.groups,
      bots: canonical.bots,
      accounts: canonical.accounts,
      approvals: canonical.approvals
    } as MobileWorkspaceSnapshot
    expect(encoder.encodeSnapshotEvent(shuffled)).toBe(JSON.stringify({ type: 'snapshot', snapshot: shuffled }))
    expect(encoder.encodeSnapshotEvent(shuffled, 7, ['room-create-v1'])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot: shuffled, snapshotRevision: 7, capabilities: ['room-create-v1'] })
    )
  })
})
