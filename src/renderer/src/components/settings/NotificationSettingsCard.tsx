import { useCallback, useEffect, useState } from 'react'
import { Bell, BellRing } from 'lucide-react'
import type { NotificationCategory, NotificationState } from '@shared/notifications'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { getBridge } from '@/lib/bridge'
import { useT, type TFn } from '@/lib/i18n'

const CATEGORY_ORDER: readonly NotificationCategory[] = ['approvals', 'replies', 'rooms']

export interface NotificationSettingsCardViewProps {
  available: boolean
  state: NotificationState | null
  busy: boolean
  hint?: string
  error?: string
  onToggleEnabled: (enabled: boolean) => void
  onToggleCategory: (category: NotificationCategory, enabled: boolean) => void
  onTest: () => void
  tr: TFn
}

function categoryCopy(category: NotificationCategory, tr: TFn): { title: string; detail: string } {
  switch (category) {
    case 'approvals':
      return {
        title: tr('Approvals & questions'),
        detail: tr('Approval requests from bots, MCP callers, and the password vault.')
      }
    case 'replies':
      return {
        title: tr('Bot replies'),
        detail: tr('Final replies from bots when you are not viewing that chat.')
      }
    case 'rooms':
      return {
        title: tr('Collaboration rooms'),
        detail: tr('Room finals and errors from collaboration rooms.')
      }
  }
}

/** Presentational rows so settings copy/state can be snapshot-tested without a DOM. */
export function NotificationSettingsCardView({
  available,
  state,
  busy,
  hint,
  error,
  onToggleEnabled,
  onToggleCategory,
  onTest,
  tr
}: NotificationSettingsCardViewProps) {
  const supported = Boolean(state?.supported)
  const enabled = Boolean(state?.enabled)
  const interactive = available && supported && !busy
  return (
    <section
      aria-label={tr('Desktop notifications')}
      className="divide-y divide-line rounded-2xl border border-line bg-surface shadow-soft"
    >
      <div className="flex items-start justify-between gap-4 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-accent-600/10 text-accent-700">
            <Bell className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-ink">{tr('Desktop notifications')}</p>
            <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
              {tr(
                'Get notified when a bot replies, a room finishes, or an approval is waiting while BotArk is not focused.'
              )}
            </p>
            {!available && (
              <p className="mt-1.5 text-[12px] text-ink-muted">
                {tr('Desktop notifications are available in the desktop app.')}
              </p>
            )}
            {available && state && !supported && (
              <p className="mt-1.5 text-[12px] text-status-attention-ink">
                {tr('This system does not support desktop notifications.')}
              </p>
            )}
          </div>
        </div>
        <SwitchPill
          checked={enabled && supported}
          disabled={!interactive}
          aria-label={tr('Desktop notifications')}
          onCheckedChange={onToggleEnabled}
        />
      </div>

      {enabled && supported && (
        <>
          {CATEGORY_ORDER.map((category) => {
            const copy = categoryCopy(category, tr)
            return (
              <div key={category} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-[13.5px] font-medium text-ink">{copy.title}</p>
                  <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">{copy.detail}</p>
                </div>
                <SwitchPill
                  size="sm"
                  checked={Boolean(state?.categories[category])}
                  disabled={busy}
                  aria-label={copy.title}
                  onCheckedChange={(checked) => onToggleCategory(category, checked)}
                />
              </div>
            )
          })}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              {hint && <p className="text-[12px] text-status-online-ink">{hint}</p>}
              {error && (
                <p role="alert" className="text-[12px] text-status-error-ink">
                  {error}
                </p>
              )}
            </div>
            <Button size="sm" variant="secondary" disabled={busy} onClick={onTest}>
              <BellRing className="size-3.5" />
              {tr('Send test notification')}
            </Button>
          </div>
        </>
      )}
      {!enabled && supported && (hint || error) && (
        <div className="px-4 py-3">
          {hint && <p className="text-[12px] text-status-online-ink">{hint}</p>}
          {error && (
            <p role="alert" className="text-[12px] text-status-error-ink">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

export function NotificationSettingsCard() {
  const tr = useT()
  const [available] = useState(() => Boolean(getBridge()?.notifications))
  const [state, setState] = useState<NotificationState | null>(null)
  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    const bridge = getBridge()?.notifications
    if (!bridge) return
    let live = true
    void bridge
      .request({ op: 'getState' })
      .then((view) => {
        if (live) setState(view.state)
      })
      .catch(() => {
        if (live) setError(tr('Notification settings are unavailable.'))
      })
    const unsubscribe = bridge.onStateChanged?.((next) => {
      if (live) setState(next)
    })
    return () => {
      live = false
      unsubscribe?.()
    }
  }, [])

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true)
    setHint(undefined)
    setError(undefined)
    try {
      await action()
    } catch {
      setError(tr('Notification settings are unavailable.'))
    } finally {
      setBusy(false)
    }
  }, [tr])

  const handleToggleEnabled = useCallback(
    (enabled: boolean) => {
      void run(async () => {
        const bridge = getBridge()?.notifications
        if (!bridge) return
        const view = await bridge.request({ op: 'setEnabled', enabled })
        setState(view.state)
      })
    },
    [run]
  )

  const handleToggleCategory = useCallback(
    (category: NotificationCategory, enabled: boolean) => {
      void run(async () => {
        const bridge = getBridge()?.notifications
        if (!bridge) return
        const view = await bridge.request({ op: 'setCategory', category, enabled })
        setState(view.state)
      })
    },
    [run]
  )

  const handleTest = useCallback(() => {
    void run(async () => {
      const bridge = getBridge()?.notifications
      if (!bridge) return
      const view = await bridge.request({
        op: 'test',
        title: tr('BotArk notifications are on'),
        body: tr('You will be notified here when a bot needs you.')
      })
      setState(view.state)
      if (view.sendResult?.shown) {
        setHint(tr('Test notification sent'))
      } else {
        setError(tr('Could not send a test notification'))
      }
    })
  }, [run, tr])

  return (
    <NotificationSettingsCardView
      available={available}
      state={state}
      busy={busy}
      {...(hint ? { hint } : {})}
      {...(error ? { error } : {})}
      onToggleEnabled={handleToggleEnabled}
      onToggleCategory={handleToggleCategory}
      onTest={handleTest}
      tr={tr}
    />
  )
}
