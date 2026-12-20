import {
  CREDENTIAL_DECISION_ID_PREFIX,
  CREDENTIAL_PASSWORD_MASK,
  type CredentialApprovalDecisionView
} from '@shared/credentialVault'
import { getBridge } from '@/lib/bridge'
import { t, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import {
  isDecisionExpired,
  type DecisionDecideOutcome,
  type DecisionItem,
  type DecisionSource
} from './decisionsModel'

export { CREDENTIAL_DECISION_ID_PREFIX }

export function isCredentialDecision(item: Pick<DecisionItem, 'id' | 'source'>): boolean {
  return item.source === 'internal' && item.id.startsWith(CREDENTIAL_DECISION_ID_PREFIX)
}

export function mapCredentialApprovalToDecision(
  card: CredentialApprovalDecisionView,
  now = Date.now(),
  tr: TFn = t
): DecisionItem {
  const bots = useBotStore.getState().bots
  const rooms = useRooms.getState().rooms
  const matchedBot = bots.find((bot) => bot.id === card.botId)
  const matchedRoom = card.roomId ? rooms.find((room) => room.id === card.roomId) : undefined
  const botName = matchedBot?.name || card.botId
  const title = card.submit
    ? tr('Allow {bot} to fill and submit {entry} on {domain}?', {
        bot: botName,
        entry: card.entryName,
        domain: card.targetDomain
      })
    : tr('Allow {bot} to fill {entry} on {domain}?', {
        bot: botName,
        entry: card.entryName,
        domain: card.targetDomain
      })
  const lines = [
    tr('Requested by: {caller}', { caller: card.callerLabel }),
    ...(matchedRoom ? [tr('Room: {room}', { room: matchedRoom.title })] : []),
    tr('Website: {origin}', { origin: card.targetOrigin }),
    tr('Username: {username}', { username: card.username || '—' }),
    tr('Password: {masked}', { masked: CREDENTIAL_PASSWORD_MASK }),
    tr('Password is filled directly into the verified website and is never sent to the bot or chat.')
  ]
  const status = isDecisionExpired({ status: 'pending', expiresAt: card.expiresAtMs }, now) ? 'expired' : 'pending'

  return {
    id: card.id,
    source: 'internal',
    botId: card.botId,
    ...(card.roomId ? { roomId: card.roomId } : {}),
    accountId: card.accountId,
    platformId: matchedBot?.platformId ?? 'hermes',
    callerLabel: card.callerLabel,
    title,
    detail: lines.join('\n'),
    createdAt: card.createdAtMs,
    expiresAt: card.expiresAtMs,
    status,
    options: [
      { id: 'allow_once', label: 'Allow once', style: 'primary' },
      { id: 'deny', label: 'Deny', style: 'danger' }
    ],
    optionRoutes: {
      allow_once: { decision: 'allow_once' },
      deny: { decision: 'deny' }
    }
  }
}

export function credentialDecisionSourceName(item: DecisionItem, tr: TFn = t): string | undefined {
  if (!isCredentialDecision(item)) return undefined
  return item.callerLabel ? tr('Password Vault · {caller}', { caller: item.callerLabel }) : tr('Password Vault')
}

export function createCredentialDecisionSource(): DecisionSource {
  return {
    id: 'credential-vault',
    kind: 'internal',
    matches: isCredentialDecision,
    async list() {
      const bridge = getBridge()?.credentialVault
      if (!bridge) return []
      try {
        const view = await bridge.request({ op: 'listPendingDecisions' })
        const now = Date.now()
        return (view.decisions ?? []).map((card) => mapCredentialApprovalToDecision(card, now))
      } catch {
        return []
      }
    },
    async decide(item, optionId): Promise<DecisionDecideOutcome> {
      const bridge = getBridge()?.credentialVault
      if (!bridge) {
        return { ok: false, code: 'unavailable', message: 'Credential vault is unavailable' }
      }
      try {
        const view = await bridge.request({ op: 'decideApproval', decisionId: item.id, optionId })
        const result = view.decisionResult
        if (!result) return { ok: false, code: 'failed', message: 'No decision result returned' }
        if (result.ok && result.optionId) {
          return {
            ok: true,
            status: 'resolved',
            optionId: result.optionId,
            ...(result.alreadyResolved ? { alreadyResolved: true } : {})
          }
        }
        return {
          ok: false,
          code: result.code ?? 'failed',
          message: result.message ?? 'Could not resolve this approval'
        }
      } catch (error) {
        return { ok: false, code: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
    }
  }
}

export const credentialDecisionSource: DecisionSource = createCredentialDecisionSource()
