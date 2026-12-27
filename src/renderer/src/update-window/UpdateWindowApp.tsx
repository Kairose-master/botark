import { useCallback, useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, Download, ExternalLink, RefreshCw, RotateCw } from 'lucide-react'
import type { UpdatePromptInfo, UpdateWindowBridge } from '@shared/updatePrompt'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { htmlLang, updateWindowText } from './updateWindowCopy'

declare global {
  interface Window {
    /** Exposed only in the dedicated update popup by `src/preload/updateWindow.ts`. */
    updateWindow?: UpdateWindowBridge
  }
}

type PendingAction = 'update' | 'later' | 'skip' | null

function AppGlyph() {
  return (
    <svg viewBox="0 0 44 44" className="size-11 shrink-0" aria-hidden>
      <defs>
        <linearGradient id="botark-update-badge" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#4d9bff" />
          <stop offset="100%" stopColor="#126fd4" />
        </linearGradient>
      </defs>
      <rect width="44" height="44" rx="11" fill="url(#botark-update-badge)" />
      <path
        d="M22 10.5 31.5 27h-5.2V33h-8.6v-6H12.5L22 10.5Z"
        fill="#ffffff"
        fillOpacity="0.96"
      />
    </svg>
  )
}

export function UpdateWindowApp() {
  const bridge = typeof window === 'undefined' ? undefined : window.updateWindow
  const [info, setInfo] = useState<UpdatePromptInfo | null>(null)
  const [pending, setPending] = useState<PendingAction>(null)

  useEffect(() => {
    if (!bridge) return
    let active = true
    const unsubscribe = bridge.onEvent((event) => {
      if (!active || event.type !== 'info') return
      setInfo(event.info)
      setPending(event.info.phase === 'installing' ? 'update' : null)
    })
    void bridge.getInfo().then(
      (initial) => {
        if (!active) return
        setInfo(initial)
        if (initial.phase === 'installing') setPending('update')
      },
      () => undefined
    )
    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge])

  const locale = info?.locale ?? 'en'
  const tr = useCallback(
    (key: Parameters<typeof updateWindowText>[1], vars?: Record<string, string | number>) =>
      updateWindowText(locale, key, vars),
    [locale]
  )

  useEffect(() => {
    document.documentElement.lang = htmlLang(locale)
    document.title = tr('BotArk Update')
  }, [locale, tr])

  const run = useCallback(
    async (action: Exclude<PendingAction, null>, invoke: () => Promise<{ ok: true }>) => {
      if (pending) return
      setPending(action)
      try {
        await invoke()
      } catch {
        setPending(null)
      }
    },
    [pending]
  )

  const remindLater = useCallback(() => {
    if (!bridge || pending) return
    void run('later', () => bridge.remindLater())
  }, [bridge, pending, run])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        remindLater()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [remindLater])

  if (!info) return <div className="h-screen bg-main" />

  const downloading = info.phase === 'downloading'
  const installing = info.phase === 'installing'
  const percent = Math.max(0, Math.min(100, Math.round(info.percent ?? 0)))
  const primaryLabel =
    info.phase === 'downloaded'
      ? tr('Restart to update')
      : downloading
        ? tr('Downloading…')
        : installing
          ? tr('Installing update…')
          : tr('Update now')
  const primaryDisabled = pending !== null || downloading || installing

  return (
    <div className="flex h-screen flex-col bg-main text-ink select-none">
      <header className="flex items-start gap-3.5 px-6 pt-6 pb-4">
        <AppGlyph />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="text-[16px] font-semibold tracking-[-0.01em]">{tr('Update available')}</h1>
            <span className="rounded-full bg-accent-50 px-2 py-0.5 text-[12px] font-semibold text-accent-700 dark:bg-accent-600/15 dark:text-accent-300">
              v{info.version}
            </span>
          </div>
          <p className="mt-0.5 text-[12.5px] text-ink-muted">
            {info.appName} · {tr('Current version: {version}', { version: info.currentVersion })}
          </p>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 px-6">
        {info.wasSkipped && (
          <p className="rounded-lg bg-status-attention/10 px-3 py-2 text-[12.5px] text-status-attention-ink">
            {tr('You previously skipped this version.')}
          </p>
        )}

        <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-line bg-canvas">
          <h2 className="border-b border-line px-3.5 py-2 text-[12px] font-semibold tracking-wide text-ink-secondary uppercase">
            {tr('What’s new')}
          </h2>
          {/* Release notes are pre-sanitized plain text and rendered strictly as a text node. */}
          <div
            data-testid="release-notes"
            className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 font-mono text-[12.5px] leading-[1.55] break-words whitespace-pre-wrap text-ink-secondary select-text"
          >
            {info.releaseNotes || tr('No release notes were provided for this version.')}
          </div>
          {info.releaseNotesTruncated && (
            <p className="border-t border-line px-3.5 py-1.5 text-[11.5px] text-ink-muted">
              {tr('Release notes were shortened to fit this window.')}
            </p>
          )}
        </section>

        <div className="min-h-[22px] text-[12.5px]" aria-live="polite">
          {downloading && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-ink-secondary">
                <RefreshCw className="size-3.5 animate-spin text-accent-600" aria-hidden />
                <span>
                  {info.percent === undefined
                    ? tr('Preparing download…')
                    : tr('Downloading update… {percent}%', { percent })}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={tr('Download progress')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-1.5 w-full overflow-hidden rounded-full bg-sunken"
              >
                <div
                  className={cn('h-full rounded-full bg-accent-600 transition-[width] duration-200')}
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>
          )}
          {info.phase === 'downloaded' && (
            <p className="flex items-center gap-2 text-status-online-ink">
              <CheckCircle2 className="size-3.5" aria-hidden />
              {tr('Update downloaded. Restart to finish installing.')}
            </p>
          )}
          {installing && (
            <p className="flex items-center gap-2 text-ink-secondary">
              <RotateCw className="size-3.5 animate-spin text-accent-600" aria-hidden />
              {tr('Installing update…')}
            </p>
          )}
          {info.phase === 'opened-release' && (
            <p className="flex items-center gap-2 text-ink-secondary">
              <ExternalLink className="size-3.5 text-accent-600" aria-hidden />
              {tr('Opened the download page in your browser.')}
            </p>
          )}
          {info.phase === 'available' && info.manualInstall && (
            <p className="flex items-center gap-2 text-ink-muted">
              <Download className="size-3.5" aria-hidden />
              {tr('Opens the download page in your browser.')}
            </p>
          )}
          {info.phase === 'error' && info.errorMessage && (
            <p className="flex items-center gap-2 text-status-error-ink">
              <AlertCircle className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate" title={info.errorMessage}>
                {tr('Update failed: {message}', { message: info.errorMessage })}
              </span>
            </p>
          )}
        </div>
      </div>

      <footer className="flex items-center justify-between gap-2 px-6 pt-3 pb-5">
        <Button
          variant="ghost"
          size="md"
          disabled={pending !== null || installing}
          onClick={() => bridge && void run('skip', () => bridge.skipVersion())}
        >
          {tr('Skip this version')}
        </Button>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="md" disabled={pending !== null || installing} onClick={remindLater}>
            {tr('Remind me later')}
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={primaryDisabled}
            onClick={() => bridge && void run('update', () => bridge.updateNow())}
          >
            {primaryLabel}
          </Button>
        </div>
      </footer>
    </div>
  )
}
