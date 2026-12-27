import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval } from '@adapters/types'
import type { TrayServiceStates, TrayStatusReport } from '@shared/tray'
import { getBridge } from '@/lib/bridge'
import { useBotStore } from '@/store/botStore'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import {
  isDecisionExpired,
  isExpiredApprovalStatus,
  isResolvedApprovalStatus
} from '@/workspace/decisionsModel'

export interface TrayPendingId {
  id: string
}

export interface TrayDecisionCountInput {
  /** Adapter approvals keyed by accountId (Hermes, Muse Sentinel, Grok Bot, etc.). */
  adapterApprovals: Readonly<Record<string, readonly Pick<MuseApproval, 'id' | 'status'>[]>>
  /** Account IDs currently present in the workspace; approvals for unknown accounts are ignored. */
  knownAccountIds?: ReadonlySet<string>
  dispatchDecisionIds: readonly string[]
  miniAppDecisionIds: readonly string[]
  credentialDecisionIds: readonly string[]
  peerApprovals: readonly { approvalId: string; expiresAt?: number }[]
  dsBotSecretRequests: readonly { accountId: string; id: string; status?: string; expiresAt?: number }[]
  now: number
}

/** Count unique pending Decision Inbox items across adapter and internal sources. */
export function countPendingTrayDecisions(input: TrayDecisionCountInput): number {
  const seen = new Set<string>()
  for (const [accountId, list] of Object.entries(input.adapterApprovals)) {
    if (input.knownAccountIds && !input.knownAccountIds.has(accountId)) continue
    for (const approval of list) {
      if (!approval?.id) continue
      if (isResolvedApprovalStatus(approval.status) || isExpiredApprovalStatus(approval.status)) continue
      seen.add(`adapter:${accountId}:${approval.id}`)
    }
  }
  for (const id of input.dispatchDecisionIds) {
    if (id) seen.add(`dispatch:${id}`)
  }
  for (const id of input.miniAppDecisionIds) {
    if (id) seen.add(`mini-app:${id}`)
  }
  for (const id of input.credentialDecisionIds) {
    if (id) seen.add(`credential:${id}`)
  }
  for (const approval of input.peerApprovals) {
    if (!approval?.approvalId) continue
    if (isDecisionExpired({ status: 'pending', ...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {}) }, input.now)) {
      continue
    }
    seen.add(`peer-sync:${approval.approvalId}`)
  }
  for (const request of input.dsBotSecretRequests) {
    if (!request?.id || request.status !== 'pending') continue
    if (typeof request.expiresAt === 'number' && request.expiresAt > 0 && request.expiresAt <= input.now) continue
    seen.add(`ds-bot-secret:${request.accountId}:${request.id}`)
  }
  return seen.size
}

/** Open the Workspace Canvas overview lens, which hosts the Decision Inbox. */
export function openDecisionInboxFromTray(): void {
  useBotStore.getState().openCanvas()
}

/**
 * Keep the main-process tray menu in sync with live service states and the
 * Decision Inbox pending count, and route tray "Decision Inbox" clicks to the
 * Workspace Canvas. Runs even while the window is hidden to the tray.
 */
