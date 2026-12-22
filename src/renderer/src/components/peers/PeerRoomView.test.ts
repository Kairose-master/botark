import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerRoomView as PeerRoom, PeerSyncStateView } from '@shared/peerSync'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePrefsStore } from '@/store/prefsStore'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { PeerRoomInspectorPanel } from './PeerRoomInspectorPanel'
import { PeerRoomView } from './PeerRoomView'

vi.mock('@/services/peerSyncBridge', () => ({
  usePeerSyncState: vi.fn()
}))

vi.mock('@/lib/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/i18n')>()
  return { ...actual, useT: () => (text: string, vars?: Record<string, string | number>) => actual.translate('en', text, vars) }
})

const room: PeerRoom = {
  roomId: 'room-1',
  title: '设计评审群',
  epoch: 1,
  joinedEpoch: 1,
  role: 'admin',
  muted: false,
  archived: false,
  left: false,
  adminRevoked: false,
  conflict: null,
  members: [
    { peerId: 'p1', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true },
    { peerId: 'p2', role: 'member', joinedEpoch: 1, label: 'Lin', linked: false }
  ],
  bots: [{ botRef: 'b1', ownerPeerId: 'p1', certId: 'cert-1', displayName: 'Gemini 纪要员' }]
}

function makeState(overrides: Partial<PeerSyncStateView> = {}): PeerSyncStateView {
  return {
    running: true,
    disabledReason: null,
    port: 1,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [],
    transcripts: {},
    rooms: [room],
    roomTranscripts: {
      'room-1': [
        {
          id: 'm1',
          roomId: 'room-1',
          epoch: 1,
          lamport: 1,
          from: 'p2',
          botName: 'Gemini 纪要员',
          body: '侧边栏已经和普通 Bot 对齐了',
          at: 100,
          direction: 'in'
        }
      ]
    },
    localBots: [{ roomId: 'room-1', botRef: 'b1', certId: 'cert-1', displayName: 'Gemini 纪要员' }],
    pendingBots: [],
    botApprovals: [{
      approvalId: 'approval-1',
      nonce: 'n1',
      roomId: 'room-1',
      rosterEpoch: 1,
      certId: 'cert-1',
      displayName: 'Gemini 纪要员',
      body: '建议把群组房间放进工作区列表',
      expiresAt: Date.now() + 60_000
    } as PeerSyncStateView['botApprovals'][number]],
    relay: { enabled: false, url: null, status: 'off', error: null },
    ...overrides
  }
}

const sync = {
  approveBot: vi.fn(async () => undefined),
  denyBot: vi.fn(async () => undefined),
  dispatchBot: vi.fn(async () => undefined),
  recallBot: vi.fn(async () => undefined),
  revokeBotCert: vi.fn(async () => undefined),
  admitBot: vi.fn(async () => undefined),
  attachBot: vi.fn(async () => undefined)
}

describe('Peer group room Grok-style view and inspector', () => {
  beforeEach(() => {
    vi.mocked(usePeerSyncState).mockReturnValue(makeState())
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ selectedBotId: null, infoPanelOpen: true })
    usePeerSelection.getState().clear()
    vi.stubGlobal('window', { electron: { peerSync: sync } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('renders the Grok-style capsule header, bots-aware status, bot names and decision inbox', () => {
    const html = renderToStaticMarkup(createElement(PeerRoomView, { roomId: 'room-1' }))
    expect(html).toContain('data-peer-room-header-capsule')
    expect(html).toContain('设计评审群')
    expect(html).toContain('Human messages and bots')
    expect(html).toContain('data-peer-message-id="m1"')
    expect(html).toContain('Gemini 纪要员')
    expect(html).toContain('侧边栏已经和普通 Bot 对齐了')
    expect(html).toContain('Decision inbox')
    expect(html).toContain('建议把群组房间放进工作区列表')
    expect(html).toContain('Approve reply')
    expect(html).toContain('Deny reply')
  })

  it('renders the inspector with members, bot management and room actions', () => {
    const html = renderToStaticMarkup(createElement(PeerRoomInspectorPanel, { roomId: 'room-1' }))
    expect(html).toContain('Room members')
    expect(html).toContain('Ada')
    expect(html).toContain('Lin')
    expect(html).toContain('Not directly connected')
    expect(html).toContain('Bots')
    expect(html).toContain('Gemini 纪要员')
    expect(html).toContain('Dispatch bot')
    expect(html).toContain('Recall bot')
    expect(html).toContain('Revoke certificate')
    expect(html).toContain('Attach bot')
    expect(html).toContain('Human messages and bots')
    expect(html).toContain('Leave room')
  })
})
