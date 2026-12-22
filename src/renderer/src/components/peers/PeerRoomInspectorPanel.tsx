import { useEffect, useState } from 'react'
import { Archive, ArchiveRestore, LogOut, Pencil, Plus, Volume2, VolumeX, X } from 'lucide-react'
import type { PeerIsolatedBotCatalog, PeerRoomView } from '@shared/peerSync'
import { Section } from '@/components/info/Section'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useT } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import { RoomAvatarEditorDialog } from '@/rooms/RoomAvatarEditorDialog'
import { usePeerRoomPrefs } from './peerRoomPrefs'

function AddMember({ room }: { room: PeerRoomView }) {
  const tr = useT()
  const state = usePeerSyncState()
  const [peerId, setPeerId] = useState('')
  const [error, setError] = useState<string>()
  const sync = getBridge()?.peerSync
  const taken = room.members.map((member) => member.peerId)
  const paired = (state?.peers ?? []).filter((peer) => peer.status === 'paired' && peer.remoteAccepted && !taken.includes(peer.peerId))
  const candidates = paired.filter((peer) => peer.caps.includes('room.v1'))
  const dmOnly = paired.filter((peer) => !peer.caps.includes('room.v1'))
  if (!sync || (candidates.length === 0 && dmOnly.length === 0)) return null
  return (
    <form
      className="mt-1 flex flex-col gap-2 text-[12px]"
      onSubmit={(event) => {
        event.preventDefault()
        if (peerId === '') return
        void sync.addRoomMember(room.roomId, peerId).then(() => {
          setPeerId('')
          setError(undefined)
        }).catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err))
        })
      }}
    >
      <label className="text-[11.5px] font-medium text-ink-secondary" htmlFor={`peer-add-${room.roomId}`}>
        {tr('Add member')}
      </label>
      <select
        id={`peer-add-${room.roomId}`}
        value={peerId}
        onChange={(event) => setPeerId(event.target.value)}
        className="h-8 w-full rounded-lg border border-line bg-main px-2 text-[12px] text-ink outline-none focus:border-ink/30"
      >
        <option value="">{tr('Select a paired desktop')}</option>
        {candidates.map((peer) => (
          <option key={peer.peerId} value={peer.peerId}>{peer.label || peer.peerId.slice(0, 8)}</option>
        ))}
        {dmOnly.map((peer) => (
          <option key={peer.peerId} value={peer.peerId} disabled>{peer.label || peer.peerId.slice(0, 8)}</option>
        ))}
      </select>
      {dmOnly.length > 0 && <p className="text-[11.5px] text-ink-muted">{tr('This desktop does not support group rooms')}</p>}
      <Button size="sm" type="submit" variant="primary" disabled={peerId === ''} className="self-start">
        {tr('Add member')}
      </Button>
      {error && <p role="alert" className="text-[11.5px] text-status-error">{error}</p>}
    </form>
  )
}

