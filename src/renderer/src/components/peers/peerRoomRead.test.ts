import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from './peerRoomPrefs'
import { isViewingPeerRoom, markPeerRoomReadIfViewing } from './peerRoomRead'

describe('PeerSync room read visibility', () => {
  beforeEach(() => {
    useBotStore.setState({ selectedBotId: null, settingsOpen: false, canvasOpen: false, webSessionOpen: false })
    usePeerSelection.getState().clear()
    usePeerSelection.getState().selectRoom('room-a')
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    usePeerSelection.getState().clear()
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
    useBotStore.setState({ settingsOpen: false, canvasOpen: false, webSessionOpen: false })
  })

  it('only marks a PeerSync room read while it is visible, focused and not covered', () => {
    expect(isViewingPeerRoom('room-a')).toBe(true)
    markPeerRoomReadIfViewing('room-a', 50)
    expect(usePeerRoomPrefs.getState().lastRead['room-a']).toBe(50)

    usePeerRoomPrefs.setState({ lastRead: {} })
    vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => true })
    expect(isViewingPeerRoom('room-a')).toBe(false)
    markPeerRoomReadIfViewing('room-a', 80)
    expect(usePeerRoomPrefs.getState().lastRead['room-a']).toBeUndefined()

    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => false })
    expect(isViewingPeerRoom('room-a')).toBe(false)
    markPeerRoomReadIfViewing('room-a', 90)
    expect(usePeerRoomPrefs.getState().lastRead['room-a']).toBeUndefined()

    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true })
    useBotStore.setState({ webSessionOpen: true })
    expect(isViewingPeerRoom('room-a')).toBe(false)
    markPeerRoomReadIfViewing('room-a', 100)
    expect(usePeerRoomPrefs.getState().lastRead['room-a']).toBeUndefined()

    useBotStore.setState({ webSessionOpen: false, canvasOpen: true })
    expect(isViewingPeerRoom('room-a')).toBe(false)
    useBotStore.setState({ canvasOpen: false, settingsOpen: true })
    expect(isViewingPeerRoom('room-a')).toBe(false)
    useBotStore.setState({ settingsOpen: false })
    expect(isViewingPeerRoom('room-a')).toBe(true)
  })

  it('does not mark another room read when a different room is selected', () => {
    usePeerSelection.getState().selectRoom('room-b')
    expect(isViewingPeerRoom('room-a')).toBe(false)
    markPeerRoomReadIfViewing('room-a', 120)
    expect(usePeerRoomPrefs.getState().lastRead['room-a']).toBeUndefined()
    markPeerRoomReadIfViewing('room-b', 121)
    expect(usePeerRoomPrefs.getState().lastRead['room-b']).toBe(121)
  })
})
