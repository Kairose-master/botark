import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { mergeIncomingReply, mergeReplyDelta } from '@/store/historyNormalizers'
import type { ChatMediaPart, ChatMessage } from '@/types'
import { MediaPreview, getMessageMedia, mediaPreviewLayout } from './MediaPreview'
import { MessageBubble } from './MessageBubble'

const PNG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII='

describe('Muse generated image deduplication & card layout (#169)', () => {
  it('deduplicates message media and inline workspace markdown pointing to the same generated image', () => {
    const media: ChatMediaPart[] = [
      { kind: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=old&se=1', name: 'park.png', imageId: 'img_1' },
      { kind: 'image', path: '/home/muse/workspace/generated/park.png', imageId: 'img_1' },
      { kind: 'image', path: 'workspace/generated/park-2.png', name: 'park-2.png', imageId: 'img_2' }
    ]
    const parts = getMessageMedia({
      role: 'bot',
      media,
      text: '公园的照片\n![公园的照片](/fs/raw/workspace/generated/park.png)'
    })
    expect(parts.map((p) => p.path)).toEqual(['workspace/generated/park.png', 'workspace/generated/park-2.png'])
    expect(getMessageMedia({ role: 'user', media, text: '' })).toEqual([])
  })

  it('collapses duplicate Muse fs/raw and workspace paths across streaming deltas and final history replies', () => {
    const bot = { id: 'bot_muse', selectedAgentId: undefined }
    const base: ChatMessage = {
      id: 'm1', botId: bot.id, accountId: 'acc_muse', role: 'bot', text: 'Magic，生成好了。', createdAt: 1,
      media: [{ kind: 'image', path: 'https://muse.ai/fs/raw/workspace/park.png?sig=1&se=1', imageId: 'img_1', name: 'park.png' }]
    }
    const viaDelta = mergeReplyDelta(base, {
      text: 'Magic，生成好了。',
      media: [{ kind: 'image', path: '/home/muse/workspace/park.png', mimeType: 'image/png' }]
    }, false)
    expect(viaDelta.media).toEqual([
      { kind: 'image', path: 'workspace/park.png', name: 'park.png', imageId: 'img_1', mimeType: 'image/png' }
    ])
    const viaFinal = mergeIncomingReply(viaDelta, {
      id: 'm1', conversationId: bot.id, accountId: 'acc_muse', text: 'Magic，生成好了。', createdAt: 2,
      media: [{ kind: 'image', path: '/fs/raw/workspace/park.png', imageId: 'img_1', mimeType: 'image/png' }]
    }, bot, false)
    expect(viaFinal.media).toHaveLength(1)
    expect(viaFinal.media?.[0]?.path).toBe('workspace/park.png')
  })

  it('shrink-wraps single and multiple image cards instead of stretching to bubble width', () => {
    const single = mediaPreviewLayout([{ kind: 'image', path: 'workspace/park.png' }])
    expect(single.allImages).toBe(false)
    expect(single.listClassName).toContain('w-fit')
    expect(single.listClassName).toContain('items-start')
    expect(single.itemClassName({ kind: 'image', path: 'workspace/park.png' })).toContain('w-fit')
    expect(single.itemClassName({ kind: 'image', path: 'workspace/park.png' })).toContain('justify-self-start')

    const pair = mediaPreviewLayout([
      { kind: 'image', path: 'workspace/park.png' },
      { kind: 'image', path: 'workspace/park-2.png' }
    ])
    expect(pair.allImages).toBe(true)
    expect(pair.listClassName).toContain('w-fit')
    expect(pair.listClassName).toContain('grid-cols-2')

    const html = renderToStaticMarkup(
      createElement(MediaPreview, {
        parts: [{ kind: 'image', path: PNG_DATA, name: 'park.png', mimeType: 'image/png' }]
      })
    )
    expect(html).toContain('w-fit max-w-[78%]')
    expect(html).toContain('block w-fit max-w-full cursor-zoom-in')
    expect(html).not.toContain('block w-full cursor-zoom-in')
  })

  it('renders only one image in MessageBubble when duplicate representations are present', () => {
    const message: ChatMessage = {
      id: 'm1',
      botId: 'bot_muse',
      accountId: 'acc_muse',
      role: 'bot',
      text: '公园的照片',
      createdAt: 1,
      media: [
        { kind: 'image', path: PNG_DATA, name: 'park.png', mimeType: 'image/png', imageId: 'img_same' },
        { kind: 'image', path: 'workspace/park.png', name: 'park.png', mimeType: 'image/png', imageId: 'img_same' }
      ]
    }
    const html = renderToStaticMarkup(
      createElement(MessageBubble, { message, isFirstInRun: true, isLastInRun: true })
    )
    expect(html.match(/<img\b/g), html).toHaveLength(1)
  })
})
