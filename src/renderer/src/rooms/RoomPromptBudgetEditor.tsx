import { useEffect, useState } from 'react'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { useT } from '@/lib/i18n'
import type { CollabRoom, RoomPromptBudgetPreset } from './model'
import {
  MAX_MEMORY_PROMPT_CHARS,
  MAX_PROMPT_MAX_CHARS,
  MAX_RECENT_WINDOW,
  MIN_PROMPT_MAX_CHARS,
  effectiveMemoryPromptChars,
  resolveRoomPromptBudget
} from './roomMemory'
import { updateRoomConfig } from './roomStore'

function BudgetNumberField({
  label,
  value,
  min,
  max,
  step,
  onCommit
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  onCommit: (next: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setDraft(String(value))
  }, [value, focused])

  const commit = () => {
    const parsed = Number(draft)
    const next = draft.trim() !== '' && Number.isFinite(parsed)
      ? Math.max(min, Math.min(max, Math.round(parsed)))
      : value
    setDraft(String(next))
    if (next !== value) onCommit(next)
  }

  return (
    <label className="flex items-center justify-between gap-2 text-[11.5px] text-ink-secondary">
      <span>{label}</span>
      <input
        type="number"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={draft}
        onFocus={() => setFocused(true)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          setFocused(false)
          commit()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
        className="h-7 w-24 rounded-md border border-line bg-main px-2 text-right text-[12px] text-ink tabular-nums outline-none focus:border-ink/30"
      />
    </label>
  )
}

export function RoomPromptBudgetEditor({ room }: { room: CollabRoom }) {
  const t = useT()
  const budget = room.promptBudget
  const rawPreset = budget?.preset ?? 'default'
  const hasOverrides = Boolean(
    budget &&
    (budget.maxChars !== undefined ||
      budget.memoryMaxChars !== undefined ||
      budget.recentWindow !== undefined ||
      budget.maxMessageChars !== undefined)
  )
  const activePreset: RoomPromptBudgetPreset = hasOverrides || rawPreset === 'custom' ? 'custom' : rawPreset
  const resolved = resolveRoomPromptBudget(budget)
  const effectiveMemory = effectiveMemoryPromptChars(resolved)
  const customMemoryMax = Math.min(MAX_MEMORY_PROMPT_CHARS, Math.floor(resolved.maxChars * 0.4))

  const selectPreset = (preset: RoomPromptBudgetPreset) => {
    if (preset === activePreset) return
    if (preset === 'custom') {
      updateRoomConfig(room.id, {
        promptBudget: {
          preset: 'custom',
          maxChars: resolved.maxChars,
          memoryMaxChars: resolved.memoryMaxChars,
          recentWindow: resolved.recentWindow,
          ...(budget?.maxMessageChars !== undefined ? { maxMessageChars: budget.maxMessageChars } : {})
        }
      })
      return
    }
    updateRoomConfig(room.id, { promptBudget: { preset } })
  }

  const commitOverride = (patch: { maxChars?: number; memoryMaxChars?: number; recentWindow?: number }) => {
    updateRoomConfig(room.id, {
      promptBudget: {
        preset: 'custom',
        maxChars: patch.maxChars ?? resolved.maxChars,
        memoryMaxChars: patch.memoryMaxChars ?? resolved.memoryMaxChars,
        recentWindow: patch.recentWindow ?? resolved.recentWindow,
        ...(budget?.maxMessageChars !== undefined ? { maxMessageChars: budget.maxMessageChars } : {})
      }
    })
  }

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface/60 p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium text-ink-secondary">{t('Prompt budget')}</span>
        <span className="text-[10.5px] text-ink-muted tabular-nums">
          {t('{total} total · {memory} memory · {window} recent', {
            total: resolved.maxChars,
            memory: effectiveMemory,
            window: resolved.recentWindow
          })}
        </span>
      </div>
      <SegmentedControl<RoomPromptBudgetPreset>
        value={activePreset}
        onValueChange={selectPreset}
        fullWidth
        size="xs"
        aria-label={t('Prompt budget preset')}
        options={[
          { value: 'compact', label: t('Compact') },
          { value: 'default', label: t('Default') },
          { value: 'large', label: t('Large') },
          { value: 'custom', label: t('Custom') }
        ]}
      />
      {activePreset === 'custom' && (
        <div className="mt-0.5 flex flex-col gap-1">
          <BudgetNumberField
            label={t('Total prompt chars')}
            value={resolved.maxChars}
            min={MIN_PROMPT_MAX_CHARS}
            max={MAX_PROMPT_MAX_CHARS}
            step={500}
            onCommit={(maxChars) => commitOverride({ maxChars })}
          />
          <BudgetNumberField
            label={t('Injected memory chars')}
            value={effectiveMemory}
            min={0}
            max={customMemoryMax}
            step={200}
            onCommit={(memoryMaxChars) => commitOverride({ memoryMaxChars })}
          />
          <BudgetNumberField
            label={t('Recent window')}
            value={resolved.recentWindow}
            min={1}
            max={MAX_RECENT_WINDOW}
            step={1}
            onCommit={(recentWindow) => commitOverride({ recentWindow })}
          />
        </div>
      )}
    </div>
  )
}
