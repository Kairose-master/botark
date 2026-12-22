import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { roomDisplayTitle } from './roomTitle'
import { memo, useRef, useState } from 'react'
import { Palette, Pencil, Pin, PinOff, Trash2 } from 'lucide-react'
import { ArkExportDocSvg } from '@/components/ui/ArkGlyphs'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { MenuItem, MenuSeparator } from '@/components/ui/Menu'
import { formatShortTime } from '@/components/sidebar/BotListItem'
import { SidebarRow, type SidebarRowLayout } from '@/components/sidebar/SidebarRow'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { isHumanRoomMessage, roomMediaPreview, stripFinalPrefix, type CollabRoom } from './model'
import { RoomAvatarCluster } from './RoomAvatarCluster'
import { RoomAvatarEditorDialog } from './RoomAvatarEditorDialog'
import { exportRoomMarkdownFile, NEW_ROOM_ID } from './roomExport'
import { applyDropOnRoom, isRoomDropDrag, showRoomDndNotice, useRoomDndNotice } from './roomDnd'
import {
  deleteRoom,
  markRoomRead,
  renameRoom,
  setRoomAvatar,
  setRoomCharacter,
  resetRoomAppearance,
  togglePinRoom,
  useRooms
} from './roomStore'

export { NEW_ROOM_ID }

/** Drop-target props so a bot / room member can be dragged onto a group chat. */
function useRoomDropTarget(roomId: string) {
  const [over, setOver] = useState(false)
  return {
    over,
    props: {
      onDragOver: (e: React.DragEvent<HTMLElement>) => {
        if (!isRoomDropDrag(e.dataTransfer.types)) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'copy'
        if (!over) setOver(true)
      },
      onDragLeave: (e: React.DragEvent<HTMLElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      },
      onDrop: (e: React.DragEvent<HTMLElement>) => {
        if (!isRoomDropDrag(e.dataTransfer.types)) return
        e.preventDefault()
        e.stopPropagation()
        setOver(false)
        showRoomDndNotice(applyDropOnRoom(roomId, e.dataTransfer))
      }
    }
  }
}

export function RoomDndNotice() {
  const notice = useRoomDndNotice((s) => s.notice)
  if (!notice) return null
  return (
    <div
      role="status"
      className={cn(
        'pointer-events-none fixed bottom-4 left-4 z-50 max-w-72 rounded-xl px-3 py-2 text-[12px] font-medium shadow-lg',
        notice.ok ? 'bg-ink text-canvas' : 'bg-status-error text-white'
      )}
    >
      {notice.message}
    </div>
  )
}

function openSidebarRoom(id: string) {
  const { settingsOpen, setSettingsOpen, selectBot } = useBotStore.getState()
  if (settingsOpen) setSettingsOpen(false)
  markRoomRead(id)
  selectBot(id)
}

