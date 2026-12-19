import { describe, expect, it, vi } from 'vitest'
import type { CollabRoom, RoomMessage } from '@/rooms/model'
import { buildSearchSnippet, findMessageMatchIds, searchRoomMessages } from './conversationSearch'

function room(id: string, messages: RoomMessage[]): CollabRoom {
  return { id, title: id, mode: 'manual', brief: '', limit: 5, messages,
    members: [{ botId: 'researcher', accountId: 'account', platform: 'hermes', name: 'Researcher', cursor: 0 }] }
}

describe('findMessageMatchIds', () => {
  it('finds one hit per message, oldest first, including messages outside the visible window', () => {
    const history = Array.from({ length: 100 }, (_, i) => ({ id: String(i), createdAt: i, text: i % 30 ? '' : 'Alpha ALPHA' })).reverse()
    expect(findMessageMatchIds(history, ' alPHA ')).toEqual(['0', '30', '60', '90'])
    expect(history[0]?.id).toBe('99')
    expect(findMessageMatchIds(history, ' ')).toEqual([])
    expect(findMessageMatchIds(history, 'missing')).toEqual([])
  })

  it('preserves transcript order for legacy room posts and tied timestamps', () => {
    const posts = [{ id: 'a', text: '✓' }, { id: 'b', text: '✓', createdAt: 20 }, { id: 'c', text: '✓' }, { id: 'd', text: '✓', createdAt: 20 }]
    expect(findMessageMatchIds(posts, '✓')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('reuses lowercase text for unchanged messages while reflecting edited messages', () => {
    const first = { id: '1', text: 'Hello World', createdAt: 1 }
    const second = { id: '2', text: 'Streaming reply', createdAt: 2 }
    expect(findMessageMatchIds([first, second], 'hello')).toEqual(['1'])
    const original = String.prototype.toLowerCase
    let firstLowerCalls = 0
    const spy = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (this: string) {
      if (String(this) === first.text) firstLowerCalls++
      return original.call(this)
    })
    try {
      expect(findMessageMatchIds([first, { ...second, text: 'Hello again' }], 'hello')).toEqual(['1', '2'])
      expect(firstLowerCalls).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('buildSearchSnippet', () => {
  it('normalizes whitespace and gives matches priority within a bounded excerpt', () => {
    expect(buildSearchSnippet('  First\nsecond\tword  ', 'SECOND')).toBe('First second word')
    const long = 'prefix '.repeat(20) + 'NeEdLe' + ' suffix'.repeat(20)
    const excerpt = buildSearchSnippet(long, 'needle', 30)
    expect(excerpt).toMatch(/^….*NeEdLe.*…$/)
    expect(excerpt.length).toBeLessThanOrEqual(30)
    expect(buildSearchSnippet('abcdefghi', 'abc', 6)).toBe('abcde…')
    expect(buildSearchSnippet('abcdefghi', 'ghi', 6)).toBe('…efghi')
    expect(buildSearchSnippet('abcdefghi', 'absent', 6)).toBe('abcde…')
    expect(buildSearchSnippet('test', 't', 0)).toBe('')
  })
})

describe('searchRoomMessages', () => {
  const rooms = [
    room('one', [
      { id: 'old', author: 'User', text: 'A needle here', createdAt: 2 },
      { id: 'renamed', author: 'Former Name', authorBotId: 'researcher', text: '  context\nonly ', createdAt: 8 }
    ]),
    room('two', [
      { id: 'author', author: 'Slack Needle', text: 'sender only', createdAt: 5 },
      { id: 'new', author: 'Tool', text: 'NEEDLE found', createdAt: 10 }
    ])
  ]

  it('ranks text and author hits across rooms by time before applying the limit', () => {
    expect(searchRoomMessages(rooms, ' nEeDlE ', 2).map(({ room, message }) => [room.id, message.id]))
      .toEqual([['two', 'new'], ['two', 'author']])
    expect(searchRoomMessages(rooms, 'needle', 0)).toEqual([])
    expect(searchRoomMessages(rooms, '  ', 20)).toEqual([])
  })

  it('finds recorded senders and current member names only on their own posts', () => {
    for (const name of ['researcher', 'former']) {
      const hits = searchRoomMessages(rooms, name, 10)
      expect(hits.map((hit) => hit.message.id)).toEqual(['renamed'])
      expect(hits[0]).toMatchObject({ sender: 'Former Name · Researcher', snippet: 'context only' })
    }
  })

  it('orders undated posts in reverse transcript order without changing the room', () => {
    const legacy = room('legacy', ['first', 'last'].map((id) => ({ id, author: 'User', text: 'result' })))
    expect(searchRoomMessages([legacy], 'result').map((hit) => hit.message.id)).toEqual(['last', 'first'])
    expect(legacy.messages[0]?.id).toBe('first')
  })

  it('preserves room iteration order on exact timestamp and index ties across rooms', () => {
    const first = room('first', [
      { id: 'f0', author: 'User', text: 'tie', createdAt: 10 },
      { id: 'f1', author: 'User', text: 'tie', createdAt: 20 }
    ])
    const second = room('second', [
      { id: 's0', author: 'User', text: 'tie', createdAt: 10 },
      { id: 's1', author: 'User', text: 'tie', createdAt: 20 }
    ])
    const third = room('third', [
      { id: 't0', author: 'User', text: 'tie', createdAt: 10 },
      { id: 't1', author: 'User', text: 'tie', createdAt: 20 }
    ])
    expect(searchRoomMessages([first, second, third], 'tie', 4).map((h) => h.message.id))
      .toEqual(['f1', 's1', 't1', 'f0'])
    expect(searchRoomMessages([first, second, third], 'tie', 1).map((h) => h.message.id))
      .toEqual(['f1'])
  })

  it('updates sender matches when a room member is renamed without mutating older posts', () => {
    const messages: RoomMessage[] = [
      { id: 'm1', author: 'Old Name', authorBotId: 'researcher', text: 'body text', createdAt: 1 }
    ]
    const initial = room('r', messages)
    expect(searchRoomMessages([initial], 'old name', 5)[0]?.sender).toBe('Old Name · Researcher')
    const renamed: CollabRoom = {
      ...initial,
      members: [{ ...initial.members[0]!, name: 'New Name' }]
    }
    expect(searchRoomMessages([renamed], 'new name', 5)[0]?.sender).toBe('Old Name · New Name')
    expect(messages[0]?.author).toBe('Old Name')
  })
})
