import { describe, expect, it } from 'vitest'
import type { Bot } from '@/types'
import {
  groupChatSidebarBots,
  isGroupChatBot,
  workspaceSidebarBots
} from './sidebarSections'

const makeBot = (id: string, patch: Partial<Bot> = {}): Bot => ({
  id,
  name: id,
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'g-work',
  accountIds: [`acc-${id}`],
  activeAccountId: `acc-${id}`,
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0,
  ...patch
})

describe('sidebar bot classification', () => {
  it('keeps platform group chats out of the workspace list and in Group chats', () => {
    const workspaceBot = makeBot('workspace-bot')
    const grokRoom = makeBot('grok-room', { platformId: 'grok', isGroup: true })
    const dsRoom = makeBot('ds-room', { platformId: 'ds-bot', selectedAgentId: 'room:dev' })
    const legacyDsRoom = makeBot('legacy-ds-room', { platformId: 'ds-bot', selectedAgentId: 'room:old' })
    const bots = [workspaceBot, grokRoom, dsRoom, legacyDsRoom]

    expect(isGroupChatBot(grokRoom)).toBe(true)
    expect(isGroupChatBot(dsRoom)).toBe(true)
    expect(isGroupChatBot(legacyDsRoom)).toBe(true)
    expect(isGroupChatBot(workspaceBot)).toBe(false)
    expect(groupChatSidebarBots(bots).map((bot) => bot.id)).toEqual(['grok-room', 'ds-room', 'legacy-ds-room'])
    expect(workspaceSidebarBots(bots).map((bot) => bot.id)).toEqual(['workspace-bot'])
  })

  it('does not treat a regular DS Bot member as a group chat', () => {
    expect(isGroupChatBot(makeBot('ds-bot', { platformId: 'ds-bot', selectedAgentId: 'bot:chief' }))).toBe(false)
    expect(isGroupChatBot(makeBot('grok-bot', { platformId: 'grok', selectedAgentId: 'agent-1' }))).toBe(false)
  })
})
