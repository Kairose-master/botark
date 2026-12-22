import { describe, expect, it } from 'vitest'
import type { Bot } from '@/types'
import { clearActiveTurnSessions, getEventBot, trackActiveTurnSession } from './sessionEvents'

function bot(patch: Partial<Bot>): Bot {
  return {
    id: 'bot_1',
    name: 'Today',
    emoji: '🤖',
    description: '',
    platformId: 'today',
    groupId: 'grp_1',
    accountIds: ['acc_today'],
    activeAccountId: 'acc_today',
    activeSessionId: 'thread-a',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...patch
  } as Bot
}

describe('getEventBot', () => {
  it('routes Today proactive-thread events to the account bot even when activeSessionId differs', () => {
    const target = bot({})
    expect(getEventBot([target], 'acc_today', 'acc_today', 'thread-proactive')).toBe(target)
  })

  it('keeps strict session matching for other platforms', () => {
    const other = bot({ id: 'bot_2', platformId: 'orca' as Bot['platformId'], activeSessionId: 'thread-a' })
    expect(getEventBot([other], 'acc_today', 'acc_today', 'thread-b')).toBeUndefined()
    expect(getEventBot([other], 'acc_today', 'acc_today', 'thread-a')).toBe(other)
  })

  it('accepts a rotated session registered for an active turn and rejects it once cleared (#255 review)', () => {
    const muse = bot({ id: 'bot_muse', platformId: 'meta-muse', activeAccountId: 'acc_muse', activeSessionId: 'stale_sess' })
    expect(getEventBot([muse], 'acc_muse', 'bot_muse', 'fresh_sess')).toBeUndefined()
    trackActiveTurnSession('bot_muse', 'acc_muse', 'fresh_sess')
    try {
      expect(getEventBot([muse], 'acc_muse', 'bot_muse', 'fresh_sess')).toBe(muse)
      expect(getEventBot([muse], 'other_acc', 'bot_muse', 'fresh_sess')).toBeUndefined()
    } finally {
      clearActiveTurnSessions('bot_muse')
    }
    expect(getEventBot([muse], 'acc_muse', 'bot_muse', 'fresh_sess')).toBeUndefined()
  })
})
