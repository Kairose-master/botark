import { create } from 'zustand'

interface PeerUiState {
  selectedPeerId: string | null
  selectedRoomId: string | null
  selectPeer: (peerId: string | null) => void
  selectRoom: (roomId: string | null) => void
}

/** Which human peer DM or peer room is open. Independent of the selected local bot. */
export const usePeerUi = create<PeerUiState>((set) => ({
  selectedPeerId: null,
  selectedRoomId: null,
  selectPeer: (peerId) => set({ selectedPeerId: peerId, selectedRoomId: null }),
  selectRoom: (roomId) => set(roomId ? { selectedRoomId: roomId, selectedPeerId: null } : { selectedRoomId: null })
}))
