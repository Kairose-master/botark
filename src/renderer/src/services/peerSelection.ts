import { create } from 'zustand'

/**
 * Selected human peer or PeerSync group room.
 * This is not `selectedBotId`, which routes to a bot or a collaboration room.
 */
export const usePeerSelection = create<{
  selectedPeerId: string | null
  selectedRoomId: string | null
  creatingRoom: boolean
  pairingOpen: boolean
  selectPeer: (peerId: string | null) => void
  selectRoom: (roomId: string | null) => void
  setCreatingRoom: (open: boolean) => void
  setPairingOpen: (open: boolean) => void
  clear: () => void
}>((set) => ({
  selectedPeerId: null,
  selectedRoomId: null,
  creatingRoom: false,
  pairingOpen: false,
  selectPeer: (peerId) => set({
    selectedPeerId: peerId,
    selectedRoomId: null,
    creatingRoom: false,
    pairingOpen: false
  }),
  selectRoom: (roomId) => set({
    selectedRoomId: roomId,
    selectedPeerId: null,
    creatingRoom: false,
    pairingOpen: false
  }),
  setCreatingRoom: (open) => set({
    creatingRoom: open,
    selectedPeerId: null,
    selectedRoomId: null,
    pairingOpen: false
  }),
  setPairingOpen: (open) => set({ pairingOpen: open }),
  clear: () => set({
    selectedPeerId: null,
    selectedRoomId: null,
    creatingRoom: false,
    pairingOpen: false
  })
}))
