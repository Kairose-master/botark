import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MuseQuotaSnapshot } from '@shared/ipc'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { usePrefsStore } from '@/store/prefsStore'
import { QuotaSection } from './QuotaSection'
import {
  createQuotaRequestGate,
  describeMuseQuotaError,
  resolveQuotaView,
  sanitizeQuotaErrorMessage,
  type QuotaViewState
} from './quotaDisplay'

const botStoreState = vi.hoisted(() => ({
  accounts: {} as Record<string, { status?: string }>
}))

vi.mock('@/store/botStore', () => ({
  useBotStore: <T,>(selector: (state: typeof botStoreState) => T): T => selector(botStoreState)
}))

const originalLocale = usePrefsStore.getState().locale

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
  botStoreState.accounts = {}
})

function failedSnapshot(overrides: Partial<MuseQuotaSnapshot>): MuseQuotaSnapshot {
  return {
    fetchedAt: Date.now(),
    stale: false,
    success: false,
    subscription: null,
    ...overrides
  }
}

describe('Muse quota sidebar error surfacing (Issue #162)', () => {
  it('no longer swallows quota failures that generic sidebar compat hid as undefined', () => {
    usePrefsStore.setState({ locale: 'zh' })
    const cases: Array<[Partial<MuseQuotaSnapshot>, string]> = [
      [
        { error: 'quota: fetchSubscriptionAction unavailable (HTTP 404)', errorCode: 'action_not_found', errorStatus: 404 },
        'Muse 额度接口已更新'
      ],
      [
        { error: 'quota: not signed in (401)', errorCode: 'signed_out', errorStatus: 401 },
        'Muse 登录状态已失效'
      ],
      [
        { error: 'Sign in to muse.ai first', errorCode: 'signed_out' },
        'Muse 登录状态已失效'
      ],
      [
        { error: 'quota: blocked by Muse security check (HTTP 403)', errorCode: 'challenge', errorStatus: 403 },
        'Muse 安全验证拦截了额度请求（HTTP 403）'
      ],
      [
        { error: 'quota: request timed out', errorCode: 'timeout' },
        '获取 Muse 额度超时'
      ],
      [
        { error: 'quota: HTTP 503', errorCode: 'http', errorStatus: 503 },
        '获取 Muse 额度失败（HTTP 503）'
      ]
    ]

    for (const [patch, expected] of cases) {
      const snap = failedSnapshot(patch)
      if (patch.errorCode === 'action_not_found' || patch.errorCode === 'signed_out') {
        expect(cleanSidebarError(snap.error)).toBeUndefined()
      }
      expect(describeMuseQuotaError(snap)).toContain(expected)
    }
  })

  it('maps legacy string-only errors and raw IPC rejections without leaking internal wrappers or secrets', () => {
    usePrefsStore.setState({ locale: 'zh' })
    expect(describeMuseQuotaError('quota: fetchSubscriptionAction unavailable (HTTP 404)')).toContain('Muse 额度接口已更新')
    expect(describeMuseQuotaError('quota: not signed in (403)')).toContain('Muse 登录状态已失效')
    expect(
      describeMuseQuotaError(
        new Error("Error invoking remote method 'bothub:muse:quota:refresh': MuseGatewayError: Muse account proxy updated")
      )
    ).toBe('Muse 连接正在更新，请稍后重试')

    const dirty =
      "Error invoking remote method 'bothub:muse:quota:refresh': Error: hatch_sess=secret-cookie-value Bearer tok.secret.value eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    const sanitized = sanitizeQuotaErrorMessage(dirty)
    expect(sanitized).not.toContain('Error invoking remote method')
    expect(sanitized).not.toContain('secret-cookie-value')
    expect(sanitized).not.toContain('tok.secret.value')
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('localizes quota error states in English and Japanese', () => {
    const snap = failedSnapshot({
      error: 'quota: blocked by Muse security check (HTTP 403)',
      errorCode: 'challenge',
      errorStatus: 403
    })
    usePrefsStore.setState({ locale: 'en' })
    expect(describeMuseQuotaError(snap)).toBe(
      'Muse security check blocked the usage request (HTTP 403). Complete it in the web session and retry.'
    )
    usePrefsStore.setState({ locale: 'ja' })
    const ja = describeMuseQuotaError(snap)
    expect(ja).toContain('Muse')
    expect(ja).toContain('(HTTP 403)')
    expect(ja).not.toContain('安全验证')
  })

  it('returns undefined for healthy snapshots without errors', () => {
    expect(describeMuseQuotaError(failedSnapshot({ success: true }))).toBeUndefined()
    expect(describeMuseQuotaError(undefined)).toBeUndefined()
  })
})

describe('Muse quota per-account view isolation and refresh sequencing', () => {
  it('never exposes account A snapshot or error while rendering account B', () => {
    const view: QuotaViewState = {
      accountId: 'acc_a',
      snap: failedSnapshot({
        success: true,
        subscription: {
          tier: { tierId: 'pro', name: 'Account A Plan', tierCode: 'PRO', isPaid: true, rank: 1 },
          usage: { state: 'METERED', percentUsed: 88, resetsAt: null, quotaStatus: 'SUFFICIENT' },
          statusSubtitle: null,
          usageRowLabel: null,
          usageRowValueLabel: null,
          usageRowFooter: null,
          billingSubtitle: null,
          topupBalance: null,
          topupTotal: null,
          topupRowLabel: null,
          topupRowValueLabel: null,
          topupEligible: null,
          entryPointCtaLabel: 'Upgrade'
        }
      }),
      error: 'stale error A'
    }
    expect(resolveQuotaView(view, 'acc_a').snap?.subscription?.tier.name).toBe('Account A Plan')
    expect(resolveQuotaView(view, 'acc_b')).toEqual({ snap: null, error: undefined })
  })

  it('drops late responses from an older refresh or a previously selected account', () => {
    const gate = createQuotaRequestGate()
    const slowAccountA = gate.begin()
    gate.invalidate() // user switched to account B
    const fastAccountB = gate.begin()

    expect(gate.isCurrent(slowAccountA)).toBe(false)
    expect(gate.isCurrent(fastAccountB)).toBe(true)

    const manualRefreshB = gate.begin()
    expect(gate.isCurrent(fastAccountB)).toBe(false)
    expect(gate.isCurrent(manualRefreshB)).toBe(true)
  })

  it('renders sign-in prompt for offline accounts and unavailable state for online accounts', () => {
    usePrefsStore.setState({ locale: 'zh' })
    botStoreState.accounts = {
      acc_offline: { status: 'offline' },
      acc_online: { status: 'online' }
    }
    const offlineHtml = renderToStaticMarkup(createElement(QuotaSection, { accountId: 'acc_offline' }))
    expect(offlineHtml).toContain('额度管理')
    expect(offlineHtml).toContain('请先登录 Muse 账号')

    const onlineHtml = renderToStaticMarkup(createElement(QuotaSection, { accountId: 'acc_online' }))
    expect(onlineHtml).toContain('用量不可用')
    expect(onlineHtml).toContain('前往 Muse 查看')
  })
})
