import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { TrayStateView } from '@shared/tray'
import type { TFn } from '@/lib/i18n'
import { TraySettingsCardView, type TraySettingsCardViewProps } from './TraySettingsCard'

const tr: TFn = (text, vars) =>
  vars
    ? text.replace(/\{([^{}]+)\}/g, (part, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : part))
    : text

const macState: TrayStateView = {
  trayAvailable: true,
  minimizeToTrayOnClose: true,
  launchAtLogin: true,
  launchAtLoginSupported: true,
  startMinimizedToTray: false,
  hideDockIconInTray: false,
  windowHiddenToTray: false,
  platform: 'darwin'
}

function render(props: Partial<TraySettingsCardViewProps> = {}): string {
  return renderToStaticMarkup(
    createElement(TraySettingsCardView, {
      available: true,
      state: macState,
      busy: false,
      onToggleMinimizeToTray: vi.fn(),
      onToggleHideDockIcon: vi.fn(),
      onToggleLaunchAtLogin: vi.fn(),
      onToggleStartMinimized: vi.fn(),
      tr,
      ...props
    })
  )
}

describe('TraySettingsCardView', () => {
  it('renders minimize-to-tray, macOS Dock sub-option, launch-at-login, and start-minimized sub-option', () => {
    const html = render()
    expect(html).toContain('System tray &amp; startup')
    expect(html).toContain('Minimize to tray on close')
    expect(html).toContain('Hide Dock icon while in the menu bar')
    expect(html).toContain('Launch at login')
    expect(html).toContain('Start minimized to tray')
    expect(html.match(/role="switch"/g)).toHaveLength(4)
  })

  it('hides the Dock row off macOS and the start-minimized row while launch-at-login is off', () => {
    const html = render({
      state: { ...macState, platform: 'win32', launchAtLogin: false, minimizeToTrayOnClose: false }
    })
    expect(html).not.toContain('Hide Dock icon while in the menu bar')
    expect(html).not.toContain('Start minimized to tray')
    expect(html.match(/role="switch"/g)).toHaveLength(2)
  })

  it('explains unsupported launch-at-login on Linux and unpackaged builds and disables the switch', () => {
    const linux = render({
      state: {
        ...macState,
        platform: 'linux',
        launchAtLogin: false,
        launchAtLoginSupported: false,
        launchAtLoginUnsupportedReason: 'linux'
      }
    })
    expect(linux).toContain('Launch at login is not available on Linux yet.')
    expect(linux).not.toContain('Start minimized to tray')

    const dev = render({
      state: {
        ...macState,
        launchAtLogin: false,
        launchAtLoginSupported: false,
        launchAtLoginUnsupportedReason: 'unpackaged'
      }
    })
    expect(dev).toContain('Launch at login is available in packaged builds of BotArk.')

    const portable = render({
      state: {
        ...macState,
        platform: 'win32',
        launchAtLogin: false,
        launchAtLoginSupported: false,
        launchAtLoginUnsupportedReason: 'portable'
      }
    })
    expect(portable).toContain('Launch at login is unavailable for this portable build')
  })

  it('prompts the user to approve BotArk in System Settings when macOS requires approval', () => {
    const html = render({ state: { ...macState, launchAtLoginRequiresApproval: true } })
    expect(html).toContain('Approve BotArk in System Settings › General › Login Items')
  })

  it('warns when the tray could not be created or the bridge is unavailable', () => {
    const noTray = render({ state: { ...macState, trayAvailable: false } })
    expect(noTray).toContain('The system tray could not be created on this desktop')

    const web = render({ available: false, state: null })
    expect(web).toContain('Tray settings are available in the desktop app.')

    const withError = render({ error: 'Tray settings are unavailable.' })
    expect(withError).toContain('role="alert"')
    expect(withError).toContain('Tray settings are unavailable.')
  })
})
