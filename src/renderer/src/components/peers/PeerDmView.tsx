import { useState } from 'react'
import type { PeerSyncPeerView } from '@shared/peerSync'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerDmDrafts } from './peerDmDrafts'
import { PeerDmQueue } from './PeerDmQueue'

/** Human DM. Remote text is shown as a message, not routed through a bot or a collaboration room. */
export function PeerDmView({ peerId }: { peerId: string }) {
  const tr = useT()
  const state = usePeerSyncState()
  const peer = state?.peers.find((item) => item.peerId === peerId)
  const messages = state?.transcripts[peerId] ?? []
  const draft = usePeerDmDrafts((drafts) => drafts.drafts[peerId])
  const body = draft?.text ?? ''
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()
  if (!peer) {
    return <div className="grid h-full place-items-center text-[13px] text-ink-muted">{tr('This peer is no longer available')}</div>
  }
  const open = peer.status === 'paired' && peer.remoteAccepted
  const sync = getBridge()?.peerSync
  const outbox = peer.dmOutbox
  const full = outbox?.remaining === 0
  const fullNotice = tr('The queue is full. Your draft is kept.')
  const send = async () => {
    if (!sync || !open || sending || full || !draft || body.trim() === '') return
    setSending(true)
    setError(undefined)
    try {
      await sync.send(peerId, body.trim())
      usePeerDmDrafts.getState().clearSent(peerId, draft)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message.includes('PeerSync outbox is full') ? fullNotice : message)
    } finally {
      setSending(false)
    }
  }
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
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
        {messages.map((message) => (
          <div
            key={message.id}
            className={message.direction === 'out' ? 'ml-auto max-w-[70%] rounded-2xl bg-accent-600 px-3 py-2 text-[13px] text-white' : 'max-w-[70%] rounded-2xl bg-surface px-3 py-2 text-[13px] text-ink'}
          >
            {message.body}
          </div>
        ))}
      </div>
      {!open && (
        <p className="px-4 pb-2 text-[12px] text-ink-secondary">{tr('DMs stay blocked until both owners Accept')}</p>
      )}
      {open && outbox && (!peer.connected || full || outbox.pending.length > 0) && (
        <PeerDmQueue peerId={peerId} outbox={outbox} cancel={sync?.cancelDm} />
      )}
      <form
        className="flex gap-2 border-t border-line px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <input
          value={body}
          onChange={(event) => usePeerDmDrafts.getState().setDraft(peerId, event.target.value)}
          disabled={!open}
          placeholder={tr('Message')}
          className="h-10 min-w-0 flex-1 rounded-full border border-line bg-surface px-4 text-[14px] text-ink disabled:opacity-50"
        />
        <Button type="submit" variant="primary" disabled={!open || sending || full || body.trim() === ''}>{tr('Send')}</Button>
      </form>
      {error && !(full && error === fullNotice) && <p role="alert" className="px-4 pb-3 text-[12px] text-status-error">{error}</p>}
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
