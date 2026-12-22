import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ScheduleItem } from '@shared/schedules'
import { translate } from '@/lib/i18n'
import { ScheduleEditorForm, SchedulesSectionView } from './SchedulesSettingsSection'
import { ScheduledPromptsCardView } from '../schedules/ScheduledPromptsCard'

const tr = (key: string, vars?: Record<string, string | number>) => translate('en', key, vars)

const sample: ScheduleItem = {
  id: 'sched_1',
  name: 'Morning digest',
  target: { kind: 'bot', id: 'bot-1' },
  prompt: 'Summarize unread threads',
  schedule: { kind: 'daily', time: '09:00' },
  timezone: 'Asia/Shanghai',
  enabled: true,
  nextRunAt: '2026-06-16T01:00:00.000Z',
  lastRunAt: '2026-06-15T01:00:00.000Z',
  lastFiredSlot: '2026-06-15T01:00:00.000Z',
  missedRunPolicy: 'catch-up',
  graceMinutes: 15,
  createdAt: '2026-06-15T00:00:00.000Z',
  updatedAt: '2026-06-15T00:00:00.000Z'
}

describe('SchedulesSectionView', () => {
  it('renders schedules with target, cadence, next run, actions, and run history', () => {
    const html = renderToStaticMarkup(
      createElement(SchedulesSectionView, {
        available: true,
        schedules: [sample],
        history: {
          sched_1: [
            { runId: 'r1', firedAt: '2026-06-15T01:00:00.000Z', finishedAt: '2026-06-15T01:00:02.000Z', status: 'ok' },
            { runId: 'r2', firedAt: '2026-06-14T01:00:00.000Z', finishedAt: '2026-06-14T01:00:00.000Z', status: 'skipped', reason: 'busy' }
          ]
        },
        busyIds: {},
        expandedIds: { sched_1: true },
        resolveTargetLabel: () => 'Muse',
        onToggleEnabled: vi.fn(),
        onRunNow: vi.fn(),
        onEdit: vi.fn(),
        onDelete: vi.fn(),
        onToggleHistory: vi.fn(),
        onCreate: vi.fn(),
        tr,
        locale: 'en'
      })
    )
    expect(html).toContain('Morning digest')
    expect(html).toContain('Muse')
    expect(html).toContain('09:00')
    expect(html).toContain('Asia/Shanghai')
    expect(html).toContain('Run now')
    expect(html).toContain('Edit')
    expect(html).toContain('Delete')
    expect(html).toContain('OK')
    expect(html).toContain('Skipped')
    expect(html).toContain('role="switch"')
  })

  it('renders empty and web-unavailable states', () => {
    const empty = renderToStaticMarkup(
      createElement(SchedulesSectionView, {
        available: true,
        schedules: [],
        history: {},
        busyIds: {},
        expandedIds: {},
        resolveTargetLabel: () => '',
        onToggleEnabled: vi.fn(),
        onRunNow: vi.fn(),
        onEdit: vi.fn(),
        onDelete: vi.fn(),
        onToggleHistory: vi.fn(),
        onCreate: vi.fn(),
        tr,
        locale: 'en'
      })
    )
    expect(empty).toContain('No schedules yet')

    const web = renderToStaticMarkup(
      createElement(SchedulesSectionView, {
        available: false,
        schedules: [],
        history: {},
        busyIds: {},
        expandedIds: {},
        resolveTargetLabel: () => '',
        onToggleEnabled: vi.fn(),
        onRunNow: vi.fn(),
        onEdit: vi.fn(),
        onDelete: vi.fn(),
        onToggleHistory: vi.fn(),
        onCreate: vi.fn(),
        tr,
        locale: 'en'
      })
    )
    expect(web).toContain('desktop app')
  })
})

describe('ScheduledPromptsCardView', () => {
  it('renders upcoming schedules and manage action', () => {
    const html = renderToStaticMarkup(
      createElement(ScheduledPromptsCardView, {
        available: true,
        totalCount: 1,
        upcoming: [sample],
        resolveTargetLabel: () => 'Muse',
        onManage: vi.fn(),
        tr,
        locale: 'en'
      })
    )
    expect(html).toContain('Schedules')
    expect(html).toContain('Morning digest')
    expect(html).toContain('Manage')
  })
})

describe('ScheduleEditorForm', () => {
  it('renders a once schedule with an invalid/partial timezone without crashing and disables Save', () => {
    for (const timezone of ['America/', 'A', 'Not/AZone']) {
      const broken: ScheduleItem = {
        ...sample,
        schedule: { kind: 'once', at: '2026-06-16T01:00:00.000Z' },
        timezone
      }
      let html = ''
      expect(() => {
        html = renderToStaticMarkup(createElement(ScheduleEditorForm, { initial: broken, onClose: vi.fn() }))
      }).not.toThrow()
      expect(html).toContain('role="alert"')
      expect(html).toContain('Timezone must be a valid IANA zone')
      expect(html).toMatch(/<button[^>]*disabled[^>]*>Save schedule/)
    }
  })
})
