import { useCallback, useState } from 'react'
import { PanelRight, RotateCcw } from 'lucide-react'
import {
  SIDEBAR_ENTRY_IDS,
  SIDEBAR_ENTRY_LABEL_KEYS,
  isSidebarEntryEnabled,
  type SidebarEntryId,
  type SidebarVisibilityPreferences
} from '@shared/sidebarVisibility'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { useT, type TFn } from '@/lib/i18n'
import { useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'

function entryDetail(entry: SidebarEntryId, tr: TFn): string {
  switch (entry) {
    case 'connectors':
      return tr('Manage Muse service connectors and account links.')
    case 'goals':
      return tr('Track long-term goals for your Muse assistant.')
    case 'suggestions':
      return tr('Suggested next actions from Muse.')
    case 'museMemory':
      return tr('Search and consolidate Muse memory. Only shown for Muse accounts.')
    case 'museSkills':
      return tr('Turn Muse skills on or off. Only shown for Muse accounts.')
  }
}

export interface SidebarSettingsCardViewProps {
  prefs: SidebarVisibilityPreferences
  busy: boolean
  /** False until persisted preferences have loaded; controls stay disabled to avoid flashing defaults. */
  ready?: boolean
  error?: string
  onToggleEntry: (entry: SidebarEntryId, visible: boolean) => void
  onToggleShowAll: (showAll: boolean) => void
  onReset: () => void
  tr: TFn
}

/** Presentational card so copy and toggle states can be tested without the bridge. */
export function SidebarSettingsCardView({
  prefs,
  busy,
  ready = true,
  error,
  onToggleEntry,
  onToggleShowAll,
  onReset,
  tr
}: SidebarSettingsCardViewProps) {
  const disabled = busy || !ready
  const customized = prefs.showAllAdvanced || SIDEBAR_ENTRY_IDS.some((id) => prefs.entries[id]) || prefs.hintDismissed
  return (
    <section
      aria-label={tr('Sidebar entries')}
      className="divide-y divide-line rounded-2xl border border-line bg-surface shadow-soft"
    >
      <div className="flex items-start gap-3 px-4 py-3.5">
        <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-accent-600/10 text-accent-700">
          <PanelRight className="size-4" aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="text-[14px] font-medium text-ink">{tr('Sidebar entries')}</p>
          <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
            {tr(
              'Choose which advanced entries appear in the details sidebar. Hiding an entry never deletes your goals, memories, skills, or connector settings.'
            )}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="min-w-0">
          <p className="text-[13.5px] font-medium text-ink">{tr('Show all advanced entries')}</p>
          <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">
            {tr('Show every advanced entry supported by the current account.')}
          </p>
        </div>
        <SwitchPill
          checked={prefs.showAllAdvanced}
          disabled={disabled}
          aria-label={tr('Show all advanced entries')}
          onCheckedChange={onToggleShowAll}
        />
      </div>

      {SIDEBAR_ENTRY_IDS.map((entry) => {
        const title = tr(SIDEBAR_ENTRY_LABEL_KEYS[entry])
        return (
          <div key={entry} className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <p className="text-[13.5px] font-medium text-ink">{title}</p>
              <p className="mt-0.5 text-[12px] leading-[18px] text-ink-muted">{entryDetail(entry, tr)}</p>
            </div>
            <SwitchPill
              size="sm"
              checked={isSidebarEntryEnabled(prefs, entry)}
              disabled={disabled}
              aria-label={title}
              onCheckedChange={(checked) => onToggleEntry(entry, checked)}
            />
          </div>
        )
      })}

      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          {error && (
            <p role="alert" className="text-[12px] text-status-error-ink">
              {error}
            </p>
          )}
        </div>
        <Button size="sm" variant="secondary" disabled={disabled || !customized} onClick={onReset}>
          <RotateCcw className="size-3.5" />
          {tr('Reset to defaults')}
        </Button>
      </div>
    </section>
  )
}

export function SidebarSettingsCard() {
  const tr = useT()
  const prefs = useSidebarVisibilityStore((s) => s.prefs)
  const hydrated = useSidebarVisibilityStore((s) => s.hydrated)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const run = useCallback(
    (action: () => Promise<void>) => {
      setBusy(true)
      setError(undefined)
      void action()
        .catch(() => setError(tr('Could not save sidebar preferences.')))
        .finally(() => setBusy(false))
    },
    [tr]
  )

  return (
    <SidebarSettingsCardView
      prefs={prefs}
      busy={busy}
      ready={hydrated}
      {...(error ? { error } : {})}
      onToggleEntry={(entry, visible) => run(() => useSidebarVisibilityStore.getState().setEntryVisible(entry, visible))}
      onToggleShowAll={(showAll) => run(() => useSidebarVisibilityStore.getState().setShowAllAdvanced(showAll))}
      onReset={() => run(() => useSidebarVisibilityStore.getState().resetToDefaults())}
      tr={tr}
    />
  )
}
