import { createBoundedKeySet } from '@shared/notifications'
import type { ScheduleDispatchRequest } from '@shared/schedules'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { useSchedulesStore } from '@/store/schedulesStore'
import { buildScheduleRunNotificationPayload } from '@/workspace/notificationModel'
import { executeScheduleDispatch } from './scheduleDispatch'

function isWindowFocused(): boolean {
  if (typeof document === 'undefined') return false
  const visible = document.visibilityState === 'visible'
  const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : false
  return visible && focused
}

export function startSchedulesBridge(): () => void {
  const bridge = getBridge()?.schedules
  if (!bridge) return () => {}
  let active = true
  const handledRuns = createBoundedKeySet(256)

  const notifyOutcome = async (request: ScheduleDispatchRequest, result: Awaited<ReturnType<typeof executeScheduleDispatch>>) => {
    if (!active || isWindowFocused()) return
    const notifications = getBridge()?.notifications
    if (!notifications) return
    const name =
      useSchedulesStore.getState().schedules.find((item) => item.id === request.scheduleId)?.name ?? request.scheduleId
    const payload = buildScheduleRunNotificationPayload({
      scheduleId: request.scheduleId,
      scheduleName: name,
      runId: request.runId,
      status: result.status,
      ...(result.status === 'skipped' ? { reason: result.reason } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
      target: request.target,
      tr: t
    })
    try {
      await notifications.request({ op: 'send', payload })
    } catch {
      /* notification delivery is best effort */
    }
  }

  const handleDispatch = async (request: ScheduleDispatchRequest): Promise<void> => {
    if (!active || handledRuns.has(request.runId)) return
    const result = await executeScheduleDispatch(request, undefined, {
      onAccepted: () => {
        if (!active) return
        void bridge
          .request({ op: 'ackRun', scheduleId: request.scheduleId, runId: request.runId })
          .catch(() => undefined)
      }
    })
    if (!active) return
    handledRuns.add(request.runId)
    try {
      const view = await bridge.request({ op: 'completeRun', result })
      if (active) useSchedulesStore.getState().applyState(view)
    } catch {
      /* main process times out orphaned runs */
    }
    await notifyOutcome(request, result)
  }

  const unsubscribeChanged = bridge.onChanged((view) => {
    if (active) useSchedulesStore.getState().applyState(view)
  })
  const unsubscribeDispatch = bridge.onDispatch((request) => {
    void handleDispatch(request)
  })

  void bridge
    .request({ op: 'rendererReady' })
    .then((view) => {
      if (active) useSchedulesStore.getState().applyState(view)
    })
    .catch(() => {
      /* desktop bridge not ready */
    })

  return () => {
    active = false
    unsubscribeChanged()
    unsubscribeDispatch()
  }
}
