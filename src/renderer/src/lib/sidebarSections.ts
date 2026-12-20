import type { Bot } from '@/types'

/**
 * Platform-side group chats / rooms (Grok rooms, DS Bot rooms) are stored as
 * bots so they can use the normal chat pipeline, but they belong to the
 * sidebar's Group chats section, never under Workspace / custom bot sections.
 */
export function isGroupChatBot(
  bot: Pick<Bot, 'isGroup' | 'platformId' | 'selectedAgentId'>
): boolean {
  if (bot.isGroup === true) return true
  // Fallback for DS Bot room bots persisted before `isGroup` was stored.
  return bot.platformId === 'ds-bot' && Boolean(bot.selectedAgentId?.startsWith('room:'))
}

export function workspaceSidebarBots(bots: readonly Bot[]): Bot[] {
  return bots.filter((bot) => !isGroupChatBot(bot))
}

export function groupChatSidebarBots(bots: readonly Bot[]): Bot[] {
  return bots.filter((bot) => isGroupChatBot(bot))
}
