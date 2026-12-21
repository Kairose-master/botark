import { useState } from 'react'
import type { PeerRoomView as PeerRoom } from '@shared/peerSync'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerSelection } from '@/services/peerSelection'

/** Human PeerSync room. Remote text stays in this view and never enters a collaboration room. */
export function PeerRoomView({ roomId }: { roomId?: string }) {
  const tr = useT()
  const state = usePeerSyncState()
  const selectRoom = usePeerSelection((s) => s.selectRoom)
  const room = roomId ? state?.rooms.find((item) => item.roomId === roomId) : undefined
  if (!roomId) return <CreateRoom onCreated={selectRoom} />
  if (!room) {
    return <div className="grid h-full place-items-center text-[13px] text-ink-muted">{tr('This room is no longer available')}</div>
  }
  return <RoomConversation room={room} />
}

function CreateRoom({ onCreated }: { onCreated: (roomId: string) => void }) {
  const tr = useT()
  const [title, setTitle] = useState('')
  const [error, setError] = useState<string>()
  const sync = getBridge()?.peerSync
  return (
    <form
      className="mx-auto flex h-full w-full max-w-md flex-col justify-center gap-3 px-6"
      onSubmit={(event) => {
        event.preventDefault()
        if (!sync || title.trim() === '') return
        void sync.createRoom(title.trim()).then((created) => {
          onCreated(created.roomId)
        }).catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err))
        })
      }}
    >
      <h1 className="text-[18px] font-semibold text-ink">{tr('New room')}</h1>
      <p className="text-[13px] text-ink-secondary">{tr('Human messages only')}</p>
      <input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        placeholder={tr('Room title')}
        maxLength={80}
        className="h-10 rounded-full border border-line bg-surface px-4 text-[14px] text-ink"
      />
      <Button type="submit" variant="primary" disabled={title.trim() === ''}>{tr('Create room')}</Button>
      {error && <p className="text-[12px] text-status-error">{error}</p>}
    </form>
  )
}

