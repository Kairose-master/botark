import { useEffect } from 'react'
import { create } from 'zustand'
import type { PeerInbound, PeerSyncStateView } from '@shared/peerSync'
import { getBridge } from '@/lib/bridge'

const usePeerSyncStore = create<{ state: PeerSyncStateView | null }>(() => ({
  state: null
}))

export const usePeerSyncState = Object.assign(
  function usePeerSyncState(): PeerSyncStateView | null {
    const state = usePeerSyncStore((s) => s.state)
    useEffect(() => {
      const sync = getBridge()?.peerSync
      if (!sync) return
      let alive = true
      void sync.getState().then((next) => {
        if (alive) usePeerSyncStore.setState({ state: next })
      }).catch(() => undefined)
      const stopState = sync.onStateChanged((next) => usePeerSyncStore.setState({ state: next }))
      return () => {
        alive = false
        stopState()
      }
    }, [])
    return state
  },
  {
    getState: usePeerSyncStore.getState,
    setState: usePeerSyncStore.setState,
    subscribe: usePeerSyncStore.subscribe
  }
)

export function usePeerInbound(onMessage: (message: PeerInbound) => void): void {
  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    return sync.onInbound(onMessage)
  }, [onMessage])
}