export function PeerRoomInspectorPanel({ roomId }: { roomId: string }) {
  useDesktopLocale()
  const tr = useT()
  const state = usePeerSyncState()
  const room = state?.rooms.find((item) => item.roomId === roomId)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const appearance = usePeerRoomPrefs((s) => s.appearance[roomId])
  const setAppearance = usePeerRoomPrefs((s) => s.setAppearance)
  const [renaming, setRenaming] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [leaveError, setLeaveError] = useState<string>()
  const sync = getBridge()?.peerSync
  // Defensive reset even if a caller mounts the inspector without a key.
  useEffect(() => {
    setRenaming(false)
    setAvatarEditorOpen(false)
    setConfirmLeave(false)
    setLeaveError(undefined)
  }, [roomId])
  if (!room) return null
  const online = !room.left && !room.adminRevoked && !room.conflict
  const canManage = Boolean(sync && room.role === 'admin' && online)
  const pseudoMembers = room.members.map((member) => ({
    botId: `peer:${member.peerId}`,
    accountId: '',
    platform: 'hermes' as const,
    name: member.label || member.peerId.slice(0, 8),
    cursor: 0
  }))
  const statusText = room.conflict
    ? tr('Roster conflict')
    : room.left
      ? tr('You left this room')
      : room.archived
        ? tr('Archived')
        : tr(room.bots.length > 0 ? 'Human messages and bots' : 'Human messages only')
  const unlinked = room.members.filter((member) => !member.linked).length
  const taken = new Set(room.members.map((member) => member.peerId))
  const addablePeers = (state?.peers ?? []).filter((peer) =>
    peer.status === 'paired' &&
    peer.remoteAccepted &&
    !taken.has(peer.peerId)
  )

  return (
    <>
      <PaneHeader className="pr-3">
        <IconButton
          label={tr('Close details')}
          shortcut={shortcutLabel('I')}
          className="no-drag ml-auto"
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <div className="min-h-0 flex-1 overflow-y-auto pb-5">
        <div className="flex items-center gap-3 px-4 pb-3">
          <button
            type="button"
            onClick={() => setAvatarEditorOpen(true)}
            aria-label={tr('Room appearance')}
            title={tr('Room appearance')}
            className="press-icon shrink-0 rounded-full"
          >
            <RoomAvatarCluster
              members={pseudoMembers}
              size="md"
              ringClassName="ring-main"
              seed={`peer-room:${room.roomId}`}
              avatar={appearance?.avatar}
              avatarShape={appearance?.avatarShape}
              avatarColor={appearance?.avatarColor}
            />
          </button>
          <RoomAvatarEditorDialog
            open={avatarEditorOpen}
            onOpenChange={setAvatarEditorOpen}
            seed={`peer-room:${room.roomId}`}
            value={appearance ?? {}}
            onChange={(next) => setAppearance(room.roomId, next)}
          />
          <div className="min-w-0 flex-1">
            {renaming && canManage ? (
              <InlineEdit
                value={room.title}
                label={desktopCopy("群组房间名称", "Group room name")}
                maxLength={80}
                className="h-7 text-[15px] font-semibold"
                onCommit={(next) => {
                  const trimmed = next.trim()
                  if (sync && trimmed && trimmed !== room.title) void sync.renameRoom(room.roomId, trimmed)
                }}
                onDone={() => setRenaming(false)}
              />
            ) : (
              <p className="truncate text-[15px] leading-5 font-semibold tracking-tight text-ink">{room.title}</p>
            )}
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-ink-secondary">
              <span
                aria-hidden
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  room.conflict ? 'bg-status-error' : room.archived || room.left ? 'bg-ink-muted/40' : 'bg-status-online'
                )}
              />
              <span className="truncate">{statusText}</span>
              <span className="truncate text-ink-muted">· {room.members.length}{desktopCopy(" 位成员", " Members")}</span>
            </p>
          </div>
          {canManage && (
            <IconButton label={tr('Rename room')} className="shrink-0" onClick={() => setRenaming(true)}>
              <Pencil />
            </IconButton>
          )}
        </div>

        {room.conflict && (
          <div role="alert" className="mx-4 mb-2 rounded-xl bg-status-error/10 px-3 py-2 text-[12px] text-status-error">
            <p className="font-medium">{tr('Roster conflict')}</p>
            <p className="mt-0.5 text-[11.5px]">{tr('Two different rosters were signed for this epoch. The first roster is kept.')}</p>
          </div>
        )}

        <Section title={tr('Room members')} count={room.members.length} flush>
          <ul className="flex flex-col gap-0.5 px-2 py-1">
            {room.members.map((member) => (
              <li key={member.peerId} className="flex items-center gap-2.5 rounded-xl px-2 py-1.5">
                <span className="grid size-7 shrink-0 place-items-center rounded-full bg-sunken text-[11px] font-semibold text-ink-secondary uppercase">
                  {(member.label || member.peerId).slice(0, 1)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-ink">{member.label || member.peerId.slice(0, 8)}</p>
                  <p className="truncate text-[11px] text-ink-muted">
                    {member.role === 'admin' ? tr('Admin') : tr('Room member')}
                    {!member.linked ? ` · ${tr('Not directly connected')}` : ''}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </Section>

        {sync && <RoomBotsSection room={room} canManage={canManage} />}

        {canManage && sync && addablePeers.length > 0 && (
          <Section title={tr('Add member')}>
            <AddMember room={room} />
          </Section>
        )}

        <Section title={desktopCopy('操作', 'Actions')}>
          <div className="flex flex-col gap-2 text-[12px]">
            {unlinked > 0 && room.role === 'admin' && (
              <p className="text-[11.5px] text-ink-muted">
                {tr('Some members are not directly connected. They may stop receiving this room after you leave.')}
              </p>
            )}
            {sync && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void sync.setRoomMuted(room.roomId, !room.muted)}
                >
                  {room.muted ? <Volume2 className="size-3.5" /> : <VolumeX className="size-3.5" />}
                  {room.muted ? tr('Unmute room') : tr('Mute room')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void sync.setRoomArchived(room.roomId, !room.archived)}
                >
                  {room.archived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
                  {room.archived ? tr('Unarchive room') : tr('Archive room')}
                </Button>
                {!room.left && (
                  <Button
                    size="sm"
                    variant={confirmLeave ? 'danger-confirm' : 'danger'}
                    onBlur={() => setConfirmLeave(false)}
                    onClick={() => {
                      if (!confirmLeave) {
                        setConfirmLeave(true)
                        return
                      }
                      setConfirmLeave(false)
                      setLeaveError(undefined)
                      void sync.leaveRoom(room.roomId).catch((err: unknown) => {
                        setLeaveError(err instanceof Error ? err.message : String(err))
                      })
                    }}
                  >
                    <LogOut className="size-3.5" />
                    {confirmLeave ? tr('Confirm') : tr('Leave room')}
                  </Button>
                )}
              </div>
            )}
            {leaveError && <p role="alert" className="text-[11.5px] text-status-error">{leaveError}</p>}
          </div>
        </Section>
      </div>
    </>
  )
}

function RoomBotsSection({ room, canManage }: { room: PeerRoomView; canManage: boolean }) {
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
  const showAttach = open && !room.archived
  if (room.bots.length === 0 && pending.length === 0 && !showAttach && !error) return null
  return (
    <Section title={tr('Bots')} count={room.bots.length} flush>
      {room.bots.length > 0 && (
        <ul className="flex flex-col gap-0.5 px-2 py-1">
          {room.bots.map((bot) => {
            const owned = local.some((item) => item.certId === bot.certId)
            return (
              <li key={bot.botRef} className="flex flex-col gap-1 rounded-xl px-2 py-1.5">
                <p className="truncate text-[12.5px] font-medium text-ink">{bot.displayName}</p>
                {open && (owned || canManage) && (
                  <div className="flex flex-wrap gap-1">
                    {owned && (
                      <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => run(`dispatch:${bot.certId}`, () => sync.dispatchBot(room.roomId, bot.certId))}>
                        {tr('Dispatch bot')}
                      </Button>
                    )}
                    {canManage && (
                      <>
                        <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => run(`recall:${bot.certId}`, () => sync.recallBot(room.roomId, bot.certId))}>
                          {tr('Recall bot')}
                        </Button>
                        <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => run(`revoke:${bot.certId}`, () => sync.revokeBotCert(room.roomId, bot.certId))}>
                          {tr('Revoke certificate')}
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {open && canManage && pending.map((bot) => (
        <div key={bot.certId} className="px-2 pb-1">
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => run(`admit:${bot.certId}`, () => sync.admitBot(room.roomId, bot.certId))}>
            <Plus className="size-3.5" />
            {tr('Admit bot')} · {bot.displayName}
          </Button>
        </div>
      ))}
      {error && <p role="alert" className="px-2 pb-1 text-[11.5px] text-status-error">{error}</p>}
      {showAttach && <div className="px-2 pb-2"><AttachBot roomId={room.roomId} /></div>}
    </Section>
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
      className="flex flex-col gap-2 text-[12px]"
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
      <label className="text-[11.5px] font-medium text-ink-secondary" htmlFor={`bot-name-${roomId}`}>
        {tr('Attach bot')}
      </label>
      <p className="text-[11.5px] text-ink-muted">{tr('Isolated PeerSync bots send one stateless reply. Adapters that keep history, tools, or files stay unavailable.')}</p>
      <input
        id={`bot-name-${roomId}`}
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={tr('Bot display name')}
        maxLength={80}
        className="h-8 w-full rounded-lg border border-line bg-main px-2 text-[12px] text-ink outline-none focus:border-ink/30"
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
          className="h-8 w-full rounded-lg border border-line bg-main px-2 text-[12px] text-ink outline-none focus:border-ink/30"
        >
          {catalog?.supported.map((item) => <option key={item.platformId} value={item.platformId}>{item.name}</option>)}
        </select>
      )}
      {accounts.length > 0 ? (
        <select
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
          aria-label={tr('Bot account')}
          className="h-8 w-full rounded-lg border border-line bg-main px-2 text-[12px] text-ink outline-none focus:border-ink/30"
        >
          {accounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
        </select>
      ) : (
        <input
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
          placeholder={tr('Bot account')}
          className="h-8 w-full rounded-lg border border-line bg-main px-2 text-[12px] text-ink outline-none focus:border-ink/30"
        />
      )}
      <Button size="sm" type="submit" variant="primary" disabled={name.trim() === '' || accountId === '' || !selected} className="self-start">
        {tr('Attach bot')}
      </Button>
      {accounts.length === 0 && <p className="text-[11.5px] text-ink-muted">{tr('No isolated bot account is connected')}</p>}
      {(catalog?.unsupported.length ?? 0) > 0 && (
        <details className="text-[11.5px] text-ink-muted">
          <summary>{tr('Unsupported adapters')}</summary>
          <ul className="mt-1 space-y-1">
            {catalog?.unsupported.map((item) => (
              <li key={item.platformId}>{item.name}: {item.reason}</li>
            ))}
          </ul>
        </details>
      )}
      {error && <p role="alert" className="text-[11.5px] text-status-error">{error}</p>}
    </form>
  )
}
