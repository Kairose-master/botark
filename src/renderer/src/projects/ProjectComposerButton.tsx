import { useEffect, useState } from 'react'
import { projectAllowsBot, resolveProjectFor } from '@shared/projects'
import type { Bot } from '@/types'
import { ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { isElectron } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { ProjectAttachPanel } from './ProjectAttachPanel'
import { projectAccessFor, useProjects } from './projectsClient'

/** Composer control for a 1:1 chat: choose the chat's project and attach project files by hand. */
export function ProjectComposerButton({
  bot,
  onAttach
}: {
  bot: Pick<Bot, 'id' | 'name' | 'platformId' | 'isGroup' | 'selectedAgentId'>
  onAttach: (reference: { label: string; text: string }) => void
}) {
  const tr = useT()
  const [open, setOpen] = useState(false)
  const state = useProjects((s) => s.state)
  const refresh = useProjects((s) => s.refresh)
  useEffect(() => {
    if (isElectron) void refresh()
  }, [refresh])
  if (!isElectron || isGroupChatBot(bot)) return null
  const target = { kind: 'chat' as const, botId: bot.id }
  const found = resolveProjectFor(state, target)
  const resolved = found && projectAllowsBot(found.project, bot.id) ? found : undefined
  const label = resolved ? `${tr('Project')}: ${resolved.project.name}` : tr('Project')
  return (
    <>
      <span className="relative">
        <IconButton label={label} active={open} onClick={() => setOpen(true)}>
          <ArkProjectStackSvg />
        </IconButton>
        {resolved && (
          <span aria-hidden className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-accent-600" />
        )}
      </span>
      <Dialog open={open} onOpenChange={setOpen} title={`${tr('Project')} · ${bot.name}`}>
        <ProjectAttachPanel
          target={target}
          access={[projectAccessFor(bot.platformId, 'chat')]}
          botId={bot.id}
          onAttach={(reference) => {
            onAttach(reference)
            setOpen(false)
          }}
        />
      </Dialog>
    </>
  )
}