/** Local collaboration room rendered with the same Grok Bot row as workspace bots. */
export const RoomSidebarItem = memo(function RoomSidebarItem({
  room,
  layout = 'expanded'
}: {
  room: CollabRoom
  layout?: SidebarRowLayout
}) {
  useDesktopLocale()
  const t = useT()
  const selected = useBotStore((s) => s.selectedBotId === room.id && !s.settingsOpen && !s.canvasOpen)
  const speaker = useRooms((s) => s.speakers[room.id])
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const rowRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const drop = useRoomDropTarget(room.id)
  const isCollapsed = layout === 'collapsed'
  const title = roomDisplayTitle(room)
  const lastMsg = room.messages.at(-1)
  const lastText = lastMsg ? stripFinalPrefix(lastMsg.text).replace(/\s+/g, ' ').trim() : ''
  const lastBody =
    lastText ||
    (lastMsg?.references?.length ? `📎 ${lastMsg.references[0]!.label}` : '') ||
    (lastMsg?.media?.length ? roomMediaPreview(lastMsg.media) : '')
  const preview = speaker
    ? `@${speaker}…`
    : lastMsg && lastBody
      ? (isHumanRoomMessage(lastMsg) ? t('You: {text}', { text: lastBody }) : lastBody)
      : undefined
  const fallback = room.finalId
    ? desktopCopy("已定稿", "Finalized")
    : desktopCopy("{0} 位成员", "{0} Members", [room.members.length])
  const timeLabel = !speaker && lastMsg?.createdAt ? formatShortTime(lastMsg.createdAt) : ''

  const handleRenameDone = () => {
    setRenaming(false)
    const focus = () => rowRef.current?.focus()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus)
    else focus()
  }

  const titleEditor = (
    <InlineEdit
      value={room.title}
      label={desktopCopy("群聊名称", "Group chat name")}
      maxLength={50}
      className={layout === 'pinned' ? 'mt-1.5 h-7 px-1 text-center text-[12px] leading-4' : '-ml-1.5 text-[14px]'}
      onCommit={(name) => renameRoom(room.id, name)}
      onDone={handleRenameDone}
    />
  )

  const menuContent = (
    <>
      <MenuItem onSelect={() => togglePinRoom(room.id)}>
        {room.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
        {t(room.pinned ? 'Unpin' : 'Pin')}
      </MenuItem>
      <MenuItem
        onSelect={() => {
          setMenuOpen(false)
          setRenaming(true)
        }}
      >
        <Pencil aria-hidden /> {t('Rename')}
      </MenuItem>
      <MenuItem onSelect={() => setAvatarEditorOpen(true)}>
        <Palette aria-hidden /> {t('Room appearance')}
      </MenuItem>
      <MenuItem
        disabled={room.messages.length === 0}
        onSelect={() => exportRoomMarkdownFile(room)}
      >
        <ArkExportDocSvg />
        {desktopCopy("导出 Markdown", "Export Markdown")}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        danger
        className={cn(confirmDelete && 'bg-status-error/10 data-[highlighted]:bg-status-error/15')}
        onSelect={(event) => {
          if (!confirmDelete) {
            event.preventDefault()
            setConfirmDelete(true)
            return
          }
          deleteRoom(room.id)
        }}
      >
        <Trash2 aria-hidden /> {confirmDelete ? t('Click again to delete') : t('Delete')}
      </MenuItem>
    </>
  )

  const row = (
    <SidebarRow
      layout={layout}
      selected={selected}
      menuOpen={menuOpen}
      onMenuOpenChange={(open) => {
        setMenuOpen(open)
        if (!open) setConfirmDelete(false)
      }}
      menuTriggerLabel={t('Actions for {name}', { name: title })}
      menuContent={menuContent}
      menuContentClassName="min-w-44"
      renaming={renaming}
      title={title}
      titleEditor={titleEditor}
      timeLabel={layout === 'expanded' ? timeLabel : undefined}
      preview={layout === 'expanded' ? preview : undefined}
      previewWorking={Boolean(speaker)}
      fallback={fallback}
      unread={room.unread}
      avatar={(
        <RoomAvatarCluster
          members={layout === 'expanded' ? room.members : room.members.slice(0, 2)}
          speakingName={speaker}
          size={layout === 'pinned' ? 'tile' : 'row'}
          ringClassName="ring-canvas"
          seed={room.id}
          avatar={room.avatar}
          avatarShape={room.avatarShape}
          avatarColor={room.avatarColor}
        />
      )}
      onClick={() => openSidebarRoom(room.id)}
      titleAttr={isCollapsed ? title : undefined}
      rowRef={rowRef}
      rootRef={rootRef}
    />
  )

  return (
    <div
      className={cn(
        'group/room relative',
        isCollapsed ? 'shrink-0' : undefined,
        drop.over && 'rounded-xl bg-accent-50/70 ring-2 ring-accent-500'
      )}
      {...(isCollapsed ? {} : drop.props)}
    >
      {drop.over && !isCollapsed && (
        <span className="pointer-events-none absolute top-1/2 right-9 z-10 -translate-y-1/2 rounded-md bg-accent-600 px-1.5 py-0.5 text-[10.5px] font-medium text-white">
          {desktopCopy("松开加入", "Drop to add")}
        </span>
      )}
      {row}
      <RoomAvatarEditorDialog
        open={avatarEditorOpen}
        onOpenChange={setAvatarEditorOpen}
        seed={room.id}
        value={{ avatar: room.avatar, avatarShape: room.avatarShape, avatarColor: room.avatarColor }}
        onChange={(next) => {
          if (!next.avatar && !next.avatarShape && !next.avatarColor) {
            resetRoomAppearance(room.id)
            return
          }
          if (next.avatar) setRoomAvatar(room.id, next.avatar)
          else {
            setRoomAvatar(room.id, undefined)
            setRoomCharacter(room.id, { shape: next.avatarShape, color: next.avatarColor })
          }
        }}
      />
    </div>
  )
})
