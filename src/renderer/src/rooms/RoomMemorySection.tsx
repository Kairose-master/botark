import { useEffect, useMemo, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { EmptyLine, Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useT } from '@/lib/i18n'
import type { CollabRoom } from './model'
import { DEFAULT_MEMORY_MAX_CHARS, MAX_MEMORY_NOTES_CHARS, effectiveMemoryPromptChars, resolveRoomPromptBudget, roomMemoryBlock } from './roomMemory'
import { resetRoomMemory, updateRoomMemoryNotes } from './roomStore'
import { RoomPromptBudgetEditor } from './RoomPromptBudgetEditor'

const PREVIEW_MAX_CHARS = 12_000

export function RoomMemorySection({ room }: { room: CollabRoom }) {
  useDesktopLocale()
  const t = useT()
  const memory = room.memory
  const storedNotes = memory?.notes ?? ''
  const [notesDraft, setNotesDraft] = useState(storedNotes)
  const [notesDirty, setNotesDirty] = useState(false)

  useEffect(() => {
    setNotesDraft(room.memory?.notes ?? '')
    setNotesDirty(false)
  }, [room.id])

  useEffect(() => {
    if (!notesDirty) setNotesDraft(storedNotes)
  }, [storedNotes, notesDirty])

  const { autoPreview, usedChars } = useMemo(() => {
    if (!memory) return { autoPreview: '', usedChars: 0 }
    return {
      autoPreview: roomMemoryBlock({ ...memory, notes: undefined }, { maxChars: PREVIEW_MAX_CHARS, includeArchive: true }),
      usedChars: roomMemoryBlock(memory, { maxChars: DEFAULT_MEMORY_MAX_CHARS }).length
    }
  }, [memory])
  const folded = memory?.foldedCount ?? 0
  const decisionCount = memory?.decisions.length ?? 0
  const artifactCount = memory?.artifacts.length ?? 0
  const archivedCount = memory?.archive?.length ?? 0
  const resolvedBudget = resolveRoomPromptBudget(room.promptBudget)
  const effectiveInjected = effectiveMemoryPromptChars(resolvedBudget)

  const commitNotes = () => {
    if (!notesDirty) return
    updateRoomMemoryNotes(room.id, notesDraft)
    setNotesDirty(false)
  }

  return (
    <Section title={desktopCopy('房间记忆', 'Room memory')} count={folded}>
      <div className="flex flex-col gap-2 text-[12px]">
        <p className="text-[11.5px] text-ink-secondary">
          {desktopCopy(
            '已归纳 {0} 轮 · {1} 项决策 · {2} 个引用',
            '{0} turns folded · {1} decisions · {2} artifacts',
            [folded, decisionCount, artifactCount]
          )}
          {archivedCount > 0 ? ` · ${t('Archived decisions: {count}', { count: archivedCount })}` : ''}
        </p>

        <RoomPromptBudgetEditor room={room} />

        {autoPreview ? (
          <pre
            data-testid="room-memory-preview"
            className="max-h-40 overflow-y-auto rounded-lg border border-line bg-main/60 p-2 font-mono text-[11px] leading-4 whitespace-pre-wrap text-ink-secondary"
          >
            {autoPreview}
          </pre>
        ) : (
          <EmptyLine>
            {desktopCopy(
              '随讨论自动提炼早期决策、约束与文件引用，超出最近消息窗口后仍会保留。',
              'Earlier decisions, constraints, and file references are kept here once turns move past the recent window.'
            )}
          </EmptyLine>
        )}

        <div className="flex flex-col gap-1">
          <textarea
            aria-label={desktopCopy('固定记忆备注', 'Pinned memory notes')}
            rows={2}
            maxLength={MAX_MEMORY_NOTES_CHARS}
            value={notesDraft}
            placeholder={desktopCopy('固定约束或约定（压缩时保留）', 'Pinned constraints or notes (kept during compaction)')}
            onChange={(event) => {
              setNotesDraft(event.target.value)
              setNotesDirty(event.target.value !== storedNotes)
            }}
            onBlur={commitNotes}
            className="w-full resize-y rounded-lg border border-line bg-main px-2 py-1.5 text-[11.5px] text-ink outline-none placeholder:text-ink-muted focus:border-ink/30"
          />
          {notesDirty && (
            <div className="flex justify-end">
              <Button size="sm" variant="primary" onClick={commitNotes} className="h-6 px-2.5 text-[11px]">
                {desktopCopy('保存备注', 'Save notes')}
              </Button>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2">
          <span
            className="text-[11px] text-ink-muted tabular-nums"
            title={t('Local storage keeps up to {max} chars; each turn injects at most {injected}.', {
              max: DEFAULT_MEMORY_MAX_CHARS,
              injected: effectiveInjected
            })}
          >
            {desktopCopy('{0} / {1} 字符', '{0} / {1} chars', [usedChars, DEFAULT_MEMORY_MAX_CHARS])}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={!memory}
            title={desktopCopy('从当前对话重新提炼并清空固定备注', 'Rebuild from the current transcript and clear pinned notes')}
            onClick={() => {
              resetRoomMemory(room.id)
              setNotesDraft('')
              setNotesDirty(false)
            }}
            className="h-6 px-2 text-[11px]"
          >
            <RotateCcw className="size-3" />
            {desktopCopy('重建记忆', 'Reset memory')}
          </Button>
        </div>
      </div>
    </Section>
  )
}
