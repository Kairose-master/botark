import { getBridge } from '@/lib/bridge'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { pumpOutbox, reconcileInterruptedOutbox, resetOutboxPumpLifecycle } from './outboxDispatcher'

/**
 * Wake the outbox pump whenever queued items change, a 1:1 turn settles, an
 * account reconnects to idle, or a room run finishes. Auto-advance itself is
 * strictly gated inside `pumpOutbox` (never fires while busy/offline/paused).
 */
export function startOutboxBridge(): () => void {
  resetOutboxPumpLifecycle()
  let active = true
  let scheduled = false

  const schedule = () => {
    if (!active || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (!active) return
      void pumpOutbox()
    })
  }

  const bridge = getBridge()?.outbox
  const unsubscribeChanged =
    bridge?.onChanged((view) => {
      if (!active) return
      useOutboxStore.getState().applyState(view)
      schedule()
    }) ?? (() => {})

  const unsubscribeOutbox = useOutboxStore.subscribe((state, prev) => {
    if (state.queues !== prev.queues || state.forceSendIds !== prev.forceSendIds) schedule()
  })
  const unsubscribeBots = useBotStore.subscribe((state, prev) => {
    if (
      state.typing !== prev.typing ||
      state.activity !== prev.activity ||
      state.accounts !== prev.accounts ||
      state.messages !== prev.messages ||
      state.bots !== prev.bots
    ) {
      schedule()
    }
  })
  const unsubscribeRooms = useRooms.subscribe((state, prev) => {
    if (
      state.speakers !== prev.speakers ||
      state.turnProgress !== prev.turnProgress ||
      state.rooms !== prev.rooms
    ) {
      schedule()
    }
  })

  const ready = bridge ? bridge.request({ op: 'rendererReady' }) : Promise.resolve(null)
  void ready
    .then(async (view) => {
      if (!active) return
      if (view) useOutboxStore.getState().applyState(view)
      await reconcileInterruptedOutbox()
      if (active) schedule()
    })
    .catch(() => undefined)

  return () => {
    active = false
    resetOutboxPumpLifecycle()
    unsubscribeChanged()
    unsubscribeOutbox()
    unsubscribeBots()
    unsubscribeRooms()
  }
}
