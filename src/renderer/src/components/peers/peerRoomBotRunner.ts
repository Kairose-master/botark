import { adapterRegistry } from '@adapters/registry'
import type { PeerRoomBotTurn } from '@shared/peerSync'
import { useBotStore } from '@/store/botStore'

const TURN_MS = 80_000

/**
 * Runs one room turn on a bot that already lives on this desktop.
 * `room-turn-` conversation ids stay out of the sidebar transcript.
 */
export function runLocalPeerRoomBot(turn: PeerRoomBotTurn): Promise<string | null> {
  const bot = useBotStore.getState().bots.find((item) => item.id === turn.botId)
  if (!bot || bot.platformId !== turn.platform) return Promise.resolve(null)
  const adapter = adapterRegistry.get(bot.platformId)
  if (!adapter) return Promise.resolve(null)
  const conversationId = `room-turn-${turn.roomId}-${turn.botId}`
  return new Promise((resolve) => {
    let settled = false
    const finish = (text: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsub()
      resolve(text && text.trim() ? text.trim() : null)
    }
    const unsub = adapter.onMessage((message) => {
      if (message.accountId !== bot.activeAccountId) return
      if (message.conversationId !== conversationId) return
      if (message.text.trim()) finish(message.text)
    })
    const timer = setTimeout(() => finish(null), TURN_MS)
    void adapter.sendMessage({
      conversationId,
      accountId: bot.activeAccountId,
      agentId: bot.selectedAgentId,
      sessionId: bot.activeSessionId,
      ...(bot.hermesSessionKey ? { hermesSessionKey: bot.hermesSessionKey } : {}),
      text: turn.prompt
    }).then((receipt) => {
      if (receipt.noReply) finish(null)
    }).catch(() => finish(null))
  })
}
