export const PEER_SYNC_CHANNELS = {
  getState: 'bothub:peer-sync:get-state',
  start: 'bothub:peer-sync:start',
  stop: 'bothub:peer-sync:stop',
  rotateInvite: 'bothub:peer-sync:rotate-invite',
  pair: 'bothub:peer-sync:pair',
  accept: 'bothub:peer-sync:accept',
  decline: 'bothub:peer-sync:decline',
  revoke: 'bothub:peer-sync:revoke',
  send: 'bothub:peer-sync:send',
  stateChanged: 'bothub:peer-sync:state-changed',
  inbound: 'bothub:peer-sync:inbound'
} as const

export interface PeerTranscriptEntry {
  id: string
  from: string
  body: string
  at: number
  direction: 'in' | 'out'
}

export interface PeerSyncPeerView {
  peerId: string
  label: string
  status: 'pending' | 'paired' | 'revoked'
  sas: string | null
  remoteAccepted: boolean
  connected: boolean
  endpoints: readonly string[]
}

export interface PeerSyncStateView {
  running: boolean
  /** Set when the OS keychain cannot hold the identity. PeerSync stays off. */
  disabledReason: string | null
  port: number | null
  hosts: readonly string[]
  inviteToken: string | null
  inviteExpiresAt: number | null
  peers: readonly PeerSyncPeerView[]
  transcripts: Readonly<Record<string, readonly PeerTranscriptEntry[]>>
}

export interface PeerInbound {
  peerId: string
  id: string
  from: string
  body: string
  at: number
}

export interface PeerSyncBridge {
  getState(): Promise<PeerSyncStateView>
  start(): Promise<PeerSyncStateView>
  stop(): Promise<PeerSyncStateView>
  rotateInvite(): Promise<PeerSyncStateView>
  pair(token: string): Promise<PeerSyncStateView>
  accept(peerId: string): Promise<PeerSyncStateView>
  decline(peerId: string): Promise<PeerSyncStateView>
  revoke(peerId: string): Promise<PeerSyncStateView>
  send(peerId: string, body: string): Promise<{ id: string }>
  onStateChanged(listener: (state: PeerSyncStateView) => void): () => void
  onInbound(listener: (message: PeerInbound) => void): () => void
}
