import { create } from 'zustand'

/** Selected human peer. This is not `selectedBotId`, which routes to a bot or a room. */
export const usePeerSelection = create<{
  selectedPeerId: string | null
  pairingOpen: boolean
  selectPeer: (peerId: string | null) => void
  setPairingOpen: (open: boolean) => void
  clear: () => void
}>((set) => ({
  selectedPeerId: null,
  pairingOpen: false,
  selectPeer: (peerId) => set({ selectedPeerId: peerId, pairingOpen: false }),
  setPairingOpen: (open) => set({ pairingOpen: open }),
  clear: () => set({ selectedPeerId: null, pairingOpen: false })
}))
