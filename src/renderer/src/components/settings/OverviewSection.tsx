import { Cable, Plus, RefreshCw } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import { NEW_ROOM_ID } from '@/rooms/roomExport'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { BotAccount } from '@/types'
import { isOnlineStatus, PLATFORM_LABELS } from './PlatformAccountsSection'
import { PLATFORM_SETTINGS_ENTRIES } from './settingsTabs'

interface OverviewSectionProps {
  active: boolean
  accountsByPlatform: ReadonlyMap<PlatformId, BotAccount[]>
  poolCount: number
  busy: boolean
  onReconnectOffline: () => void
}

export function OverviewSection({
  active, accountsByPlatform, poolCount, busy, onReconnectOffline
}: OverviewSectionProps) {
  const tr = useT()
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const roomCount = useRooms((s) => active ? s.rooms.length : 0)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const selectBot = useBotStore((s) => s.selectBot)

  if (!active) return null

  const allAccounts = Object.values(accounts)
  const onlineAccountsCount = allAccounts.filter((account) => isOnlineStatus(account.status)).length

  return (
    <div className="flex flex-col gap-4 animate-veil-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[17px] font-semibold tracking-tight text-ink">{tr('Overview')}</h2>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || allAccounts.length === 0}
            onClick={onReconnectOffline}
          >
            <RefreshCw className="size-3.5" /> {tr('Reconnect offline accounts')}
          </Button>
        </div>
      </div>

      {/* Clean Minimalist KPI Strip */}
      <div className="grid grid-cols-4 gap-3">
        <div className="rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline">
          <p className="text-[11.5px] text-ink-muted">{tr('Total bots')}</p>
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-ink">{bots.length}</p>
        </div>
        <div className="rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline">
          <p className="text-[11.5px] text-ink-muted">{tr('Online accounts')}</p>
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-status-online-ink">
            {onlineAccountsCount} <span className="text-[13px] font-normal text-ink-muted">/ {allAccounts.length}</span>
          </p>
        </div>
        <div className="rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline">
          <p className="text-[11.5px] text-ink-muted">{tr('Collaboration rooms')}</p>
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-ink">{roomCount}</p>
        </div>
        <div className="rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline">
          <p className="text-[11.5px] text-ink-muted">{tr('Encrypted proxy pool')}</p>
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-ink">{poolCount}</p>
        </div>
      </div>

      {/* Bot connections entry */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
            <Cable className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="truncate text-[13.5px] font-medium text-ink">{tr('Bot Connections')}</p>
            <p className="truncate text-[12px] text-ink-muted">
              {tr('Connect accounts, import credentials, and manage every bot in one place.')}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setSettingsOpen(true, 'bot-connections')}
        >
          {tr('Manage all bots')}
        </Button>
      </div>

      {/* Platform Breakdown Cards */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
        {PLATFORM_SETTINGS_ENTRIES.map((platform) => {
          const platformAccounts = accountsByPlatform.get(platform.id) ?? []
          const onlineCount = platformAccounts.filter((account) => isOnlineStatus(account.status)).length
          return (
            <button
              key={platform.id}
              type="button"
              onClick={() => setSettingsOpen(true, platform.tab)}
              className="press flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3 text-left shadow-hairline transition-colors hover:border-line-strong hover:bg-hover/50"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                {platformIcon(platform.id) && (
                  <img
                    src={platformIcon(platform.id)}
                    alt=""
                    aria-hidden
                    draggable={false}
                    className="size-7 shrink-0 rounded-lg object-cover ring-1 ring-line"
                  />
                )}
                <div className="min-w-0">
                  <span className="block truncate text-[13.5px] font-semibold tracking-tight text-ink">
                    {PLATFORM_LABELS[platform.id]}
                  </span>
                  <span className="block truncate text-[11px] text-ink-muted">{tr(platform.desc)}</span>
                </div>
              </div>
              <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
                {onlineCount}/{platformAccounts.length}
              </span>
            </button>
          )
        })}
      </div>

      {/* Compact 1-Line Multi-Agent Collaboration Card */}
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-2.5 shadow-hairline">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
            <ArkRelayOrbSvg active className="size-4" />
          </span>
          <span className="truncate text-[13.5px] font-medium text-ink">
            {tr('Multi-agent collaboration')}{roomCount > 0 ? ` · ${tr('{count} rooms', { count: roomCount })}` : ''}
          </span>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setSettingsOpen(false)
            selectBot(NEW_ROOM_ID)
          }}
        >
          <Plus className="size-3.5" />
          {tr('Create collaboration room')}
        </Button>
      </div>
    </div>
  )
}
