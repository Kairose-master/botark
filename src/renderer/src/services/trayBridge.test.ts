import { afterEach, describe, expect, it } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { countPendingTrayDecisions, openDecisionInboxFromTray } from './trayBridge'

const NOW = 1_800_000_000_000
const originalCanvas = {
  canvasOpen: useBotStore.getState().canvasOpen,
  canvasLens: useBotStore.getState().canvasLens,
  settingsOpen: useBotStore.getState().settingsOpen
}

afterEach(() => {
  useBotStore.setState(originalCanvas)
})

describe('countPendingTrayDecisions', () => {
  it('dedupes across sources and ignores resolved, expired, and unknown-account items', () => {
    const count = countPendingTrayDecisions({
      adapterApprovals: {
        acc_1: [
          { id: 'a1', status: 'pending' },
          { id: 'a2', status: 'approved' },
          { id: 'a3', status: 'expired' }
        ],
        acc_unknown: [{ id: 'ghost', status: 'pending' }]
      },
      knownAccountIds: new Set(['acc_1']),
      dispatchDecisionIds: ['d1', 'd1'],
      miniAppDecisionIds: ['m1'],
      credentialDecisionIds: ['c1'],
      peerApprovals: [
        { approvalId: 'p1', expiresAt: NOW + 60_000 },
        { approvalId: 'p2', expiresAt: NOW - 1 }
      ],
      dsBotSecretRequests: [
        { accountId: 'ds1', id: 's1', status: 'pending' },
        { accountId: 'ds1', id: 's2', status: 'filled' },
        { accountId: 'ds1', id: 's3', status: 'pending', expiresAt: NOW - 1 }
      ],
      now: NOW
    })
    // a1, d1, m1, c1, p1, s1
    expect(count).toBe(6)
  })

  it('returns 0 when nothing is pending', () => {
    expect(
      countPendingTrayDecisions({
        adapterApprovals: {},
        dispatchDecisionIds: [],
        miniAppDecisionIds: [],
        credentialDecisionIds: [],
        peerApprovals: [],
        dsBotSecretRequests: [],
        now: NOW
      })
    ).toBe(0)
  })
})

describe('openDecisionInboxFromTray', () => {
  it('opens the Workspace Canvas on the overview lens where the Decision Inbox lives', () => {
    useBotStore.setState({ canvasOpen: false, canvasLens: 'artifacts', settingsOpen: true })
    openDecisionInboxFromTray()
    expect(useBotStore.getState()).toMatchObject({
      canvasOpen: true,
      canvasLens: 'overview',
      settingsOpen: false
    })
  })
})
