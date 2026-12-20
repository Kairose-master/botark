import { usePeerSelection } from '@/services/peerSelection'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'

/** Human peers, between bots and collaboration rooms. Selecting one does not change `selectedBotId`. */
export function PeerList({ compact = false }: { compact?: boolean }) {
  const state = usePeerSyncState()
  const selectedPeerId = usePeerSelection((s) => s.selectedPeerId)
  const selectPeer = usePeerSelection((s) => s.selectPeer)
  const setPairingOpen = usePeerSelection((s) => s.setPairingOpen)
  const peers = (state?.peers ?? []).filter((peer) => peer.status !== 'revoked')
  if (compact) {
    return (
      <button
        type="button"
        className="no-drag press mt-1 grid size-8 place-items-center rounded-full text-[11px] font-semibold text-ink-secondary hover:bg-hover"
        aria-label={t('Peers')}
        onClick={() => setPairingOpen(true)}
      >
        {peers.length}
      </button>
    )
  }
  return (
    <section className="mt-2 flex min-h-0 flex-col">
      <div className="flex items-center justify-between px-2 pb-1">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{t('Peers')}</h2>
        <button
          type="button"
          className="no-drag press rounded-full px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover"
          onClick={() => setPairingOpen(true)}
        >
          {t('Pair')}
        </button>
      </div>
      <div className="flex flex-col gap-0.5">
        {peers.length === 0 && (
          <p className="px-2 py-1 text-[12px] text-ink-muted">{t('No paired desktops yet')}</p>
        )}
        {peers.map((peer) => (
          <button
            key={peer.peerId}
            type="button"
            onClick={() => selectPeer(peer.peerId)}
            className={cn(
              'no-drag press flex h-8 items-center gap-2 rounded-xl px-2 text-left text-[13px]',
              selectedPeerId === peer.peerId ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <span className={cn('size-1.5 rounded-full', peer.connected ? 'bg-accent-600' : 'bg-ink-muted/40')} />
            <span className="min-w-0 flex-1 truncate">{peer.label || peer.peerId.slice(0, 8)}</span>
            {peer.status === 'pending' && <span className="text-[10px] text-ink-muted">{t('Accept')}</span>}
          </button>
        ))}
      </div>
    </section>
  )
}
