import type { PeerRoomSummary, PeerSyncPeerView, PeerSyncStateView } from '@shared/peerSync'
import { useEffect, useState } from 'react'
import { Users, Waypoints } from 'lucide-react'
import { cn } from '@/lib/cn'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { usePeerUi } from '@/store/peerUiStore'
import { PeerRoomDialog } from '@/components/peers/PeerRoomDialog'

/**
 * Sidebar block between bots and rooms. Only paired humans are listed.
 * Local bots do not appear here and never receive these messages.
 */
export function PeerList() {
  const tr = useT()
  const collapsed = useBotStore((s) => s.sidebarCollapsed)
  const selectedPeerId = usePeerUi((s) => s.selectedPeerId)
  const selectedRoomId = usePeerUi((s) => s.selectedRoomId)
  const selectPeer = usePeerUi((s) => s.selectPeer)
  const selectRoom = usePeerUi((s) => s.selectRoom)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const [peers, setPeers] = useState<PeerSyncPeerView[]>([])
  const [rooms, setRooms] = useState<PeerRoomSummary[]>([])
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    let cancelled = false
    const apply = (state: PeerSyncStateView) => {
      if (cancelled) return
      setPeers(state.peers.filter((peer) => peer.status === 'paired' || peer.status === 'awaiting_sas'))
    }
    const loadRooms = () => {
      void sync.listRooms().then((next) => {
        if (!cancelled) setRooms(next.filter((room) => !room.left))
      }).catch(() => undefined)
    }
    void sync.getState().then(apply).catch(() => undefined)
    loadRooms()
    const offState = sync.onStateChanged((state) => {
      apply(state)
      loadRooms()
    })
    const offRoom = sync.onRoomChanged(() => loadRooms())
    return () => {
      cancelled = true
      offState()
      offRoom()
    }
  }, [])

  if (peers.length === 0 && rooms.length === 0) return null

  const open = (peerId: string) => {
    setSettingsOpen(false)
    selectPeer(peerId)
  }

  const openRoom = (roomId: string) => {
    setSettingsOpen(false)
    selectRoom(roomId)
  }

  const paired = peers.filter((peer) => peer.status === 'paired')

  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-1.5 py-1">
        <div className="my-1 h-px w-6 rounded-full bg-ink/10" aria-hidden />
        {rooms.map((room) => (
          <button
            key={room.roomId}
            type="button"
            title={room.name}
            aria-label={tr('Open peer room')}
            onClick={() => openRoom(room.roomId)}
            className={cn(
              'grid size-8 place-items-center rounded-lg text-[11px] font-semibold',
              selectedRoomId === room.roomId ? 'bg-active text-ink' : 'bg-hover text-ink-secondary hover:bg-active'
            )}
          >
            {room.name.slice(0, 1).toUpperCase()}
          </button>
        ))}
        {peers.map((peer) => (
          <button
            key={peer.peerId}
            type="button"
            title={peer.displayName}
            aria-label={tr('Open peer chat')}
            onClick={() => open(peer.peerId)}
            className={cn(
              'relative grid size-8 place-items-center rounded-full text-[11px] font-semibold',
              selectedPeerId === peer.peerId ? 'bg-active text-ink' : 'bg-hover text-ink-secondary hover:bg-active'
            )}
          >
            {peer.displayName.slice(0, 1).toUpperCase()}
            <span
              className={cn(
                'absolute right-0 bottom-0 size-2 rounded-full ring-2 ring-surface',
                peer.online ? 'bg-status-online' : 'bg-ink-muted'
              )}
              aria-hidden
            />
          </button>
        ))}
      </div>
    )
  }

  return (
    <section className="mt-2 flex min-h-0 flex-col" aria-label={tr('Peers')}>
      <div className="flex items-center gap-1.5 px-2 pb-1 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
        <Waypoints className="size-3.5" aria-hidden />
        {tr('Peers')}
      </div>
      {paired.length > 0 && (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="press mb-1 flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[12px] text-ink-secondary hover:bg-hover"
        >
          <Users className="size-3.5" aria-hidden />
          {tr('New peer room')}
        </button>
      )}
      {rooms.length > 0 && (
        <ul className="mb-1 flex flex-col gap-0.5" aria-label={tr('Peer rooms')}>
          {rooms.map((room) => {
            const selected = selectedRoomId === room.roomId
            return (
              <li key={room.roomId}>
                <button
                  type="button"
                  onClick={() => openRoom(room.roomId)}
                  className={cn(
                    'press flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left',
                    selected ? 'bg-active text-ink' : 'hover:bg-hover text-ink'
                  )}
                >
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-hover text-[12px] font-semibold text-ink">
                    {room.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{room.name}</span>
                    <span className="block truncate text-[11px] text-ink-muted">
                      {tr('Peer group room')}
                      {room.archived ? ` · ${tr('Archived')}` : ''}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <ul className="flex flex-col gap-0.5">
        {peers.map((peer) => {
          const selected = selectedPeerId === peer.peerId
          return (
            <li key={peer.peerId}>
              <button
                type="button"
                onClick={() => open(peer.peerId)}
                className={cn(
                  'press flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left',
                  selected ? 'bg-active text-ink' : 'hover:bg-hover text-ink'
                )}
              >
                <span className="relative grid size-8 shrink-0 place-items-center rounded-full bg-hover text-[12px] font-semibold text-ink">
                  {peer.displayName.slice(0, 1).toUpperCase()}
                  <span
                    className={cn(
                      'absolute right-0 bottom-0 size-2 rounded-full ring-2 ring-surface',
                      peer.online ? 'bg-status-online' : 'bg-ink-muted'
                    )}
                    aria-hidden
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{peer.displayName}</span>
                  <span className="block truncate text-[11px] text-ink-muted">
                    {peer.online ? tr('Online') : tr('Offline')}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {creating && (
        <PeerRoomDialog
          mode="create"
          room={null}
          peers={peers}
          busy={busy}
          onClose={() => setCreating(false)}
          onCreate={(name, peerIds) => {
            const sync = getBridge()?.peerSync
            if (!sync) return
            setBusy(true)
            void sync.createRoom({ name, peerIds }).then((created) => {
              setCreating(false)
              openRoom(created.roomId)
            }).catch(() => undefined).finally(() => setBusy(false))
          }}
          onRename={() => undefined}
          onInvite={() => undefined}
          onKick={() => undefined}
          onLeave={() => undefined}
          onMute={() => undefined}
          onArchive={() => undefined}
        />
      )}
    </section>
  )
}
