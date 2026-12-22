import { useEffect, useState } from 'react'
import type { PeerIsolatedBotCatalog, PeerRoomView as PeerRoom } from '@shared/peerSync'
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
            {tr(room.bots.length > 0 ? 'Human messages and bots' : 'Human messages only')}
            {room.muted ? ` · ${tr('Muted')}` : ''}
            {room.archived ? ` · ${tr('Archived')}` : ''}
          </p>
          {room.bots.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {room.bots.map((bot) => (
                <span key={bot.certId} className="rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] text-ink-secondary">
                  {bot.displayName}
                </span>
              ))}
            </div>
          )}
        </div>
        <RoomControls room={room} />
      </header>
      {room.conflict && (
        <div role="alert" className="border-b border-status-error/30 bg-status-error/10 px-4 py-2 text-[12px] text-status-error">
          <p className="font-medium">{tr('Roster conflict')}</p>
          <p>{tr('Two different rosters were signed for this epoch. The first roster is kept.')}</p>
        </div>
      )}
      <DecisionInbox roomId={room.roomId} />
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
                <p className="mb-1 text-[11px] text-ink-muted">{message.botName ?? names.get(message.from) ?? message.from.slice(0, 8)}</p>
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
          <BotDesk room={room} />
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
      {!room.left && (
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

function DecisionInbox({ roomId }: { roomId: string }) {
  const tr = useT()
  const state = usePeerSyncState()
  const approvals = (state?.botApprovals ?? []).filter((item) => item.roomId === roomId)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (approvals.length === 0) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [approvals.length])
  if (approvals.length === 0) return null
  const sync = getBridge()?.peerSync
  return (
    <div className="space-y-2 border-b border-line bg-surface/60 px-4 py-3">
      {approvals.map((approval) => {
        const seconds = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000))
        return (
          <article key={approval.approvalId} className="rounded-xl border border-line bg-main p-3">
            <h2 className="text-[12px] font-semibold text-ink">{tr('Decision inbox')}</h2>
            <p className="mt-1 text-[12px] text-ink-secondary">{approval.displayName}</p>
            <p className="mt-2 whitespace-pre-wrap break-words text-[13px] text-ink">{approval.body}</p>
            <p className="mt-2 text-[11px] text-ink-muted">{tr('Expires in {seconds}s', { seconds })}</p>
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                variant="primary"
                disabled={busy !== null}
                onClick={() => {
                  if (!sync || busy) return
                  setBusy(approval.approvalId)
                  void sync.approveBot(approval.approvalId, approval.nonce, approval.roomId, approval.rosterEpoch, approval.certId, approval.body).then(() => {
                    setError(undefined)
                  }).catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : String(err))
                  }).finally(() => setBusy(null))
                }}
              >
                {tr('Approve reply')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy !== null}
                onClick={() => {
                  if (!sync || busy) return
                  setBusy(approval.approvalId)
                  void sync.denyBot(approval.approvalId).then(() => {
                    setError(undefined)
                  }).catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : String(err))
                  }).finally(() => setBusy(null))
                }}
              >
                {tr('Deny reply')}
              </Button>
            </div>
            {error && <p className="mt-2 text-[12px] text-status-error">{error}</p>}
          </article>
        )
      })}
    </div>
  )
}

