import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { isHumanRoomMessage } from '@/rooms/model'
import { RoomMessageRow } from '@/rooms/RoomView'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'

const bot: Bot = {
  id: 'bot-prov',
  name: 'Prov Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-prov'],
  activeAccountId: 'acc-prov',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

describe('Scheduled message provenance', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows a subtle Scheduled badge on 1:1 user bubbles only when scheduleId is set', () => {
    const scheduled: ChatMessage = {
      id: 'm1',
      botId: bot.id,
      accountId: bot.activeAccountId,
      role: 'user',
      text: 'Daily digest please',
      createdAt: 1,
      delivery: 'sent',
      scheduleId: 'sched_1'
    }
    const scheduledHtml = renderToStaticMarkup(
      createElement(MessageBubble, { message: scheduled, isFirstInRun: true, isLastInRun: false, onRetry: vi.fn() })
    )
    expect(scheduledHtml).toContain('Scheduled')
    expect(scheduledHtml).toContain('Daily digest please')

    const manualHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        message: { ...scheduled, scheduleId: undefined },
        isFirstInRun: true,
        isLastInRun: false,
        onRetry: vi.fn()
      })
    )
    expect(manualHtml).not.toContain('Scheduled')
  })

  it('shows a Scheduled badge on scheduled room briefs while preserving human authorship', () => {
    const message = {
      id: 'post-1',
      author: 'User',
      text: 'Daily status',
      createdAt: 1,
      scheduleId: 'sched_1'
    }
    expect(isHumanRoomMessage(message)).toBe(true)
    const html = renderToStaticMarkup(
      createElement(RoomMessageRow, {
        members: [],
        message,
        finalDeliverable: false,
        onMentionReply: vi.fn(),
        onExport: vi.fn()
      })
    )
    expect(html).toContain('Scheduled')
    expect(html).toContain('Daily status')
  })

  it('stores scheduleId on botStore messages without altering the provider prompt text', async () => {
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'r1', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    const account: BotAccount = { id: 'acc-prov', platformId: 'hermes', displayName: 'P', handle: 'p', status: 'online' }
    useBotStore.setState({ bots: [bot], accounts: { 'acc-prov': account }, messages: {} })

    await useBotStore.getState().sendScheduledMessage(bot.id, 'Check status', 'sched_msg_1', 'sched_1')
    expect(useBotStore.getState().messages[bot.id]![0]!.scheduleId).toBe('sched_1')
    expect(send.mock.calls[0]![0].text).toBe('Check status')
  })
})