function RoomConversation({ room }: { room: PeerRoom }) {
  const tr = useT()
  const state = usePeerSyncState()
  const messages = state?.roomTranscripts[room.roomId] ?? []
  const [body, setBody] = useState('')
  const [error, setError] = useState<string>()
  const sync = getBridge()?.peerSync
  const open = !room.left && !room.adminRevoked && !room.conflict
  const names = new Map(room.members.map((member) => [member.peerId, member.label || member.peerId.slice(0, 8)]))
  return (
    <div className="flex h-full min-h-0 flex-col bg-main">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h1 className="truncate text-[15px] font-semibold text-ink">{room.title}</h1>
          <p className="text-[12px] text-ink-secondary">
            {tr('Human messages only')}
            {room.muted ? ` · ${tr('Muted')}` : ''}
            {room.archived ? ` · ${tr('Archived')}` : ''}
          </p>
        </div>
        <RoomControls room={room} />
      </header>
      {room.conflict && (
        <div role="alert" className="border-b border-status-error/30 bg-status-error/10 px-4 py-2 text-[12px] text-status-error">
          <p className="font-medium">{tr('Roster conflict')}</p>
          <p>{tr('Two different rosters were signed for this epoch. The first roster is kept.')}</p>
        </div>
      )}
      {room.left && <p className="px-4 py-2 text-[12px] text-ink-secondary">{tr('You left this room')}</p>}
      {room.adminRevoked && <p className="px-4 py-2 text-[12px] text-ink-secondary">{tr('The room admin was revoked')}</p>}
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {messages.map((message) => (
            <div
              key={message.id}
              className={message.direction === 'out' ? 'ml-auto max-w-[70%] rounded-2xl bg-accent-600 px-3 py-2 text-[13px] text-white' : 'max-w-[70%] rounded-2xl bg-surface px-3 py-2 text-[13px] text-ink'}
            >
              {message.direction === 'in' && (
                <p className="mb-1 text-[11px] text-ink-muted">{names.get(message.from) ?? message.from.slice(0, 8)}</p>
              )}
              <p className="whitespace-pre-wrap break-words">{message.body}</p>
            </div>
          ))}
        </div>
        <aside className="hidden w-56 shrink-0 overflow-y-auto border-l border-line px-3 py-3 sm:block">
          <h2 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{tr('Room members')}</h2>
          <ul className="mt-2 space-y-1">
            {room.members.map((member) => (
              <li key={member.peerId} className="truncate text-[12px] text-ink">
                {member.label || member.peerId.slice(0, 8)}
                <span className="text-ink-muted"> · {member.role === 'admin' ? tr('Admin') : tr('Room member')}</span>
              </li>
            ))}
          </ul>
          {room.bots.length > 0 && (
            <>
              <h2 className="mt-4 text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{tr('Bots')}</h2>
              <ul className="mt-2 space-y-1">
                {room.bots.map((bot) => (
                  <li key={bot.botRef} className="truncate text-[12px] text-ink">{bot.displayName}</li>
                ))}
              </ul>
            </>
          )}
          {room.role === 'admin' && !room.left && !room.conflict && <AddMember roomId={room.roomId} taken={room.members.map((member) => member.peerId)} />}
        </aside>
      </div>
      <form
        className="flex gap-2 border-t border-line px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!sync || !open || body.trim() === '') return
          void sync.sendRoom(room.roomId, body.trim()).then(() => {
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

function RoomControls({ room }: { room: PeerRoom }) {
  const tr = useT()
  const sync = getBridge()?.peerSync
  const [title, setTitle] = useState(room.title)
  const [renaming, setRenaming] = useState(false)
  if (!sync) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      {room.role === 'admin' && !room.left && !room.conflict && renaming && (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void sync.renameRoom(room.roomId, title.trim()).then(() => setRenaming(false))
          }}
        >
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={80}
            className="h-7 rounded-full border border-line bg-surface px-3 text-[12px] text-ink"
          />
          <Button size="sm" type="submit" variant="primary">{tr('Rename room')}</Button>
        </form>
      )}
      {room.role === 'admin' && !room.left && !room.conflict && !renaming && (
        <Button size="sm" onClick={() => setRenaming(true)}>{tr('Rename room')}</Button>
      )}
      <Button size="sm" onClick={() => void sync.setRoomMuted(room.roomId, !room.muted)}>
        {room.muted ? tr('Unmute room') : tr('Mute room')}
      </Button>
      <Button size="sm" onClick={() => void sync.setRoomArchived(room.roomId, !room.archived)}>
        {room.archived ? tr('Unarchive room') : tr('Archive room')}
      </Button>
      {room.role === 'admin' && !room.left && room.members.some((member) => !member.linked) && (
        <p className="basis-full text-[12px] text-ink-secondary">{tr('Some members are not directly connected. They may stop receiving this room after you leave.')}</p>
      )}
      {!room.left && !room.conflict && (
        <Button size="sm" variant="danger" onClick={() => void sync.leaveRoom(room.roomId)}>{tr('Leave room')}</Button>
      )}
    </div>
  )
}

function AddMember({ roomId, taken }: { roomId: string; taken: readonly string[] }) {
  const tr = useT()
  const state = usePeerSyncState()
  const [peerId, setPeerId] = useState('')
  const [error, setError] = useState<string>()
  const sync = getBridge()?.peerSync
  const paired = (state?.peers ?? []).filter((peer) => peer.status === 'paired' && peer.remoteAccepted && !taken.includes(peer.peerId))
  const candidates = paired.filter((peer) => peer.caps.includes('room.v1'))
  const dmOnly = paired.filter((peer) => !peer.caps.includes('room.v1'))
  if (!sync || (candidates.length === 0 && dmOnly.length === 0)) return null
  return (
    <form
      className="mt-4 space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (peerId === '') return
        void sync.addRoomMember(roomId, peerId).then(() => {
          setPeerId('')
          setError(undefined)
        }).catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err))
        })
      }}
    >
      <label className="block text-[11px] font-semibold uppercase tracking-wide text-ink-muted" htmlFor={`add-${roomId}`}>
        {tr('Add member')}
      </label>
      <select
        id={`add-${roomId}`}
        value={peerId}
        onChange={(event) => setPeerId(event.target.value)}
        className="h-8 w-full rounded-lg border border-line bg-surface px-2 text-[12px] text-ink"
      >
        <option value="">{tr('Select a paired desktop')}</option>
        {candidates.map((peer) => (
          <option key={peer.peerId} value={peer.peerId}>{peer.label || peer.peerId.slice(0, 8)}</option>
        ))}
        {dmOnly.map((peer) => (
          <option key={peer.peerId} value={peer.peerId} disabled>{peer.label || peer.peerId.slice(0, 8)}</option>
        ))}
      </select>
      {dmOnly.length > 0 && <p className="text-[12px] text-ink-muted">{tr('This desktop does not support group rooms')}</p>}
      <Button size="sm" type="submit" variant="primary" disabled={peerId === ''}>{tr('Add member')}</Button>
      {error && <p className="text-[12px] text-status-error">{error}</p>}
    </form>
  )
}