export function startTrayBridge(): () => void {
  const bridge = getBridge()
  const tray = bridge?.tray
  if (!bridge || !tray) return () => {}

  let active = true
  const adapterApprovals: Record<string, MuseApproval[]> = {}
  let dispatchDecisionIds: string[] = []
  let miniAppDecisionIds: string[] = []
  let credentialDecisionIds: string[] = []
  let peerApprovals: { approvalId: string; expiresAt?: number }[] = []
  const services: Partial<TrayServiceStates> = {}
  let lastSignature = ''

  const flush = (): void => {
    if (!active) return
    const accounts = useBotStore.getState().accounts
    const dsByAccount = useDsBotSecretsStore.getState().byAccount
    const dsBotSecretRequests = Object.values(dsByAccount).flatMap((view) =>
      (view?.requests ?? []).map((request) => ({
        accountId: request.accountId,
        id: request.id,
        status: request.status,
        ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {})
      }))
    )
    const pendingDecisionCount = countPendingTrayDecisions({
      adapterApprovals,
      knownAccountIds: new Set(Object.keys(accounts)),
      dispatchDecisionIds,
      miniAppDecisionIds,
      credentialDecisionIds,
      peerApprovals,
      dsBotSecretRequests,
      now: Date.now()
    })
    const report: TrayStatusReport = {
      services: { ...services },
      pendingDecisionCount
    }
    const signature = JSON.stringify(report)
    if (signature === lastSignature) return
    lastSignature = signature
    tray.reportStatus(report)
  }

  const pullDispatch = async (): Promise<void> => {
    if (!bridge.dispatchMcp) return
    try {
      const view = await bridge.dispatchMcp.request({ op: 'getState' })
      if (!active) return
      services.dispatchMcp = Boolean(view.runtime?.running)
    } catch {
      /* connector unavailable */
    }
    try {
      const decisions = await bridge.dispatchMcp.request({ op: 'listPendingDecisions' })
      if (!active) return
      dispatchDecisionIds = (decisions.decisions ?? []).map((card) => card.id)
    } catch {
      /* connector unavailable */
    }
    try {
      const miniApps = await bridge.dispatchMcp.request({ op: 'listPendingMiniAppDecisions' })
      if (!active) return
      miniAppDecisionIds = (miniApps.miniAppDecisions ?? []).map((card) => card.id)
    } catch {
      /* connector unavailable */
    }
    flush()
  }

  const pullCredentials = async (): Promise<void> => {
    if (!bridge.credentialVault) return
    try {
      const view = await bridge.credentialVault.request({ op: 'listPendingDecisions' })
      if (!active) return
      credentialDecisionIds = (view.decisions ?? []).map((card) => card.id)
    } catch {
      /* vault locked or unavailable */
    }
    flush()
  }

  const pullMobileSync = async (): Promise<void> => {
    if (!bridge.mobileSync?.getState) return
    try {
      const state = await bridge.mobileSync.getState()
      if (!active) return
      services.mobileSync = Boolean(state.running)
    } catch {
      /* mobile sync unavailable */
    }
    flush()
  }

  const pullPeerSync = async (): Promise<void> => {
    if (!bridge.peerSync?.getState) return
    try {
      const state = await bridge.peerSync.getState()
      if (!active) return
      services.peerSync = Boolean(state.running)
      peerApprovals = (state.botApprovals ?? []).map((approval) => ({
        approvalId: approval.approvalId,
        ...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {})
      }))
    } catch {
      /* peer sync unavailable */
    }
    flush()
  }

  const unsubOpenInbox = tray.onOpenDecisionInbox?.(() => openDecisionInboxFromTray())
  const unsubAdapters = adapterRegistry.list().map((adapter) =>
    adapter.subscribe((event) => {
      if (!active || event.type !== 'approvals') return
      if (event.pending.length === 0) delete adapterApprovals[event.accountId]
      else adapterApprovals[event.accountId] = [...event.pending]
      flush()
    })
  )
  const unsubDispatch = bridge.dispatchMcp?.onDecisionsChanged?.(() => {
    void pullDispatch()
  })
  const unsubCredential = bridge.credentialVault?.onDecisionsChanged?.(() => {
    void pullCredentials()
  })
  const unsubMobile = bridge.mobileSync?.onStateChanged?.((state) => {
    if (!active) return
    services.mobileSync = Boolean(state.running)
    flush()
  })
  const unsubPeer = bridge.peerSync?.onStateChanged?.((state) => {
    if (!active) return
    services.peerSync = Boolean(state.running)
    peerApprovals = (state.botApprovals ?? []).map((approval) => ({
      approvalId: approval.approvalId,
      ...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {})
    }))
    flush()
  })
  const unsubSecrets = useDsBotSecretsStore.subscribe((state, prev) => {
    if (state.byAccount !== prev.byAccount) flush()
  })
  const unsubBots = useBotStore.subscribe((state, prev) => {
    if (state.accounts !== prev.accounts) flush()
  })

  flush()
  void pullDispatch()
  void pullCredentials()
  void pullMobileSync()
  void pullPeerSync()

  return () => {
    active = false
    unsubOpenInbox?.()
    for (const unsub of unsubAdapters) unsub()
    unsubDispatch?.()
    unsubCredential?.()
    unsubMobile?.()
    unsubPeer?.()
    unsubSecrets()
    unsubBots()
  }
}
