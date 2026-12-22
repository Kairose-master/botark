import { memo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { ConnectionStatus } from '@adapters/types'
import { FolderInput, Pin, PinOff, Palette, Pencil, Trash2 } from 'lucide-react'
import { BotAvatar } from '@/components/ui/Avatar'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { previewTextSnippet } from '@/lib/format'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotActivity, ChatMessage } from '@/types'
import { t } from '@/lib/i18n'
import { SidebarRow, type SidebarRowLayout } from './SidebarRow'

export type BotRowLayout = SidebarRowLayout

interface BotListItemProps {
  bot: Bot
  status: ConnectionStatus
  last: ChatMessage | undefined
  typing: boolean
  activity?: BotActivity
  selected: boolean
  layout?: BotRowLayout
  onSelect: (botId: string) => void
}

function activityPhrase(activity: BotActivity | undefined): string {
  if (!activity) return ''
  const emoji = activity.emoji ? `${activity.emoji} ` : ''
  if (activity.text) return `${emoji}${activity.text}`
  if (activity.busy) return `${emoji}${t('Working…')}`
  return ''
}

const shortDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })

export function formatShortTime(ts?: number): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  const min = Math.floor(diff / 60_000)
  if (min < 1) return t('now')
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d`
  return shortDateFormatter.format(ts)
}

/** One line under the name: live activity, else latest message. */
function previewText(
  last: ChatMessage | undefined,
  typing: boolean,
  activity: BotActivity | undefined
): string {
  const live = activityPhrase(activity)
  if (live) return live
  if (typing) return t('Typing…')
  if (!last) return ''
  const text = previewTextSnippet(last.text)
  const body =
    text ||
    (last.attachments?.length ? `📎 ${last.attachments[0]!.name}` : '') ||
    (last.media?.length ? `📎 ${last.media[0]!.name || last.media[0]!.path || 'Attachment'}` : '') ||
    (last.tools?.length ? `🔧 ${last.tools[0]!.name}` : '')
  return last.role === 'user' ? t('You: {text}', { text: body }) : body
}

export const BotListItem = memo(function BotListItem({
  bot,
  status,
  last,
  typing,
  activity,
  selected,
  layout = 'expanded',
  onSelect
}: BotListItemProps) {
  const renameBot = useBotStore((s) => s.renameBot)
  const removeBot = useBotStore((s) => s.removeBot)
  const groups = useBotStore((s) => s.groups)
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup)
  const togglePinBot = useBotStore((s) => s.togglePinBot)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [gaze, setGaze] = useState<[number, number] | null>(null)
  const [pokeSignal, setPokeSignal] = useState(0)
  const rowRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const isPinnedTile = layout === 'pinned'
  const isCollapsedRail = layout === 'collapsed'

  const preview = previewText(last, typing, activity)
  const live = Boolean(activityPhrase(activity))
  const isWorking = typing || live
  const timeLabel = !isWorking && last?.createdAt ? formatShortTime(last.createdAt) : ''
  // Only a bot created a moment ago rises into the list; startup stays still.
  const [fresh] = useState(() => Date.now() - bot.createdAt < 3000)

  // Grok Bot `attachMarkHoverGaze`: calculate pointer vector relative to the mark on row hover
  // Note: Grok Bot's `fa(rect, point, 0.5)` uses `-y` (up is +1, down is -1)!
  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const mark = e.currentTarget.querySelector('.sand-grok-bot-mark')
    const rect = (mark ?? e.currentTarget).getBoundingClientRect()
    const span = Math.max(rect.width, 1) * 0.5
    const gx = Math.max(-1, Math.min(1, (e.clientX - (rect.left + rect.width / 2)) / span))
    const gy = Math.max(-1, Math.min(1, -(e.clientY - (rect.top + rect.height / 2)) / span))
    setGaze([gx, gy])
  }

  const handlePointerLeave = () => {
    setGaze(null)
  }

  const handleSelect = () => {
    setPokeSignal((n) => n + 1)
    onSelect(bot.id)
  }

  const handleRenameDone = () => {
    setRenaming(false)
    requestAnimationFrame(() => rowRef.current?.focus())
  }

  const titleEditor = (
    <InlineEdit
      value={bot.name}
      label={t('Bot name')}
      className={isPinnedTile ? 'mt-1.5 h-7 px-1 text-center text-[12px] leading-4' : '-ml-1.5 text-[14px]'}
      onCommit={(name) => renameBot(bot.id, name)}
      onDone={handleRenameDone}
    />
  )

  const menuContent = (
    <>
      <MenuItem onSelect={() => togglePinBot(bot.id)}>
        {bot.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />} {bot.pinned ? t('Unpin') : t('Pin')}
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
        <Palette aria-hidden /> {t('Bot appearance')}
      </MenuItem>
      {groups.length > 1 && (
        <>
          <MenuSeparator />
          <MenuLabel>{t('Move to section')}</MenuLabel>
          {groups
            .filter((g) => g.id !== bot.groupId)
            .map((g) => (
              <MenuItem key={g.id} onSelect={() => moveBotToGroup(bot.id, g.id)}>
                <FolderInput aria-hidden /> {g.name || t('Unallocated')}
              </MenuItem>
            ))}
        </>
      )}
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
          void removeBot(bot.id)
        }}
      >
        <Trash2 aria-hidden /> {confirmDelete ? t('Click again to delete') : t('Delete bot')}
      </MenuItem>
    </>
  )

  return (
    <>
      <SidebarRow
        layout={layout}
        selected={selected}
        menuOpen={menuOpen}
        onMenuOpenChange={(open) => {
          setMenuOpen(open)
          if (!open) setConfirmDelete(false)
        }}
        menuTriggerLabel={`Actions for ${bot.name}`}
        menuContent={menuContent}
        menuContentClassName="min-w-48"
        renaming={renaming}
        title={bot.name}
        titleEditor={titleEditor}
        timeLabel={isPinnedTile || isCollapsedRail ? undefined : timeLabel}
        preview={isPinnedTile || isCollapsedRail ? undefined : preview}
        previewWorking={isWorking}
        fallback={status === 'offline' ? t('Offline') : t('Idle')}
        unread={bot.unread}
        avatar={(
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            status={status}
            isWorking={isWorking}
            gaze={gaze}
            pokeSignal={pokeSignal}
            size={isPinnedTile ? 'xl' : 'md'}
            ringClassName="ring-canvas"
          />
        )}
        onClick={handleSelect}
        titleAttr={isCollapsedRail ? bot.name : undefined}
        rowRef={rowRef}
        rootRef={rootRef}
        fresh={fresh}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
      />
      <BotAvatarEditorDialog bot={bot} open={avatarEditorOpen} onOpenChange={setAvatarEditorOpen} />
    </>
  )
})
