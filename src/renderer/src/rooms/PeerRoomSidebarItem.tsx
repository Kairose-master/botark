import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useRef, useState } from 'react'
import { Archive, ArchiveRestore, LogOut, Palette, Pencil, Pin, PinOff, Volume2, VolumeX } from 'lucide-react'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { MenuItem, MenuSeparator } from '@/components/ui/Menu'
import { formatShortTime } from '@/components/sidebar/BotListItem'
import { SidebarRow, type SidebarRowLayout } from '@/components/sidebar/SidebarRow'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { getBridge } from '@/lib/bridge'
import type { PeerRoomMessageView, PeerRoomView } from '@shared/peerSync'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { useBotStore } from '@/store/botStore'
import { RoomAvatarCluster } from './RoomAvatarCluster'
import { RoomAvatarEditorDialog } from './RoomAvatarEditorDialog'

function openSidebarPeerRoom(roomId: string, lastAt?: number) {
  useBotStore.setState({
    selectedBotId: null,
    settingsOpen: false,
    canvasOpen: false,
    webSessionOpen: false,
    webSessionTargetUrl: null
  })
  usePeerSelection.getState().selectRoom(roomId)
  usePeerRoomPrefs.getState().markRead(roomId, lastAt ?? Date.now())
}

/** PeerSync human group room rendered with the same Grok Bot row as workspace bots. */
export const PeerRoomSidebarItem = memo(function PeerRoomSidebarItem({
  room,
  transcript,
  layout = 'expanded'
}: {
  room: PeerRoomView
  transcript?: readonly PeerRoomMessageView[]
  layout?: SidebarRowLayout
}) {
  useDesktopLocale()
  const t = useT()
  const selectedRoomId = usePeerSelection((s) => s.selectedRoomId)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const canvasOpen = useBotStore((s) => s.canvasOpen)
  const selected = selectedRoomId === room.roomId && !settingsOpen && !canvasOpen
  const pinned = usePeerRoomPrefs((s) => s.pinned[room.roomId] === true)
  const lastRead = usePeerRoomPrefs((s) => s.lastRead[room.roomId] ?? 0)
  const appearance = usePeerRoomPrefs((s) => s.appearance[room.roomId])
  const togglePinned = usePeerRoomPrefs((s) => s.togglePinned)
  const setAppearance = usePeerRoomPrefs((s) => s.setAppearance)
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [leaveError, setLeaveError] = useState<string>()
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const rowRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const isCollapsed = layout === 'collapsed'
  const sync = getBridge()?.peerSync
  const messages = transcript ?? []
  const last = messages.at(-1)
  const unread = messages.filter((message) => message.direction === 'in' && message.at > lastRead).length
  const lastBody = last ? last.body.replace(/\s+/g, ' ').trim() : ''
  const preview = lastBody
    ? (last!.direction === 'out' ? t('You: {text}', { text: lastBody }) : lastBody)
    : undefined
  const fallback = room.conflict
    ? t('Roster conflict')
    : room.archived
      ? t('Archived')
      : room.muted
        ? t('Muted')
        : desktopCopy("{0} 位成员", "{0} Members", [room.members.length])
  const timeLabel = last?.at ? formatShortTime(last.at) : ''
  const canRename = Boolean(sync && room.role === 'admin' && !room.left && !room.conflict)

  const pseudoMembers = room.members.map((member) => ({
    botId: `peer:${member.peerId}`,
    accountId: '',
    platform: 'hermes' as const,
    name: member.label || member.peerId.slice(0, 8),
    cursor: 0
  }))

  const handleRenameDone = () => {
    setRenaming(false)
    const focus = () => rowRef.current?.focus()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus)
    else focus()
  }

  const titleEditor = (
    <InlineEdit
      value={room.title}
      label={desktopCopy("群组房间名称", "Group room name")}
      maxLength={80}
      className={layout === 'pinned' ? 'mt-1.5 h-7 px-1 text-center text-[12px] leading-4' : '-ml-1.5 text-[14px]'}
      onCommit={(name) => {
        const trimmed = name.trim()
        if (sync && trimmed && trimmed !== room.title) void sync.renameRoom(room.roomId, trimmed)
      }}
      onDone={handleRenameDone}
    />
  )

  const menuContent = (
    <>
      <MenuItem onSelect={() => togglePinned(room.roomId)}>
        {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
        {t(pinned ? 'Unpin' : 'Pin')}
      </MenuItem>
      {canRename && (
        <MenuItem
          onSelect={() => {
            setMenuOpen(false)
            setRenaming(true)
          }}
        >
          <Pencil aria-hidden /> {t('Rename')}
        </MenuItem>
      )}
      <MenuItem onSelect={() => setAvatarEditorOpen(true)}>
        <Palette aria-hidden /> {t('Room appearance')}
      </MenuItem>
      {sync && (
        <>
          <MenuSeparator />
          <MenuItem onSelect={() => void sync.setRoomMuted(room.roomId, !room.muted)}>
            {room.muted ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
            {t(room.muted ? 'Unmute room' : 'Mute room')}
          </MenuItem>
          <MenuItem onSelect={() => void sync.setRoomArchived(room.roomId, !room.archived)}>
            {room.archived ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}
            {t(room.archived ? 'Unarchive room' : 'Archive room')}
          </MenuItem>
        </>
      )}
      {sync && !room.left && (
        <>
          <MenuSeparator />
          <MenuItem
            danger
            className={cn(confirmLeave && 'bg-status-error/10 data-[highlighted]:bg-status-error/15')}
            onSelect={(event) => {
              if (!confirmLeave) {
                event.preventDefault()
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
            <LogOut aria-hidden /> {confirmLeave ? t('Confirm') : t('Leave room')}
          </MenuItem>
        </>
      )}
    </>
  )

  return (
    <div className={cn('relative', isCollapsed && 'shrink-0')}>
      <SidebarRow
        layout={layout}
        selected={selected}
        menuOpen={menuOpen}
        onMenuOpenChange={(open) => {
          setMenuOpen(open)
          if (!open) setConfirmLeave(false)
        }}
        menuTriggerLabel={t('Actions for {name}', { name: room.title })}
        menuContent={menuContent}
        menuContentClassName="min-w-48"
        renaming={renaming}
        title={room.title}
        titleNode={(
          <span className={cn('truncate text-[14px] leading-5 font-medium', room.archived || room.left ? 'text-ink-muted' : 'text-ink')}>
            {room.title}
          </span>
        )}
        titleEditor={titleEditor}
        timeLabel={layout === 'expanded' ? timeLabel : undefined}
        preview={layout === 'expanded' ? preview : undefined}
        fallback={fallback}
        unread={unread}
        avatar={(
          <RoomAvatarCluster
            members={pseudoMembers}
            size={layout === 'pinned' ? 'tile' : 'row'}
            ringClassName="ring-canvas"
            seed={`peer-room:${room.roomId}`}
            avatar={appearance?.avatar}
            avatarShape={appearance?.avatarShape}
            avatarColor={appearance?.avatarColor}
          />
        )}
        onClick={() => openSidebarPeerRoom(room.roomId, last?.at)}
        titleAttr={isCollapsed ? room.title : undefined}
        rowRef={rowRef}
        rootRef={rootRef}
      />
      {leaveError && (
        <p role="alert" className="px-2 pb-1 text-[11.5px] text-status-error">
          {leaveError}
        </p>
      )}
      <RoomAvatarEditorDialog
        open={avatarEditorOpen}
        onOpenChange={setAvatarEditorOpen}
        seed={`peer-room:${room.roomId}`}
        value={appearance ?? {}}
        onChange={(next) => setAppearance(room.roomId, next)}
      />
    </div>
  )
})
