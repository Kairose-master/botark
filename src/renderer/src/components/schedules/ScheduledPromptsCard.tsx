import { useCallback, useMemo } from 'react'
import { CalendarClock, ChevronRight } from 'lucide-react'
import type { ScheduleItem, ScheduleTarget } from '@shared/schedules'
import { Button } from '@/components/ui/Button'
import { useLocale, useT, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { selectSchedulesList, useSchedulesStore } from '@/store/schedulesStore'
import type { Locale } from '@/store/prefsStore'
import { formatScheduleTimestamp, nextSchedulesPreview, resolveScheduleTargetLabel } from './scheduleFormat'

export interface ScheduledPromptsCardViewProps {
  available: boolean
  totalCount: number
  upcoming: readonly ScheduleItem[]
  resolveTargetLabel: (target: ScheduleTarget) => string
  onManage: () => void
  tr: TFn
  locale: Locale
}

export function ScheduledPromptsCardView({
  available,
  totalCount,
  upcoming,
  resolveTargetLabel,
  onManage,
  tr,
  locale
}: ScheduledPromptsCardViewProps) {
  return (
    <section aria-label={tr('Schedules')} className="flex min-w-0 flex-col gap-2.5">
      <div className="flex items-center gap-2 px-0.5">
        <CalendarClock className="size-4 text-accent-600" aria-hidden />
        <h3 className="text-[13.5px] font-semibold text-ink">{tr('Schedules')}</h3>
        {totalCount > 0 && (
          <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
            {totalCount}
          </span>
        )}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onManage}>
          {tr('Manage')}
          <ChevronRight className="size-3.5" aria-hidden />
        </Button>
      </div>
      {!available || upcoming.length === 0 ? (
        <button
          type="button"
          onClick={onManage}
          className="press flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3 text-left shadow-soft hover:bg-hover"
        >
          <span className="text-[12.5px] text-ink-muted">
            {available ? tr('Nothing scheduled') : tr('Schedules are available in the desktop app.')}
          </span>
          {available && <span className="text-[12px] font-medium text-accent-600">{tr('New schedule')}</span>}
        </button>
      ) : (
        <div className="divide-y divide-line rounded-2xl border border-line bg-surface shadow-soft">
          {upcoming.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={onManage}
              className="press flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-hover"
            >
              <div className="min-w-0">
                <p className="truncate text-[13px] font-medium text-ink">{item.name}</p>
                <p className="truncate text-[11.5px] text-ink-muted">{resolveTargetLabel(item.target)}</p>
              </div>
              {item.nextRunAt && (
                <span className="shrink-0 text-[11.5px] text-ink-secondary tabular-nums">
                  {formatScheduleTimestamp(item.nextRunAt, locale, item.timezone)}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}

export function ScheduledPromptsCard() {
  const tr = useT()
  const locale = useLocale()
  const available = useSchedulesStore((s) => s.available)
  const schedules = useSchedulesStore(selectSchedulesList)
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const upcoming = useMemo(() => nextSchedulesPreview(schedules, 3), [schedules])
  const resolveLabel = useCallback(
    (target: ScheduleTarget) => resolveScheduleTargetLabel(target, bots, rooms, tr),
    [bots, rooms, tr]
  )
  const openSchedules = useCallback(() => {
    useBotStore.getState().setSettingsOpen(true, 'schedules')
  }, [])

  return (
    <ScheduledPromptsCardView
      available={available}
      totalCount={schedules.length}
      upcoming={upcoming}
      resolveTargetLabel={resolveLabel}
      onManage={openSchedules}
      tr={tr}
      locale={locale}
    />
  )
}
