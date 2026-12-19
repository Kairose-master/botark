import { OWNER_BOT_LABEL, type PeerRoomBotDraft, type PeerRoomBotView, type PeerRoomMessageView, type PeerRoomView as PeerRoomDto, type PeerSyncPeerView } from '@shared/peerSync'
import { PLATFORMS } from '@adapters/platforms'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { cn } from '@/lib/cn'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { usePeerUi } from '@/store/peerUiStore'
import { PeerRoomDialog } from '@/components/peers/PeerRoomDialog'

/**
 * Human peer room. Remote text is shown as plain text with a trust badge.
 * It never enters a local collaboration room.
 */
export function PeerRoomView({ roomId }: { roomId: string }) {
  const tr = useT()
  const selectRoom = usePeerUi((s) => s.selectRoom)
  const [room, setRoom] = useState<PeerRoomDto | null>(null)
  const [peers, setPeers] = useState<PeerSyncPeerView[]>([])
  const [text, setText] = useState('')
  const [replyTo, setReplyTo] = useState<string>()
  const [forwardId, setForwardId] = useState<string>()
  const [manage, setManage] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [mention, setMention] = useState(0)
  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)

  const reload = useCallback(async () => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    const [state, next] = await Promise.all([sync.getState(), sync.getRoom({ roomId })])
    setPeers(state.peers)
    setRoom(next)
    if (!next) selectRoom(null)
    if (state.readReceipts) void sync.markRoomRead({ roomId }).catch(() => undefined)
  }, [roomId, selectRoom])

  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    let cancelled = false
    void reload().catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    })
    const offRoom = sync.onRoomChanged((event) => {
      if (event.roomId === roomId) void reload().catch(() => undefined)
    })
    const offState = sync.onStateChanged(() => {
      void reload().catch(() => undefined)
    })
    return () => {
      cancelled = true
      offRoom()
      offState()
    }
  }, [reload, roomId])

  useEffect(() => {
    const node = scroller.current
    if (!node) return
    node.scrollTop = node.scrollHeight
  }, [room?.messages.length])

  const send = async () => {
    const sync = getBridge()?.peerSync
    const body = text
    if (!sync || body.trim().length < 1 || busy) return
    setBusy(true)
    setError(undefined)
    setText('')
    try {
      await sync.sendRoom({ roomId, text: body, replyTo, forwardId })
      setReplyTo(undefined)
      setForwardId(undefined)
      await reload()
    } catch (err) {
      setText(body)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const insertMention = (label: string) => {
    const caret = composer.current?.selectionStart ?? text.length
    const active = activeMention(text, caret)
    if (!active) return
    const next = `${text.slice(0, active.start)}@${label} ${text.slice(caret)}`
    setText(next)
    setMention(0)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOptions.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setMention((current) => {
        const delta = event.key === 'ArrowDown' ? 1 : -1
        return (current + delta + mentionOptions.length) % mentionOptions.length
      })
      return
    }
    if (mentionOptions.length > 0 && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      const picked = mentionOptions[mention] ?? mentionOptions[0]
      if (picked) insertMention(picked.label)
      return
    }
    if (event.key === 'Escape' && mentionQuery) {
      setMention(0)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  const replyTarget = room?.messages.find((message) => message.id === replyTo)
  const forwardTarget = room?.messages.find((message) => message.id === forwardId)
  const participants = (room?.members.length ?? 0) + (room?.bots.length ?? 0)
  const mentionQuery = activeMention(text, composer.current?.selectionStart ?? text.length)
  const mentionOptions = useMemo(() => {
    if (!room || !mentionQuery) return []
    const query = mentionQuery.query.toLowerCase()
    const humans = room.members.map((member) => ({
      id: member.peerId,
      label: member.displayName,
      glyph: member.displayName.slice(0, 1).toUpperCase(),
      bot: false
    }))
    const bots = room.bots.map((bot) => ({
      id: `${bot.ownerPeerId}:${bot.botId}`,
      label: tr(OWNER_BOT_LABEL, { 0: bot.ownerName, 1: bot.botName }),
      glyph: platformGlyph(bot.platform),
      bot: true
    }))
    return [...humans, ...bots].filter((item) => item.label.toLowerCase().includes(query))
  }, [mentionQuery, room, tr])

  return (
    <div className="flex h-full min-h-0 flex-col bg-main">
      <PaneHeader className="border-b border-line/70">
        <div className="no-drag min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink">{room?.name ?? tr('Group room')}</h1>
            {room?.muted && <span className="text-[11px] text-ink-muted">{tr('Mute room')}</span>}
            {room?.archived && <span className="text-[11px] text-ink-muted">{tr('Archive room')}</span>}
          </div>
          <p className="truncate text-[12px] text-ink-muted">{tr('{count} participants', { count: participants })}</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => setManage(true)}>{tr('Manage room')}</Button>
      </PaneHeader>

      {room?.equivocated && (
        <div className="border-b border-status-error/30 bg-status-error/10 px-4 py-2 text-[12.5px] text-ink">
          {tr('Equivocation detected')}
        </div>
      )}
      {room?.left && (
        <div className="border-b border-line bg-hover px-4 py-2 text-[12.5px] text-ink-secondary">
          {tr('You left this room')}
        </div>
      )}

      <div className="flex gap-2 overflow-x-auto border-b border-line/70 px-4 py-2">
        {room?.members.map((member) => (
          <span key={member.peerId} className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-1 text-[11px] text-ink">
            <span className="grid size-5 place-items-center rounded-full bg-surface text-[10px] font-semibold">{member.displayName.slice(0, 1).toUpperCase()}</span>
            {member.displayName}
            <span className="text-ink-muted">{member.trust === 'direct' ? tr('Direct verified') : tr('Verified via admin')}</span>
          </span>
        ))}
        {room?.bots.map((bot) => (
          <BotChip key={`${bot.ownerPeerId}:${bot.botId}`} bot={bot} />
        ))}
      </div>

      <div ref={scroller} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4">
        {(!room || room.messages.length === 0) && (
          <p className="m-auto text-[13px] text-ink-muted">{tr('No peer messages yet')}</p>
        )}
        {room?.messages.map((message) => (
          <RoomBubble
            key={message.id}
            message={message}
            replyText={room.messages.find((item) => item.id === message.replyTo)?.text}
            onReply={() => {
              setReplyTo(message.id)
              setForwardId(undefined)
            }}
            onForward={() => {
              setForwardId(message.id)
              setReplyTo(undefined)
            }}
          />
        ))}
      </div>

      {error && <p role="alert" className="px-4 pb-1 text-[12px] text-status-error">{tr(error)}</p>}
      {replyTarget && (
        <p className="px-4 text-[12px] text-ink-secondary">{tr('Reply to message')}: {replyTarget.senderName}</p>
      )}
      {forwardTarget && (
        <p className="px-4 text-[12px] text-ink-secondary">{tr('Forward message')}: {forwardTarget.senderName}</p>
      )}
      {!room?.left && (
        <form
          className="px-4 pb-4"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          <div className="relative flex items-end gap-1 rounded-[22px] border border-line-strong bg-surface p-[7px] shadow-card focus-within:border-ink/20">
            {mentionOptions.length > 0 && (
              <ul
                role="listbox"
                aria-label={tr('Mention someone')}
                className="absolute bottom-full left-2 z-10 mb-2 max-h-48 w-64 overflow-y-auto rounded-xl border border-line bg-surface py-1 shadow-soft"
              >
                {mentionOptions.map((option, index) => (
                  <li key={option.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={index === mention}
                      className={cn('flex w-full items-center gap-2 px-2 py-1.5 text-left text-[13px] text-ink', index === mention && 'bg-hover')}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        insertMention(option.label)
                      }}
                    >
                      <span className="grid size-5 place-items-center rounded-full bg-hover text-[10px] font-semibold">{option.glyph}</span>
                      <span className="truncate">{option.label}</span>
                      {option.bot && <span className="ml-auto rounded bg-hover px-1 text-[9px] tracking-wide text-ink-muted">{tr('BOT')}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <textarea
              ref={composer}
              value={text}
              rows={1}
              maxLength={8000}
              onChange={(event) => {
                setText(event.target.value)
                setMention(0)
              }}
              onKeyDown={onKeyDown}
              placeholder={tr('Write a room message')}
              aria-label={tr('Write a room message')}
              className="block max-h-[200px] min-h-8 flex-1 resize-none bg-transparent px-1 py-[5px] text-[14px] leading-[22px] text-ink outline-none placeholder:text-ink-muted"
            />
            <Button type="submit" size="sm" variant="primary" disabled={busy || text.trim().length < 1}>
              {tr('Send')}
            </Button>
          </div>
        </form>
      )}

      {manage && (
        <PeerRoomDialog
          mode="manage"
          room={room}
          peers={peers}
          busy={busy}
          onClose={() => setManage(false)}
          onCreate={() => undefined}
          onRename={(name) => void run(async () => {
            await getBridge()?.peerSync?.renameRoom({ roomId, name })
            setManage(false)
          })}
          onInvite={(peerId) => void run(() => getBridge()?.peerSync?.inviteRoom({ roomId, peerId }) ?? Promise.resolve())}
          onKick={(peerId) => void run(() => getBridge()?.peerSync?.kickRoom({ roomId, peerId }) ?? Promise.resolve())}
          onLeave={() => void run(async () => {
            await getBridge()?.peerSync?.leaveRoom({ roomId })
            setManage(false)
          })}
          onMute={(enabled) => void run(() => getBridge()?.peerSync?.muteRoom({ roomId, enabled }) ?? Promise.resolve())}
          onArchive={(enabled) => void run(() => getBridge()?.peerSync?.archiveRoom({ roomId, enabled }) ?? Promise.resolve())}
          onSetBots={(bots: PeerRoomBotDraft[]) => void run(() => getBridge()?.peerSync?.setRoomBots({ roomId, bots }) ?? Promise.resolve())}
        />
      )}
    </div>
  )
}

function RoomBubble({
  message,
  replyText,
  onReply,
  onForward
}: {
  message: PeerRoomMessageView
  replyText?: string
  onReply: () => void
  onForward: () => void
}) {
  const tr = useT()
  return (
    <div className={cn('flex w-full flex-col', message.mine ? 'items-end' : 'items-start')}>
      {(!message.mine || message.kind === 'bot') && (
        <span className="mb-1 flex items-center gap-1 px-1 text-[11px] font-medium text-ink-secondary">
          {message.kind === 'bot' && (
            <span className="grid size-4 place-items-center rounded-full bg-hover text-[8px] font-semibold text-ink">
              {platformGlyph(message.botPlatform ?? '')}
            </span>
          )}
          {message.kind === 'bot' && message.ownerName && message.botName
            ? tr(OWNER_BOT_LABEL, { 0: message.ownerName, 1: message.botName })
            : message.senderName}
          {message.kind === 'bot' && <span className="rounded bg-hover px-1 text-[9px] tracking-wide text-ink-muted">{tr('BOT')}</span>}
          <span className="text-status-attention">{message.trust === 'direct' ? tr('Direct verified') : tr('Verified via admin')}</span>
        </span>
      )}
      {message.forwardedFrom && (
        <p className="mb-1 max-w-[78%] truncate px-1 text-[11px] text-ink-muted">
          {tr('Forwarded message')} · {message.forwardedFrom.fromName}: {message.forwardedFrom.text}
        </p>
      )}
      {replyText && (
        <p className="mb-1 max-w-[78%] truncate px-1 text-[11px] text-ink-muted">{tr('Reply to message')}: {replyText}</p>
      )}
      <div
        className={cn(
          'max-w-[78%] rounded-[18px] px-3.5 py-2 text-[14px] leading-6 whitespace-pre-wrap break-words',
          message.mine ? 'bg-bubble-user text-canvas' : 'bg-bubble text-ink'
        )}
      >
        {message.text}
      </div>
      {!message.mine && (
        <span className="mt-1 px-1 text-[11px] text-status-attention">{tr('Untrusted room message')}</span>
      )}
      <div className="mt-1 flex gap-2 px-1 text-[11px]">
        <button type="button" className="text-ink-muted hover:underline" onClick={onReply}>{tr('Reply to message')}</button>
        <button type="button" className="text-ink-muted hover:underline" onClick={onForward}>{tr('Forward message')}</button>
      </div>
    </div>
  )
}

function BotChip({ bot }: { bot: PeerRoomBotView }) {
  const tr = useT()
  const label = tr(OWNER_BOT_LABEL, { 0: bot.ownerName, 1: bot.botName })
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-1 text-[11px] text-ink">
      {bot.avatar ? (
        <img src={bot.avatar} alt="" className="size-5 rounded-full object-cover" />
      ) : (
        <span className="grid size-5 place-items-center rounded-full bg-surface text-[9px] font-semibold">{platformGlyph(bot.platform)}</span>
      )}
      {label}
      <span className="text-ink-muted">{tr('BOT')}</span>
    </span>
  )
}

function platformGlyph(platform: string): string {
  return PLATFORMS.find((item) => item.id === platform)?.monogram ?? (platform.slice(0, 2).toUpperCase() || 'B')
}

function activeMention(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret)
  const at = upto.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/.test(upto[at - 1] ?? '')) return null
  const query = upto.slice(at + 1)
  if (query.length > 80 || query.includes('\n')) return null
  return { start: at, query }
}
