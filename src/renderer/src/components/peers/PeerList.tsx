import { usePeerSelection } from '@/services/peerSelection'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

/** Human peers, between bots and collaboration rooms. The peer id is not stored in `selectedBotId`. */
export function PeerList({ compact = false }: { compact?: boolean }) {
  const tr = useT()
  const state = usePeerSyncState()
  const selectedPeerId = usePeerSelection((s) => s.selectedPeerId)
  const selectedRoomId = usePeerSelection((s) => s.selectedRoomId)
  const selectPeer = usePeerSelection((s) => s.selectPeer)
  const selectRoom = usePeerSelection((s) => s.selectRoom)
  const setCreatingRoom = usePeerSelection((s) => s.setCreatingRoom)
  const setPairingOpen = usePeerSelection((s) => s.setPairingOpen)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const canvasOpen = useBotStore((s) => s.canvasOpen)
  const peerDmActive = !settingsOpen && !canvasOpen
  const peers = (state?.peers ?? []).filter((peer) => peer.status !== 'revoked')
  const rooms = state?.rooms ?? []
  const visibleRooms = rooms.filter((room) => !room.archived)
  const archivedRooms = rooms.filter((room) => room.archived)
  const highlighted = (peerId: string) => peerDmActive && selectedPeerId === peerId
  const roomHighlighted = (roomId: string) => peerDmActive && selectedRoomId === roomId
  const openSurface = () => {
    useBotStore.setState({
      selectedBotId: null,
      infoPanelOpen: false,
      settingsOpen: false,
      canvasOpen: false
    })
  }
  const openPeer = (peerId: string) => {
    openSurface()
    selectPeer(peerId)
  }
  const openRoom = (roomId: string) => {
    openSurface()
    selectRoom(roomId)
  }
  const openCreate = () => {
    openSurface()
    setCreatingRoom(true)
  }
  if (compact) {
    return (
      <div className="mt-1 flex max-h-[30%] w-full shrink-0 flex-col items-center gap-1 overflow-y-auto">
        {peers.map((peer) => (
          <button
            key={peer.peerId}
            type="button"
            className={cn(
              'no-drag press grid size-8 place-items-center rounded-full text-[11px] font-semibold',
              highlighted(peer.peerId) ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover'
            )}
            aria-label={peer.label || tr('Peer')}
            onClick={() => openPeer(peer.peerId)}
          >
            {(peer.label || tr('Peer')).slice(0, 1)}
          </button>
        ))}
        <button
          type="button"
          className="no-drag press grid size-8 place-items-center rounded-full text-[11px] font-semibold text-ink-secondary hover:bg-hover"
          aria-label={tr('Pair')}
          onClick={() => setPairingOpen(true)}
        >
          +
        </button>
        {visibleRooms.map((room) => (
          <button
            key={room.roomId}
            type="button"
            className={cn(
              'no-drag press grid size-8 place-items-center rounded-full text-[11px] font-semibold',
              roomHighlighted(room.roomId) ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover'
            )}
            aria-label={room.title}
            onClick={() => openRoom(room.roomId)}
          >
            {room.title.slice(0, 1)}
          </button>
        ))}
      </div>
    )
  }
  return (
    <section className="mt-2 flex shrink-0 flex-col">
      <div className="flex items-center justify-between px-2 pb-1">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{tr('Peers')}</h2>
        <button
          type="button"
          className="no-drag press rounded-full px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover"
          onClick={() => setPairingOpen(true)}
        >
          {tr('Pair')}
        </button>
      </div>
      <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
        {peers.length === 0 && (
          <p className="px-2 py-1 text-[12px] text-ink-muted">{tr('No paired desktops yet')}</p>
        )}
        {peers.map((peer) => (
          <button
            key={peer.peerId}
            type="button"
            onClick={() => openPeer(peer.peerId)}
            className={cn(
              'no-drag press flex h-8 items-center gap-2 rounded-xl px-2 text-left text-[13px]',
              highlighted(peer.peerId) ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <span className={cn('size-1.5 rounded-full', peer.connected ? 'bg-accent-600' : 'bg-ink-muted/40')} />
            <span className="min-w-0 flex-1 truncate">{peer.label || peer.peerId.slice(0, 8)}</span>
            {peer.status === 'pending' && <span className="text-[10px] text-ink-muted">{tr('Accept')}</span>}
          </button>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-between px-2 pb-1">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{tr('Group rooms')}</h2>
        <button
          type="button"
          className="no-drag press rounded-full px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover"
          onClick={openCreate}
        >
          {tr('New room')}
        </button>
      </div>
      <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
        {rooms.length === 0 && (
          <p className="px-2 py-1 text-[12px] text-ink-muted">{tr('No group rooms yet')}</p>
        )}
        {visibleRooms.map((room) => (
          <button
            key={room.roomId}
            type="button"
            onClick={() => openRoom(room.roomId)}
            className={cn(
              'no-drag press flex h-8 items-center gap-2 rounded-xl px-2 text-left text-[13px]',
              roomHighlighted(room.roomId) ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <span className="min-w-0 flex-1 truncate">{room.title}</span>
            {room.conflict && <span className="text-[10px] text-status-error">{tr('Roster conflict')}</span>}
            {room.muted && <span className="text-[10px] text-ink-muted">{tr('Muted')}</span>}
          </button>
        ))}
        {archivedRooms.length > 0 && (
          <p className="px-2 pt-2 text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{tr('Archived')}</p>
        )}
        {archivedRooms.map((room) => (
          <button
            key={room.roomId}
            type="button"
            onClick={() => openRoom(room.roomId)}
            className={cn(
              'no-drag press flex h-8 items-center gap-2 rounded-xl px-2 text-left text-[13px] text-ink-muted',
              roomHighlighted(room.roomId) ? 'bg-active text-ink' : 'hover:bg-hover'
            )}
          >
            <span className="min-w-0 flex-1 truncate">{room.title}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
