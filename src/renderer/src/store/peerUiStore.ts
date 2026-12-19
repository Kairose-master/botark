import { create } from 'zustand'

interface PeerUiState {
  selectedPeerId: string | null
  selectPeer: (peerId: string | null) => void
}

/** Which human peer DM is open. Independent of the selected local bot. */
export const usePeerUi = create<PeerUiState>((set) => ({
  selectedPeerId: null,
  selectPeer: (peerId) => set({ selectedPeerId: peerId })
}))
