import type { PeerRoomView, PeerSyncPeerView } from '@shared/peerSync'
import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { useT } from '@/lib/i18n'

function trustLabel(tr: (text: string) => string, trust: 'direct' | 'via_admin'): string {
  return trust === 'direct' ? tr('Direct verified') : tr('Verified via admin')
}

export function PeerRoomDialog({
  mode,
  room,
  peers,
  busy,
  onClose,
  onCreate,
  onRename,
  onInvite,
  onKick,
  onLeave,
  onMute,
  onArchive
}: {
  mode: 'create' | 'manage'
  room: PeerRoomView | null
  peers: PeerSyncPeerView[]
  busy: boolean
  onClose: () => void
  onCreate: (name: string, peerIds: string[]) => void
  onRename: (name: string) => void
  onInvite: (peerId: string) => void
  onKick: (peerId: string) => void
  onLeave: () => void
  onMute: (enabled: boolean) => void
  onArchive: (enabled: boolean) => void
}) {
  const tr = useT()
  const [name, setName] = useState(room?.name ?? '')
  const [picked, setPicked] = useState<string[]>([])
  const [inviteId, setInviteId] = useState('')
  const paired = peers.filter((peer) => peer.status === 'paired')
  const inRoom = new Set(room?.members.map((member) => member.peerId) ?? [])
  const invitees = paired.filter((peer) => !inRoom.has(peer.peerId))

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-ink/30 px-4" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="peer-room-title"
        className="max-h-[80vh] w-full max-w-[440px] overflow-y-auto rounded-2xl border border-line bg-surface p-5 shadow-soft"
      >
        <div className="flex items-center gap-2">
          <h2 id="peer-room-title" className="text-[15px] font-semibold text-ink">
            {mode === 'create' ? tr('Create room') : tr('Manage room')}
          </h2>
          <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary">{tr('Experimental')}</span>
        </div>
        <label className="mt-4 block text-[12px] text-ink-muted" htmlFor="peer-room-name">{tr('Room name')}</label>
        <input
          id="peer-room-name"
          value={name}
          maxLength={64}
          onChange={(event) => setName(event.target.value)}
          className="mt-1 w-full rounded-xl border border-line bg-main px-3 py-2 text-[14px] text-ink outline-none"
        />
        {mode === 'create' ? (
          <fieldset className="mt-4">
            <legend className="text-[12px] text-ink-muted">{tr('Select paired peers')}</legend>
            <div className="mt-2 flex flex-col gap-1">
              {paired.length === 0 && <p className="text-[13px] text-ink-secondary">{tr('No peers yet')}</p>}
              {paired.map((peer) => (
                <label key={peer.peerId} className="flex items-center gap-2 rounded-lg px-1 py-1 text-[13px] text-ink">
                  <input
                    type="checkbox"
                    checked={picked.includes(peer.peerId)}
                    onChange={() => setPicked((current) => current.includes(peer.peerId)
                      ? current.filter((id) => id !== peer.peerId)
                      : [...current, peer.peerId])}
                  />
                  <span className="truncate">{peer.displayName}</span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : room && (
          <div className="mt-4">
            <p className="text-[12px] text-ink-muted">{tr('Members')}</p>
            <ul className="mt-2 flex flex-col gap-1">
              {room.members.map((member) => (
                <li key={member.peerId} className="flex items-center gap-2 rounded-lg px-1 py-1">
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
                    {member.displayName}
                    {member.admin ? ` · ${tr('Room admin')}` : ''}
                  </span>
                  <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[10px] text-ink-secondary">
                    {trustLabel(tr, member.trust)}
                  </span>
                  {room.selfAdmin && !member.self && (
                    <button type="button" className="text-[12px] text-status-error" onClick={() => onKick(member.peerId)} disabled={busy}>
                      {tr('Remove from room')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {room.selfAdmin && invitees.length > 0 && (
              <div className="mt-3 flex gap-2">
                <select
                  aria-label={tr('Invite to room')}
                  value={inviteId}
                  onChange={(event) => setInviteId(event.target.value)}
                  className="min-w-0 flex-1 rounded-xl border border-line bg-main px-2 py-1.5 text-[13px] text-ink"
                >
                  <option value="">{tr('Invite to room')}</option>
                  {invitees.map((peer) => (
                    <option key={peer.peerId} value={peer.peerId}>{peer.displayName}</option>
                  ))}
                </select>
                <Button size="sm" variant="secondary" disabled={busy || !inviteId} onClick={() => inviteId && onInvite(inviteId)}>
                  {tr('Invite to room')}
                </Button>
              </div>
            )}
            {room.proposals.length > 0 && (
              <ul className="mt-3 flex flex-col gap-1 text-[12px] text-ink-secondary">
                {room.proposals.map((proposal) => (
                  <li key={proposal.id}>{tr('Invite suggestion from {name}', { name: proposal.fromName })}</li>
                ))}
              </ul>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => onMute(!room.muted)}>
                {room.muted ? tr('Unmute room') : tr('Mute room')}
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => onArchive(!room.archived)}>
                {room.archived ? tr('Unarchive room') : tr('Archive room')}
              </Button>
            </div>
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          {mode === 'manage' && (
            <Button size="sm" variant="danger" disabled={busy} onClick={onLeave}>{tr('Leave room')}</Button>
          )}
          <Button size="sm" variant="secondary" disabled={busy} onClick={onClose}>{tr('Close')}</Button>
          {mode === 'create' ? (
            <Button size="sm" variant="primary" disabled={busy || name.trim().length < 1} onClick={() => onCreate(name.trim(), picked)}>
              {tr('Create room')}
            </Button>
          ) : (
            <Button size="sm" variant="primary" disabled={busy || name.trim().length < 1 || name.trim() === room?.name} onClick={() => onRename(name.trim())}>
              {tr('Rename room')}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
