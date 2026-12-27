import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DispatchApprovalDecisionView, DispatchMcpBridge } from '@shared/dispatchMcp'
import { DecisionInbox } from '@/components/workspace/DecisionInbox'
import { useRooms } from '@/rooms/roomStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { createDecisionSourceRegistry, toMobileSyncedDecision, type DecisionItem } from './decisionsModel'
import {
  createDispatchDecisionSource,
  DISPATCH_DECISION_SOURCE_NAME,
  dispatchDecisionSourceName,
  mapDispatchApprovalToDecision
} from './dispatchDecisionSource'

const originalLocale = usePrefsStore.getState().locale

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
  vi.unstubAllGlobals()
})

const NOW = 1_800_000_060_000

function sampleCard(): DispatchApprovalDecisionView {
  return {
    id: 'dispatch:req_1',
    tokenId: 'tok_claude',
    tokenLabel: 'Claude Desktop',
    clientAddress: '127.0.0.1',
    tool: 'delegate_task',
    category: 'send',
    target: 'acc_grok_1:agent_research',
    agentName: 'Research Bot',
    accountLabel: 'researcher@example.com',
    summary: 'Summarize today\'s AI news in 5 bullets',
    createdAtMs: NOW - 5_000,
    expiresAtMs: NOW + 55_000,
    status: 'pending'
  }
}

describe('dispatchDecisionSource', () => {
  it('maps pending dispatch approvals into internal DecisionItems with caller, category, target, and summary', () => {
    usePrefsStore.setState({ locale: 'en' })
    const item = mapDispatchApprovalToDecision(sampleCard())
    expect(item).toMatchObject({
      id: 'dispatch:req_1',
      source: 'internal',
      accountId: 'acc_grok_1',
      platformId: 'grok',
      status: 'pending',
      createdAt: NOW - 5_000,
      expiresAt: NOW + 55_000
    })
    expect(item.title).toContain('Claude Desktop')
    expect(item.title).toContain('Research Bot')
    expect(item.detail).toContain('Summarize today\'s AI news in 5 bullets')
    expect(item.detail).toContain('researcher@example.com')
    expect(item.options.map((o) => o.id)).toEqual(['allow_once', 'deny'])
    expect(item.sourceName).toBe(DISPATCH_DECISION_SOURCE_NAME)
    expect(toMobileSyncedDecision(item)).toMatchObject({
      sourceName: 'Dispatch MCP',
      callerLabel: 'Claude Desktop'
    })
    expect(dispatchDecisionSourceName(item)).toContain('Claude Desktop')
  })

  it('resolves room:<id> targets to the room title and roomId without accountId="room" or a hardcoded grok platform', () => {
    usePrefsStore.setState({ locale: 'en' })
    useRooms.setState({
      rooms: [
        {
          id: 'room-a',
          title: 'Release Review',
          mode: 'auto',
          limit: 8,
          brief: '',
          coordinatorId: 'bot_h',
          members: [
            { botId: 'bot_h', accountId: 'acc_h', platform: 'hermes', name: 'Hermes', cursor: 0 },
            { botId: 'bot_q', accountId: 'acc_q', platform: 'qwen', name: 'Qwen', cursor: 0 }
          ],
          messages: []
        }
      ]
    })
    const item = mapDispatchApprovalToDecision({
      ...sampleCard(),
      id: 'dispatch:req_room',
      tool: 'stop_run',
      category: 'manage',
      target: 'room:room-a',
      agentName: undefined,
      accountLabel: undefined,
      summary: 'Stop run room:room-a'
    }, NOW)

    expect(item.roomId).toBe('room-a')
    expect(item.accountId).toBe('')
    expect(item.botId).toBeUndefined()
    expect(item.platformId).toBe('hermes')
    expect(item.title).toContain('Release Review')
    expect(item.title).not.toContain('room-a')
    expect(item.detail).toContain('Release Review')
    expect(toMobileSyncedDecision(item)).toMatchObject({
      roomId: 'room-a',
      accountId: '',
      platformId: 'hermes',
      sourceName: 'Dispatch MCP',
      callerLabel: 'Claude Desktop'
    })

    // Unknown room falls back to the raw room id for the label, still without accountId="room".
    const orphan = mapDispatchApprovalToDecision({
      ...sampleCard(),
      id: 'dispatch:req_orphan',
      tool: 'stop_run',
      category: 'manage',
      target: 'room:deleted-room',
      agentName: undefined
    }, NOW)
    expect(orphan.roomId).toBe('deleted-room')
    expect(orphan.accountId).toBe('')
    expect(orphan.title).toContain('deleted-room')
    useRooms.setState({ rooms: [] })
  })

  it('localizes approval card copy across all six supported locales', () => {
    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    usePrefsStore.setState({ locale: 'en' })
    const englishTitle = mapDispatchApprovalToDecision(sampleCard()).title
    for (const locale of locales) {
      usePrefsStore.setState({ locale })
      const item = mapDispatchApprovalToDecision(sampleCard())
      expect(item.title).toContain('Claude Desktop')
      expect(item.title).toContain('Research Bot')
      if (locale !== 'en') expect(item.title, locale).not.toBe(englishTitle)
      const html = renderToStaticMarkup(
        createElement(DecisionInbox, {
          items: [item],
          onDecide: async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'allow_once' }),
          sourceName: dispatchDecisionSourceName,
          now: NOW
        })
      )
      expect(html).toContain('Claude Desktop')
      expect(html).toContain('data-decision-option="allow_once"')
      expect(html).toContain('data-decision-option="deny"')
    }
  })

  it('lists and decides dispatch cards through the dispatchMcp bridge via DecisionSourceRegistry', async () => {
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      if (req.op === 'listPendingDecisions') {
        return {
          config: {
            allowedTargets: [],
            confirmEachTask: true,
            categoryPolicies: {
              read: 'allow',
              send: 'ask',
              manage: 'deny',
              tools: 'ask',
              file: 'deny',
              credentials: 'deny',
              payment: 'deny'
            },
            hasToken: true,
            tokens: []
          },
          runtime: { running: true },
          decisions: [sampleCard()]
        }
      }
      if (req.op === 'decideApproval') {
        return {
          config: {
            allowedTargets: [],
            confirmEachTask: true,
            categoryPolicies: {
              read: 'allow',
              send: 'ask',
              manage: 'deny',
              tools: 'ask',
              file: 'deny',
              credentials: 'deny',
              payment: 'deny'
            },
            hasToken: true,
            tokens: []
          },
          runtime: { running: true },
          decisionResult: { ok: true, optionId: req.optionId }
        }
      }
      throw new Error(`Unexpected op: ${req.op}`)
    })
    vi.stubGlobal('window', { electron: { dispatchMcp: { request } } })

    const source = createDispatchDecisionSource()
    const registry = createDecisionSourceRegistry([source])
    const items = await registry.list()
    expect(items).toHaveLength(1)
    expect(items[0]!.id).toBe('dispatch:req_1')

    const outcome = await registry.decide(items[0] as DecisionItem, 'allow_once', NOW)
    expect(outcome).toEqual({ ok: true, status: 'resolved', optionId: 'allow_once' })
    expect(request).toHaveBeenCalledWith({ op: 'decideApproval', decisionId: 'dispatch:req_1', optionId: 'allow_once' })
  })
})
