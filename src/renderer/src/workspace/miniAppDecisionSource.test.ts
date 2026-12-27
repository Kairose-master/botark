import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DISPATCH_CATEGORY_POLICIES, type DispatchMcpBridge } from '@shared/dispatchMcp'
import type { MiniAppApprovalDecisionView } from '@shared/miniApps'
import { DecisionInbox } from '@/components/workspace/DecisionInbox'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { createDecisionSourceRegistry, type DecisionItem } from './decisionsModel'
import {
  createMiniAppDecisionSource,
  mapMiniAppApprovalToDecision,
  miniAppDecisionSourceName
} from './miniAppDecisionSource'

const originalLocale = usePrefsStore.getState().locale

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
  vi.unstubAllGlobals()
})

const NOW = 1_800_000_060_000

function sampleCard(overrides: Partial<MiniAppApprovalDecisionView> = {}): MiniAppApprovalDecisionView {
  return {
    id: 'miniapp:req_1',
    appId: 'word-count',
    name: 'Word Counter',
    description: 'Counts words in a text string',
    tokenId: 'tok_claude',
    tokenLabel: 'Claude Desktop',
    clientAddress: '127.0.0.1',
    digest: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
    code: 'function run(input) { return { count: input.text.split(/\\s+/).length }; }',
    permissions: [],
    isUpdate: false,
    createdAtMs: NOW - 5_000,
    expiresAtMs: NOW + 55_000,
    status: 'pending',
    ...overrides
  }
}

describe('miniAppDecisionSource', () => {
  it('maps pending mini app approvals into DecisionItems with schemas, digest, and Approve/Reject options', () => {
    usePrefsStore.setState({ locale: 'en' })
    const item = mapMiniAppApprovalToDecision(sampleCard(), NOW)
    expect(item).toMatchObject({
      id: 'miniapp:req_1',
      source: 'internal',
      callerLabel: 'Claude Desktop',
      status: 'pending',
      createdAt: NOW - 5_000,
      expiresAt: NOW + 55_000
    })
    expect(item.title).toContain('Word Counter')
    expect(item.title).toContain('Claude Desktop')
    expect(item.miniApp).toMatchObject({
      appId: 'word-count',
      digest: sampleCard().digest,
      isUpdate: false
    })
    expect(item.options.map((o) => o.id)).toEqual(['approve', 'reject'])
    expect(miniAppDecisionSourceName(item)).toContain('Claude Desktop')
  })

  it('renders the Decision Inbox mini app card with schemas, compute-only badge, and code toggle across all 6 locales', () => {
    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    usePrefsStore.setState({ locale: 'en' })
    const englishTitle = mapMiniAppApprovalToDecision(sampleCard(), NOW).title
    for (const locale of locales) {
      usePrefsStore.setState({ locale })
      const item = mapMiniAppApprovalToDecision(sampleCard(), NOW)
      expect(item.title).toContain('Word Counter')
      expect(item.title).toContain('Claude Desktop')
      if (locale !== 'en') expect(item.title, locale).not.toBe(englishTitle)

      const html = renderToStaticMarkup(
        createElement(DecisionInbox, {
          items: [item],
          onDecide: async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'approve' }),
          sourceName: miniAppDecisionSourceName,
          now: NOW
        })
      )
      expect(html).toContain('Claude Desktop')
      expect(html).toContain('Word Counter')
      expect(html).toContain('word-count')
      expect(html).toContain('abcdef012345')
      expect(html).toContain('data-miniapp-code-toggle="true"')
      expect(html).toContain('data-decision-option="approve"')
      expect(html).toContain('data-decision-option="reject"')
    }
  })

  it('lists and decides mini app cards through the dispatchMcp bridge via DecisionSourceRegistry', async () => {
    const baseState = {
      config: {
        allowedTargets: [],
        confirmEachTask: true,
        categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
        hasToken: true,
        tokens: []
      },
      runtime: { running: true }
    }
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      if (req.op === 'listPendingMiniAppDecisions') {
        return { ...baseState, miniAppDecisions: [sampleCard()] }
      }
      if (req.op === 'decideMiniAppApproval') {
        return { ...baseState, miniAppDecisionResult: { ok: true, optionId: req.optionId } }
      }
      throw new Error(`Unexpected op: ${req.op}`)
    })
    vi.stubGlobal('window', { electron: { dispatchMcp: { request } } })

    const source = createMiniAppDecisionSource()
    const registry = createDecisionSourceRegistry([source])
    const items = await registry.list()
    expect(items).toHaveLength(1)
    expect(items[0]!.id).toBe('miniapp:req_1')

    const outcome = await registry.decide(items[0] as DecisionItem, 'approve', NOW)
    expect(outcome).toEqual({ ok: true, status: 'resolved', optionId: 'approve' })
    expect(request).toHaveBeenCalledWith({
      op: 'decideMiniAppApproval',
      decisionId: 'miniapp:req_1',
      optionId: 'approve'
    })
  })
})
