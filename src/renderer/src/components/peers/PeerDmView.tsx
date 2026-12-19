import type { DmStatus, PeerDmView as PeerDmRow, PeerSyncPeerView } from '@shared/peerSync'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/Button'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { cn } from '@/lib/cn'
import { getBridge } from '@/lib/bridge'
import { useT, type TFn } from '@/lib/i18n'
import { usePeerUi } from '@/store/peerUiStore'

function statusLabel(tr: TFn, status: DmStatus): string {
  switch (status) {
    case 'queued':
      return tr('Queued')
    case 'sent':
      return tr('Sent')
    case 'delivered':
      return tr('Delivered')
    case 'read':
      return tr('Read')
    case 'failed':
      return tr('Failed')
  }
}

/**
 * Human-to-human DM. Remote text is rendered as plain text and labeled
 * untrusted. It is never handed to a local bot.
 */
export function PeerDmView({ peerId }: { peerId: string }) {
  const tr = useT()
  const selectPeer = usePeerUi((s) => s.selectPeer)
  const [peer, setPeer] = useState<PeerSyncPeerView | null>(null)
  const [rows, setRows] = useState<PeerDmRow[]>([])
  const [text, setText] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)

  const reload = useCallback(async () => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    const [state, messages] = await Promise.all([
      sync.getState(),
      sync.listDm({ peerId })
    ])
    const found = state.peers.find((item) => item.peerId === peerId) ?? null
    setPeer(found)
    if (!found || (found.status !== 'paired' && found.status !== 'awaiting_sas')) selectPeer(null)
    setRows(messages)
    if (state.readReceipts) void sync.markRead({ peerId }).catch(() => undefined)
  }, [peerId, selectPeer])

  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    let cancelled = false
    void reload().catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    })
    const offState = sync.onStateChanged(() => {
      void reload().catch(() => undefined)
    })
    const offDm = sync.onDmChanged((event) => {
      if (event.peerId === peerId) void reload().catch(() => undefined)
    })
    return () => {
      cancelled = true
      offState()
      offDm()
    }
  }, [peerId, reload])

  useEffect(() => {
    const node = scroller.current
    if (!node) return
    node.scrollTop = node.scrollHeight
  }, [rows.length])

  const send = async () => {
    const sync = getBridge()?.peerSync
    const body = text
    if (!sync || body.trim().length < 1 || busy) return
    setBusy(true)
    setError(undefined)
    setText('')
    try {
      await sync.sendDm({ peerId, text: body })
      await reload()
    } catch (err) {
      setText(body)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const retry = async (id: string) => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    setError(undefined)
    try {
      await sync.retryDm({ peerId, id })
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  const name = peer?.displayName ?? peerId

  return (
    <div className="flex h-full min-h-0 flex-col bg-main">
      <PaneHeader className="border-b border-line/70">
        <div className="no-drag min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink">{name}</h1>
            <span className={cn('size-2 rounded-full', peer?.online ? 'bg-status-online' : 'bg-ink-muted')} aria-hidden />
            <span className="text-[12px] text-ink-secondary">{peer?.online ? tr('Online') : tr('Offline')}</span>
          </div>
          <p className="truncate text-[12px] text-ink-muted">{tr('Human DM')}</p>
        </div>
      </PaneHeader>

      <div className="border-b border-status-attention/30 bg-status-attention/10 px-4 py-2 text-[12.5px] text-ink">
        {tr('Remote · untrusted')}
        <span className="mt-0.5 block text-ink-secondary">
          {tr('This message is from a remote peer, not a local bot.')}
        </span>
      </div>

      <div ref={scroller} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4">
        {rows.length === 0 && (
          <p className="m-auto text-[13px] text-ink-muted">{tr('No peer messages yet')}</p>
        )}
        {rows.map((row) => {
          const mine = row.direction === 'out'
          return (
            <div key={row.id} className={cn('flex w-full flex-col', mine ? 'items-end' : 'items-start')}>
              {!mine && (
                <span className="mb-1 px-1 text-[11px] font-medium text-status-attention">
                  {tr('Untrusted remote message')}
                </span>
              )}
              <div
                className={cn(
                  'max-w-[78%] rounded-[18px] px-3.5 py-2 text-[14px] leading-6 whitespace-pre-wrap break-words',
                  mine ? 'bg-bubble-user text-canvas' : 'bg-bubble text-ink',
                  row.status === 'failed' && 'bg-status-error/10 text-ink ring-1 ring-status-error/30'
                )}
              >
                {row.text}
              </div>
              <div className={cn('mt-1 flex items-center gap-2 px-1 text-[11px] text-ink-muted', mine && 'flex-row-reverse')}>
                <span>{statusLabel(tr, row.status)}</span>
                {row.status === 'failed' && (
                  <button type="button" className="text-accent-600 hover:underline" onClick={() => void retry(row.id)}>
                    {tr('Retry send')}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {error && (
        <p role="alert" className="px-4 pb-1 text-[12px] text-status-error">{tr(error)}</p>
      )}
      {!peer?.online && (
        <p className="px-4 pb-1 text-[12px] text-ink-secondary">
          {tr('Peer is offline. This message waits until they reconnect.')}
        </p>
      )}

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
            placeholder={tr('Write a peer message')}
            aria-label={tr('Write a peer message')}
            className="block max-h-[200px] min-h-8 flex-1 resize-none bg-transparent px-1 py-[5px] text-[14px] leading-[22px] text-ink outline-none placeholder:text-ink-muted"
          />
          <Button type="submit" size="sm" variant="primary" disabled={busy || text.trim().length < 1}>
            {tr('Send')}
          </Button>
        </div>
      </form>
    </div>
  )
}
