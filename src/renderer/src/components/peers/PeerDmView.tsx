import { Fragment, useEffect, useState } from 'react'
import type { PeerSyncPeerView } from '@shared/peerSync'
import { JumpToLatest, ReadUpToHere } from '@/components/chat/JumpToLatest'
import { MessageTime } from '@/components/chat/MessageTime'
import { firstUnreadId, useTranscriptFollow } from '@/components/chat/useTranscriptFollow'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { peerConversation, usePeerMessageFocus } from './peerFocus'
import { usePeerRoomPrefs } from './peerRoomPrefs'
import { markPeerDmReadIfViewing } from './peerRoomRead'

/** Human DM. Remote text is shown as a message, not routed through a bot or a collaboration room. */
export function PeerDmView({ peerId }: { peerId: string }) {
  const tr = useT()
  const state = usePeerSyncState()
  const peer = state?.peers.find((item) => item.peerId === peerId)
  const messages = state?.transcripts[peerId] ?? []
  const [body, setBody] = useState('')
  const [error, setError] = useState<string>()
  const conversation = peerConversation.dm(peerId)
  const list = useTranscriptFollow<HTMLDivElement>({
    items: messages.map((message) => ({ id: message.id, counts: message.direction === 'in' })),
    lastIsMine: messages.at(-1)?.direction === 'out',
    // Read once, before this visit marks the messages as read.
    initialMarker: () => firstUnreadId(messages, usePeerRoomPrefs.getState().lastRead[conversation])
  })
  usePeerMessageFocus(conversation, list.ref, list.following)
  const lastAt = messages.at(-1)?.at
  useEffect(() => {
    if (lastAt === undefined) return
    const markVisible = () => markPeerDmReadIfViewing(peerId, lastAt)
    markVisible()
    document.addEventListener('visibilitychange', markVisible)
    window.addEventListener('focus', markVisible)
    return () => {
      document.removeEventListener('visibilitychange', markVisible)
      window.removeEventListener('focus', markVisible)
    }
  }, [peerId, lastAt])
  if (!peer) {
    return <div className="grid h-full place-items-center text-[13px] text-ink-muted">{tr('This peer is no longer available')}</div>
  }
  const open = peer.status === 'paired' && peer.remoteAccepted
  const sync = getBridge()?.peerSync
  return (
    <div className="flex h-full min-h-0 flex-col bg-main">
      <header className="flex items-center justify-between border-b border-line px-4 py-3">
        <div>
          <h1 className="text-[15px] font-semibold text-ink">{peer.label || tr('Peer')}</h1>
          <p className="text-[12px] text-ink-secondary">
            {peer.sas ? `${tr('SAS')} ${peer.sas}` : tr('Waiting for the safety number')}
            {peer.connected ? ` · ${tr('Connected')}` : ''}
          </p>
        </div>
        <PeerActions peer={peer} />
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={list.ref} onScroll={list.onScroll} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {messages.map((message) => {
            const mine = message.direction === 'out'
            return (
              <Fragment key={message.id}>
                {list.markerId === message.id && <ReadUpToHere />}
                <div data-peer-message-id={message.id} tabIndex={-1} className={cn('flex flex-col gap-0.5', mine ? 'items-end' : 'items-start')}>
                  <div className={cn('max-w-[70%] rounded-2xl px-3 py-2 text-[13px] break-words', mine ? 'bg-accent-600 text-white' : 'bg-surface text-ink')}>
                    {message.body}
                  </div>
                  <MessageTime at={message.at} />
                </div>
              </Fragment>
            )
          })}
        </div>
        {list.away && <JumpToLatest unseen={list.unseen} onClick={list.jumpToLatest} />}
      </div>
      {!open && (
        <p className="px-4 pb-2 text-[12px] text-ink-secondary">{tr('DMs stay blocked until both owners Accept')}</p>
      )}
      <form
        className="flex gap-2 border-t border-line px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!sync || !open || body.trim() === '') return
          void sync.send(peer.peerId, body.trim()).then(() => {
            setBody('')
            setError(undefined)
          }).catch((err: unknown) => {
            setError(err instanceof Error ? err.message : String(err))
          })
        }}
      >
        <input
          value={body}
          onChange={(event) => setBody(event.target.value)}
          disabled={!open}
          placeholder={tr('Message')}
          className="h-10 min-w-0 flex-1 rounded-full border border-line bg-surface px-4 text-[14px] text-ink disabled:opacity-50"
        />
        <Button type="submit" variant="primary" disabled={!open || body.trim() === ''}>{tr('Send')}</Button>
      </form>
      {error && <p className="px-4 pb-3 text-[12px] text-status-error">{error}</p>}
    </div>
  )
}

function PeerActions({ peer }: { peer: PeerSyncPeerView }) {
  const tr = useT()
  const sync = getBridge()?.peerSync
  if (!sync) return null
  return (
    <div className="flex gap-2">
      {peer.status === 'pending' && (
        <>
          <Button size="sm" variant="primary" onClick={() => void sync.accept(peer.peerId)}>{tr('Accept')}</Button>
          <Button size="sm" onClick={() => void sync.decline(peer.peerId)}>{tr('Decline')}</Button>
        </>
      )}
      {peer.status !== 'revoked' && (
        <Button size="sm" variant="danger" onClick={() => void sync.revoke(peer.peerId)}>{tr('Revoke')}</Button>
      )}
    </div>
  )
}
