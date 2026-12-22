import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { usePeerRoomPrefs } from './peerRoomPrefs'

/** True only when this PeerSync room is actually on screen in a visible, focused window. */
export function isViewingPeerRoom(roomId: string): boolean {
  const botState = useBotStore.getState()
  if (botState.settingsOpen || botState.canvasOpen || botState.webSessionOpen) return false
  if (usePeerSelection.getState().selectedRoomId !== roomId) return false
  if (typeof document === 'undefined') return true
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
  return true
}

export function markPeerRoomReadIfViewing(roomId: string, at?: number): void {
  if (!isViewingPeerRoom(roomId)) return
  usePeerRoomPrefs.getState().markRead(roomId, at)
}