function BotDesk({ room }: { room: PeerRoom }) {
  const tr = useT()
  const state = usePeerSyncState()
  const sync = getBridge()?.peerSync
  const open = !room.left && !room.conflict
  const local = (state?.localBots ?? []).filter((bot) => bot.roomId === room.roomId)
  const pending = (state?.pendingBots ?? []).filter((bot) => bot.roomId === room.roomId)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  const run = (key: string, action: () => Promise<unknown>) => {
    if (!sync || busy) return
    setBusy(key)
    void action().then(() => {
      setError(undefined)
    }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err))
    }).finally(() => setBusy(null))
  }
  if (!sync) return null
  return (
    <div className="mt-4">
      <h2 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">{tr('Bots')}</h2>
      <ul className="mt-2 space-y-2">
        {room.bots.map((bot) => {
          const owned = local.some((item) => item.certId === bot.certId)
          return (
            <li key={bot.botRef} className="text-[12px] text-ink">
              <p className="truncate">{bot.displayName}</p>
              {open && owned && (
                <Button size="sm" className="mt-1" disabled={busy !== null} onClick={() => run(`dispatch:${bot.certId}`, () => sync.dispatchBot(room.roomId, bot.certId))}>{tr('Dispatch bot')}</Button>
              )}
              {open && room.role === 'admin' && (
                <div className="mt-1 flex flex-wrap gap-1">
                  <Button size="sm" disabled={busy !== null} onClick={() => run(`recall:${bot.certId}`, () => sync.recallBot(room.roomId, bot.certId))}>{tr('Recall bot')}</Button>
                  <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => run(`revoke:${bot.certId}`, () => sync.revokeBotCert(room.roomId, bot.certId))}>{tr('Revoke certificate')}</Button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {open && room.role === 'admin' && pending.map((bot) => (
        <Button key={bot.certId} size="sm" className="mt-2" disabled={busy !== null} onClick={() => run(`admit:${bot.certId}`, () => sync.admitBot(room.roomId, bot.certId))}>
          {tr('Admit bot')} · {bot.displayName}
        </Button>
      ))}
      {error && <p className="mt-2 text-[12px] text-status-error">{error}</p>}
      {open && <AttachBot roomId={room.roomId} />}
    </div>
  )
}

function AttachBot({ roomId }: { roomId: string }) {
  const tr = useT()
  const sync = getBridge()?.peerSync
  const [name, setName] = useState('')
  const [platformId, setPlatformId] = useState('')
  const [accountId, setAccountId] = useState('')
  const [catalog, setCatalog] = useState<PeerIsolatedBotCatalog | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!sync?.listIsolatedBots) return
    let alive = true
    void sync.listIsolatedBots().then((next) => {
      if (!alive) return
      setCatalog(next)
      const first = next.supported[0]
      setPlatformId((current) => current || first?.platformId || '')
      setAccountId((current) => current || first?.accounts[0]?.id || '')
    }).catch(() => undefined)
    return () => { alive = false }
  }, [sync])
  if (!sync) return null
  const selected = catalog?.supported.find((item) => item.platformId === platformId) ?? catalog?.supported[0]
  const accounts = selected?.accounts ?? []
  return (
    <form
      className="mt-3 space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (name.trim() === '' || accountId === '' || !selected) return
        void sync.attachBot(roomId, name.trim(), accountId, selected.platformId).then(() => {
          setName('')
          setError(undefined)
        }).catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err))
        })
      }}
    >
      <label className="block text-[11px] font-semibold uppercase tracking-wide text-ink-muted" htmlFor={`bot-name-${roomId}`}>
        {tr('Attach bot')}
      </label>
      <p className="text-[11px] text-ink-muted">{tr('Isolated PeerSync bots send one stateless reply. Adapters that keep history, tools, or files stay unavailable.')}</p>
      <input
        id={`bot-name-${roomId}`}
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={tr('Bot display name')}
        maxLength={80}
        className="h-8 w-full rounded-lg border border-line bg-surface px-2 text-[12px] text-ink"
      />
      {(catalog?.supported.length ?? 0) > 1 && (
        <select
          value={selected?.platformId ?? ''}
          onChange={(event) => {
            const next = catalog?.supported.find((item) => item.platformId === event.target.value)
            setPlatformId(event.target.value)
            setAccountId(next?.accounts[0]?.id ?? '')
          }}
          aria-label={tr('Bot platform')}
          className="h-8 w-full rounded-lg border border-line bg-surface px-2 text-[12px] text-ink"
        >
          {catalog?.supported.map((item) => <option key={item.platformId} value={item.platformId}>{item.name}</option>)}
        </select>
      )}
      {accounts.length > 0 ? (
        <select
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
          aria-label={tr('Bot account')}
          className="h-8 w-full rounded-lg border border-line bg-surface px-2 text-[12px] text-ink"
        >
          {accounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
        </select>
      ) : (
        <input
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
          placeholder={tr('Bot account')}
          className="h-8 w-full rounded-lg border border-line bg-surface px-2 text-[12px] text-ink"
        />
      )}
      <Button size="sm" type="submit" variant="primary" disabled={name.trim() === '' || accountId === '' || !selected}>{tr('Attach bot')}</Button>
      {accounts.length === 0 && <p className="text-[11px] text-ink-muted">{tr('No isolated bot account is connected')}</p>}
      {(catalog?.unsupported.length ?? 0) > 0 && (
        <details className="text-[11px] text-ink-muted">
          <summary>{tr('Unsupported adapters')}</summary>
          <ul className="mt-1 space-y-1">
            {catalog?.unsupported.map((item) => (
              <li key={item.platformId}>{item.name}: {item.reason}</li>
            ))}
          </ul>
        </details>
      )}
      {error && <p className="text-[12px] text-status-error">{error}</p>}
    </form>
  )
}
