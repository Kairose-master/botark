export const PEER_SYNC_CHANNELS = {
  getState: 'bothub:peer-sync:get-state',
  setEnabled: 'bothub:peer-sync:set-enabled',
  createInvite: 'bothub:peer-sync:create-invite',
  acceptInvite: 'bothub:peer-sync:accept-invite',
  confirmSas: 'bothub:peer-sync:confirm-sas',
  rejectSas: 'bothub:peer-sync:reject-sas',
  revoke: 'bothub:peer-sync:revoke',
  stateChanged: 'bothub:peer-sync:state-changed'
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
