export const PEER_SYNC_CHANNELS = {
  getState: 'bothub:peer-sync:get-state',
  setEnabled: 'bothub:peer-sync:set-enabled',
  createInvite: 'bothub:peer-sync:create-invite',
  acceptInvite: 'bothub:peer-sync:accept-invite',
  confirmSas: 'bothub:peer-sync:confirm-sas',
  rejectSas: 'bothub:peer-sync:reject-sas',
  revoke: 'bothub:peer-sync:revoke',
  stateChanged: 'bothub:peer-sync:state-changed',
  sendDm: 'bothub:peer-sync:send-dm',
  listDm: 'bothub:peer-sync:list-dm',
  retryDm: 'bothub:peer-sync:retry-dm',
  markRead: 'bothub:peer-sync:mark-read',
  setReadReceipts: 'bothub:peer-sync:set-read-receipts',
  dmChanged: 'bothub:peer-sync:dm-changed'
} as const

export const PEER_SYNC_PORT = 19552
export const PEER_SYNC_PATH = '/peer/v1'
export const PEER_SYNC_UNAVAILABLE =
  'System keychain encryption is unavailable, so PeerSync stays off.'

export type PeerStatus = 'handshaking' | 'awaiting_sas' | 'paired' | 'revoked' | 'revoked_by_peer'

export interface PeerSyncPeerView {
  peerId: string
  displayName: string
  status: PeerStatus
  safetyNumber: string | null
  sas: string | null
  online: boolean
}

export interface PeerSyncPendingSas {
  peerId: string
  displayName: string
  sas: string
  safetyNumber: string
  expiresAtMs: number
}

/** Renderer DTO. Private keys and Noise session keys never appear here. */
export interface PeerSyncStateView {
  enabled: boolean
  experimental: true
  encryptionAvailable: boolean
  disabledReason: string | null
  displayName: string
  peerId: string | null
  inviteUri: string | null
  inviteExpiresAtSec: number | null
  peers: PeerSyncPeerView[]
  pendingSas: PeerSyncPendingSas | null
  /** When false, this desktop does not send `ack` with status `read`. */
  readReceipts: boolean
}

export interface PeerSyncSetEnabledInput {
  enabled: boolean
  displayName?: string
}

export interface PeerSyncInviteInput {
  uri: string
}

export interface PeerSyncPeerInput {
  peerId: string
}

/** PR 2b advertises this feature only. `room.v1` and `bot.v1` stay unadvertised. */
export const PEER_DM_FEATURE = 'dm.v1'
export const PEER_DM_TEXT_MAX = 8000
export const PEER_ENVELOPE_MAX_BYTES = 48 * 1024

export const PEER_ERROR_CODES = ['unsupported', 'too_large', 'rate_limited', 'schema', 'denied'] as const
export type PeerErrorCode = (typeof PEER_ERROR_CODES)[number]

export interface PeerCaps {
  proto: 1
  features: string[]
}

/**
 * One Noise transport payload. Unknown properties are stripped by the parser.
 * `sig` is reserved for a later owner signature; PR 2b does not require it.
 */
export interface PeerEnvelope {
  v: 1
  id: string
  type: string
  from: string
  sender: string
  room?: string
  epoch?: number
  lamport?: number
  ts: number
  causedBy?: string
  hop?: number
  replyTo?: string
  body: Record<string, unknown>
  pad?: string
  sig?: string
}

export type DmDirection = 'in' | 'out'
export type DmOrigin = 'local_user' | 'remote_peer'
export type DmStatus = 'queued' | 'sent' | 'delivered' | 'read' | 'failed'

/** Renderer DTO for one human DM. Remote rows are always tainted. */
export interface PeerDmView {
  id: string
  peerId: string
  direction: DmDirection
  origin: DmOrigin
  tainted: boolean
  text: string
  ts: number
  receivedAt: number
  status: DmStatus
}

export interface PeerDmSendInput {
  peerId: string
  text: string
}

export interface PeerDmRetryInput {
  peerId: string
  id: string
}

export interface PeerDmChanged {
  peerId: string
}

export interface PeerReadReceiptsInput {
  enabled: boolean
}
