import type { PeerRoomMessageView, PeerRoomView as PeerRoomDto, PeerSyncPeerView } from '@shared/peerSync'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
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
  const scroller = useRef<HTMLDivElement>(null)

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

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  const replyTarget = room?.messages.find((message) => message.id === replyTo)
  const forwardTarget = room?.messages.find((message) => message.id === forwardId)

  return (
    <div className="flex h-full min-h-0 flex-col bg-main">
      <PaneHeader className="border-b border-line/70">
        <div className="no-drag min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink">{room?.name ?? tr('Group room')}</h1>
            {room?.muted && <span className="text-[11px] text-ink-muted">{tr('Mute room')}</span>}
            {room?.archived && <span className="text-[11px] text-ink-muted">{tr('Archive room')}</span>}
          </div>
          <p className="truncate text-[12px] text-ink-muted">{tr('Peer group room')}</p>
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
          <span key={member.peerId} className="shrink-0 rounded-full bg-hover px-2 py-1 text-[11px] text-ink">
            {member.displayName}
            <span className="ml-1 text-ink-muted">{member.trust === 'direct' ? tr('Direct verified') : tr('Verified via admin')}</span>
          </span>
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
          <div className="flex items-end gap-1 rounded-[22px] border border-line-strong bg-surface p-[7px] shadow-card focus-within:border-ink/20">
            <textarea
              value={text}
              rows={1}
              maxLength={8000}
              onChange={(event) => setText(event.target.value)}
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
      {!message.mine && (
        <span className="mb-1 px-1 text-[11px] font-medium text-ink-secondary">
          {message.senderName}
          <span className="ml-1 text-status-attention">{message.trust === 'direct' ? tr('Direct verified') : tr('Verified via admin')}</span>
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
