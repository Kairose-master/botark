import { useEffect, useState } from 'react'
import type { PeerInbound, PeerSyncStateView } from '@shared/peerSync'
import { getBridge } from '@/lib/bridge'

export function usePeerSyncState(): PeerSyncStateView | null {
  const [state, setState] = useState<PeerSyncStateView | null>(null)
  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    let alive = true
    void sync.getState().then((next) => {
      if (alive) setState(next)
    }).catch(() => undefined)
    const stopState = sync.onStateChanged((next) => setState(next))
    return () => {
      alive = false
      stopState()
    }
  }, [])
  return state
}

export function usePeerInbound(onMessage: (message: PeerInbound) => void): void {
  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    return sync.onInbound(onMessage)
  }, [onMessage])
}
