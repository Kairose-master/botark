import { afterEach, describe, expect, it } from 'vitest'
import type { PeerRoomView } from '@shared/peerSync'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { isViewingPeerRoom, markPeerRoomReadIfViewing } from '@/components/peers/peerRoomRead'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { useRooms } from '@/rooms/roomStore'
import type { CollabRoom } from '@/rooms/model'
import type { Bot, BotGroup } from '@/types'
import { buildWorkspaceNavigationItems } from './workspaceNavigation'
import { selectWorkspaceNavigationItem, workspaceNavigationSnapshot } from './workspaceNavigationState'

function bot(id: string, groupId: string, pinned?: boolean): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId: 'meta-muse',
    groupId,
    accountIds: [],
    activeAccountId: '',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...(pinned ? { pinned: true } : {})
  }
}

function localRoom(id: string, pinned?: boolean): CollabRoom {
  return {
    id,
    title: id,
    members: [],
    messages: [],
    mode: 'manual',
    limit: 4,
    brief: '',
    ...(pinned ? { pinned: true } : {})
  }
}

function peerRoom(roomId: string, archived = false): PeerRoomView {
  return {
    roomId,
    title: roomId,
    epoch: 1,
    joinedEpoch: 1,
    role: 'admin',
    muted: false,
    archived,
    left: false,
    adminRevoked: false,
    conflict: null,
    members: [],
    bots: []
  }
}

const groups: BotGroup[] = [
  { id: 'g1', name: 'Workspace' },
  { id: 'g2', name: 'Beta' }
]
const bots = [bot('b1', 'g1'), bot('b2', 'g2'), bot('b3', 'g1', true)]
const localRooms = [localRoom('r1'), localRoom('r2', true)]
const peerRooms = [peerRoom('p1'), peerRoom('p2', true), peerRoom('p3')]
const peerPinned = { p3: true }

afterEach(() => {
  useBotStore.setState({ bots: [], groups: [{ id: 'default', name: 'Workspace' }], selectedBotId: null })
  useRooms.setState({ rooms: [] })
  usePeerSelection.getState().clear()
  usePeerSyncState.setState({ state: null })
  usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
})

describe('unified workspace navigation order', () => {
  it('orders pinned entries first, then each section with local and PeerSync rooms', () => {
    const items = buildWorkspaceNavigationItems({
      groups,
      bots,
      localRooms,
      peerRooms,
      peerPinned
    })
    expect(items).toEqual([
      { kind: 'bot', id: 'b3' },
      { kind: 'localRoom', id: 'r2' },
      { kind: 'peerRoom', id: 'p3' },
      { kind: 'bot', id: 'b1' },
      { kind: 'localRoom', id: 'r1' },
      { kind: 'peerRoom', id: 'p1' },
      { kind: 'peerRoom', id: 'p2' },
      { kind: 'bot', id: 'b2' }
    ])
  })

  it('walks bots, local rooms and PeerSync rooms with Alt+Up/Down and selects with the shared helper', () => {
    useBotStore.setState({
      bots,
      groups,
      selectedBotId: 'b1'
    })
    useRooms.setState({ rooms: localRooms })
    usePeerSyncState.setState({ state: { rooms: peerRooms } as never })
    usePeerRoomPrefs.setState({ pinned: peerPinned, lastRead: {}, appearance: {} })

    expect(workspaceNavigationSnapshot()).toHaveLength(8)

    useBotStore.getState().selectAdjacentBot(1)
    expect(useBotStore.getState().selectedBotId).toBe('r1')
    useBotStore.getState().selectAdjacentBot(1)
    expect(usePeerSelection.getState().selectedRoomId).toBe('p1')
    expect(useBotStore.getState().selectedBotId).toBeNull()
    useBotStore.getState().selectAdjacentBot(1)
    expect(usePeerSelection.getState().selectedRoomId).toBe('p2')
    useBotStore.getState().selectAdjacentBot(1)
    expect(useBotStore.getState().selectedBotId).toBe('b2')
    expect(usePeerSelection.getState().selectedRoomId).toBeNull()

    selectWorkspaceNavigationItem({ kind: 'localRoom', id: 'r1' })
    expect(useBotStore.getState().selectedBotId).toBe('r1')
    selectWorkspaceNavigationItem({ kind: 'peerRoom', id: 'p3' })
    expect(usePeerSelection.getState().selectedRoomId).toBe('p3')
    expect(useBotStore.getState().selectedBotId).toBeNull()
  })

  it('clears a lingering bot web session when entering a PeerSync room so unread can clear', () => {
    useBotStore.setState({
      bots,
      groups,
      selectedBotId: 'b1',
      webSessionOpen: true,
      webSessionTargetUrl: 'https://example.test/session'
    })
    useRooms.setState({ rooms: localRooms })
    usePeerSyncState.setState({ state: { rooms: peerRooms } as never })
    usePeerRoomPrefs.setState({ pinned: peerPinned, lastRead: {}, appearance: {} })

    selectWorkspaceNavigationItem({ kind: 'peerRoom', id: 'p1' })
    expect(usePeerSelection.getState().selectedRoomId).toBe('p1')
    expect(useBotStore.getState().selectedBotId).toBeNull()
    expect(useBotStore.getState().webSessionOpen).toBe(false)
    expect(useBotStore.getState().webSessionTargetUrl).toBeNull()
    expect(isViewingPeerRoom('p1')).toBe(true)
    markPeerRoomReadIfViewing('p1', 123)
    expect(usePeerRoomPrefs.getState().lastRead.p1).toBe(123)

    useBotStore.setState({
      selectedBotId: 'r1',
      webSessionOpen: true,
      webSessionTargetUrl: 'https://example.test/session'
    })
    usePeerSelection.getState().clear()
    useBotStore.getState().selectAdjacentBot(1)
    expect(usePeerSelection.getState().selectedRoomId).toBe('p1')
    expect(useBotStore.getState().webSessionOpen).toBe(false)
    expect(useBotStore.getState().webSessionTargetUrl).toBeNull()
  })
})
