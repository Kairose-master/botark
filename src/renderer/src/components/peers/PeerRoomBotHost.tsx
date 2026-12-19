import type { PeerRoomBotTurn } from '@shared/peerSync'
import { useEffect } from 'react'
import { getBridge } from '@/lib/bridge'
import { runLocalPeerRoomBot } from '@/components/peers/peerRoomBotRunner'

/** Answers peer-room bot turns on this desktop. Credentials never leave the adapter. */
export function PeerRoomBotHost() {
  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    return sync.onRoomBotTurn((turn: PeerRoomBotTurn) => {
      void runLocalPeerRoomBot(turn).then((text) => {
        void sync.submitRoomBotResult({ requestId: turn.requestId, text }).catch(() => undefined)
      })
    })
  }, [])
  return null
}
