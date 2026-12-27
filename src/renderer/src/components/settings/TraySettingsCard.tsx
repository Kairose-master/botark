import { useCallback, useEffect, useState } from 'react'
import { PanelTop } from 'lucide-react'
import type { LaunchAtLoginUnsupportedReason, TrayRequest, TrayStateView } from '@shared/tray'
import { SwitchPill } from '@/components/ui/Controls'
import { getBridge } from '@/lib/bridge'
import { useT, type TFn } from '@/lib/i18n'

export interface TraySettingsCardViewProps {
  available: boolean
  state: TrayStateView | null
  busy: boolean
  error?: string
  onToggleMinimizeToTray: (enabled: boolean) => void
  onToggleHideDockIcon: (enabled: boolean) => void
  onToggleLaunchAtLogin: (enabled: boolean) => void
  onToggleStartMinimized: (enabled: boolean) => void
  tr: TFn
}

function unsupportedLoginCopy(reason: LaunchAtLoginUnsupportedReason | undefined, tr: TFn): string {
  switch (reason) {
    case 'linux':
      return tr('Launch at login is not available on Linux yet. Add BotArk in your desktop startup applications instead.')
    case 'unpackaged':
      return tr('Launch at login is available in packaged builds of BotArk.')
    case 'portable':
      return tr('Launch at login is unavailable for this portable build because its install path could not be determined.')
    default:
      return tr('Launch at login is not available on this platform.')
  }
}

/** Presentational rows so settings copy/state can be snapshot-tested without a DOM. */
export function TraySettingsCardView({
  available,
  state,
  busy,
  error,
  onToggleMinimizeToTray,
  onToggleHideDockIcon,
  onToggleLaunchAtLogin,
  onToggleStartMinimized,
  tr
}: TraySettingsCardViewProps) {
  const trayAvailable = Boolean(state?.trayAvailable)
  const minimizeToTray = Boolean(state?.minimizeToTrayOnClose)
  const hideDock = Boolean(state?.hideDockIconInTray)
  const isMac = state?.platform === 'darwin'
  const loginSupported = Boolean(state?.launchAtLoginSupported)
  const launchAtLogin = Boolean(state?.launchAtLogin)
  const startMinimized = Boolean(state?.startMinimizedToTray)
  const interactive = available && !busy && Boolean(state)

  return (
    <section
      aria-label={tr('System tray & startup')}
      className="divide-y divide-line rounded-2xl border border-line bg-surface shadow-soft"
    >
      <div className="flex items-start justify-between gap-4 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-accent-600/10 text-accent-700">
            <PanelTop className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-ink">{tr('System tray & startup')}</p>
            <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
              {tr('Keep BotArk running in the background and start it automatically when you sign in.')}
            </p>
            {!available && (
              <p className="mt-1.5 text-[12px] text-ink-muted">
                {tr('Tray settings are available in the desktop app.')}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="min-w-0">
          <p className="text-[13.5px] font-medium text-ink">{tr('Minimize to tray on close')}</p>
          <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
            {tr('Closing the window hides BotArk to the system tray so Dispatch MCP, schedules, and sync keep running.')}
          </p>
          {available && state && !trayAvailable && (
            <p className="mt-1.5 text-[12px] text-status-attention-ink">
              {tr('The system tray could not be created on this desktop, so closing the window keeps its normal behavior.')}
            </p>
          )}
        </div>
        <SwitchPill
          checked={minimizeToTray && trayAvailable}
          disabled={!interactive || !trayAvailable}
          aria-label={tr('Minimize to tray on close')}
          onCheckedChange={onToggleMinimizeToTray}
        />
      </div>

      {isMac && minimizeToTray && trayAvailable && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 pl-11">
          <div className="min-w-0">
            <p className="text-[13.5px] font-medium text-ink">{tr('Hide Dock icon while in the menu bar')}</p>
            <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
              {tr('Only show BotArk in the menu bar while minimized; reopen it from the tray icon.')}
            </p>
          </div>
          <SwitchPill
            size="sm"
            checked={hideDock}
            disabled={!interactive}
            aria-label={tr('Hide Dock icon while in the menu bar')}
            onCheckedChange={onToggleHideDockIcon}
          />
        </div>
      )}

      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="min-w-0">
          <p className="text-[13.5px] font-medium text-ink">{tr('Launch at login')}</p>
          <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
            {tr('Open BotArk automatically when you sign in to your computer.')}
          </p>
          {available && state && !loginSupported && (
            <p className="mt-1.5 text-[12px] text-ink-muted">
              {unsupportedLoginCopy(state.launchAtLoginUnsupportedReason, tr)}
            </p>
          )}
          {available && state && loginSupported && state.launchAtLoginRequiresApproval && (
            <p className="mt-1.5 text-[12px] text-status-attention-ink">
              {tr('Approve BotArk in System Settings › General › Login Items to finish enabling launch at login.')}
            </p>
          )}
        </div>
        <SwitchPill
          checked={launchAtLogin && loginSupported}
          disabled={!interactive || !loginSupported}
          aria-label={tr('Launch at login')}
          onCheckedChange={onToggleLaunchAtLogin}
        />
      </div>

      {loginSupported && launchAtLogin && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 pl-11">
          <div className="min-w-0">
            <p className="text-[13.5px] font-medium text-ink">{tr('Start minimized to tray')}</p>
            <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
              {tr('When launched at login, start in the system tray without opening the main window.')}
            </p>
          </div>
          <SwitchPill
            size="sm"
            checked={startMinimized}
            disabled={!interactive || !trayAvailable}
            aria-label={tr('Start minimized to tray')}
            onCheckedChange={onToggleStartMinimized}
          />
        </div>
      )}

      {error && (
        <div className="px-4 py-3">
          <p role="alert" className="text-[12px] text-status-error-ink">
            {error}
          </p>
        </div>
      )}
    </section>
  )
}

export function TraySettingsCard() {
  const tr = useT()
  const [available] = useState(() => Boolean(getBridge()?.tray))
  const [state, setState] = useState<TrayStateView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    const bridge = getBridge()?.tray
    if (!bridge) return
    let live = true
    void bridge
      .request({ op: 'getState' })
      .then((view) => {
        if (live) setState(view.state)
      })
      .catch(() => {
        if (live) setError(tr('Tray settings are unavailable.'))
      })
    const unsubscribe = bridge.onStateChanged?.((next) => {
      if (live) setState(next)
    })
    return () => {
      live = false
      unsubscribe?.()
    }
  }, [tr])

  const run = useCallback(
    async (request: TrayRequest) => {
      const bridge = getBridge()?.tray
      if (!bridge) return
      setBusy(true)
      setError(undefined)
      try {
        const view = await bridge.request(request)
        setState(view.state)
        if (view.error) setError(tr('Could not update the system login item setting.'))
      } catch {
        setError(tr('Tray settings are unavailable.'))
      } finally {
        setBusy(false)
      }
    },
    [tr]
  )

  return (
    <TraySettingsCardView
      available={available}
      state={state}
      busy={busy}
      {...(error ? { error } : {})}
      onToggleMinimizeToTray={(enabled) => void run({ op: 'setMinimizeToTrayOnClose', enabled })}
      onToggleHideDockIcon={(enabled) => void run({ op: 'setHideDockIconInTray', enabled })}
      onToggleLaunchAtLogin={(enabled) => void run({ op: 'setLaunchAtLogin', enabled })}
      onToggleStartMinimized={(enabled) => void run({ op: 'setStartMinimizedToTray', enabled })}
      tr={tr}
    />
  )
}
