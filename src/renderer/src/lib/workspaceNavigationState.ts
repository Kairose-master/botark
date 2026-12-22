import { useRooms } from '@/rooms/roomStore'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { buildWorkspaceNavigationItems, type WorkspaceNavigationItem } from './workspaceNavigation'

export function workspaceNavigationSnapshot(): WorkspaceNavigationItem[] {
  const state = useBotStore.getState()
  return buildWorkspaceNavigationItems({
    groups: state.groups,
    bots: state.bots,
    localRooms: useRooms.getState().rooms,
    peerRooms: usePeerSyncState.getState().state?.rooms ?? [],
    peerPinned: usePeerRoomPrefs.getState().pinned
  })
}

export function selectWorkspaceNavigationItem(item: WorkspaceNavigationItem): void {
  if (item.kind === 'peerRoom') {
    useBotStore.setState({
      selectedBotId: null,
      settingsOpen: false,
      canvasOpen: false,
      webSessionOpen: false,
      webSessionTargetUrl: null
    })
    usePeerSelection.getState().selectRoom(item.id)
    return
  }
  useBotStore.getState().selectBot(item.id)
}
