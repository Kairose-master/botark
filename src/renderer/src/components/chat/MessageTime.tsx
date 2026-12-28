import { formatMessageTime, formatMessageTimeFull } from '@/lib/format'
import { useLocale } from '@/lib/i18n'

/** When a message was sent. Older messages without a time, or with an unusable one, show nothing. */
export function MessageTime({ at }: { at: number | undefined }) {
  const locale = useLocale()
  if (!at || Number.isNaN(new Date(at).getTime())) return null
  return (
    <time
      data-message-time
      dateTime={new Date(at).toISOString()}
      title={formatMessageTimeFull(at, locale)}
      className="shrink-0 text-[11px] text-ink-muted tabular-nums"
    >
      {formatMessageTime(at, locale)}
    </time>
  )
}
