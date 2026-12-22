import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NotificationState } from '@shared/notifications'
import type { TFn } from '@/lib/i18n'
import { usePrefsStore } from '@/store/prefsStore'
import { NotificationSettingsCardView, type NotificationSettingsCardViewProps } from './NotificationSettingsCard'

const originalLocale = usePrefsStore.getState().locale
const tr: TFn = (text, vars) =>
  vars
    ? text.replace(/\{([^{}]+)\}/g, (part, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : part))
    : text

const enabledState: NotificationState = {
  supported: true,
  enabled: true,
  categories: { approvals: true, replies: false, rooms: true }
}

function render(props: Partial<NotificationSettingsCardViewProps> = {}): string {
  return renderToStaticMarkup(
    createElement(NotificationSettingsCardView, {
      available: true,
      state: enabledState,
      busy: false,
      onToggleEnabled: vi.fn(),
      onToggleCategory: vi.fn(),
      onTest: vi.fn(),
      tr,
      ...props
    })
  )
}

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
})

describe('NotificationSettingsCardView', () => {
  it('renders master and category switches plus the test action when enabled', () => {
    const html = render()
    expect(html).toContain('Desktop notifications')
    expect(html).toContain('Get notified when a bot replies')
    expect(html).toContain('Approvals &amp; questions')
    expect(html).toContain('Bot replies')
    expect(html).toContain('Collaboration rooms')
    expect(html).toContain('Send test notification')
    expect(html.match(/role="switch"/g)).toHaveLength(4)
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('aria-checked="false"')
  })

  it('hides categories while notifications are off and shows test feedback', () => {
    const off = render({ state: { ...enabledState, enabled: false } })
    expect(off.match(/role="switch"/g)).toHaveLength(1)
    expect(off).not.toContain('Approvals &amp; questions')

    const withFeedback = render({ hint: 'Test notification sent', error: 'Could not send a test notification' })
    expect(withFeedback).toContain('Test notification sent')
    expect(withFeedback).toContain('Could not send a test notification')
  })

  it('explains unavailable bridge and unsupported systems', () => {
    const web = render({ available: false, state: null })
    expect(web).toContain('Desktop notifications are available in the desktop app.')

    const unsupported = render({ state: { ...enabledState, supported: false } })
    expect(unsupported).toContain('This system does not support desktop notifications.')
    expect(unsupported.match(/role="switch"/g)).toHaveLength(1)
    expect(unsupported).toContain('disabled')
  })
})
