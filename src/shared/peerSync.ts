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
  createRoom: 'bothub:peer-sync:create-room',
  addRoomMember: 'bothub:peer-sync:add-room-member',
  renameRoom: 'bothub:peer-sync:rename-room',
  leaveRoom: 'bothub:peer-sync:leave-room',
  sendRoom: 'bothub:peer-sync:send-room',
  setRoomMuted: 'bothub:peer-sync:set-room-muted',
  setRoomArchived: 'bothub:peer-sync:set-room-archived',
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
  /** Capabilities negotiated on the last handshake. Empty until then. */
  caps: readonly string[]
}

export interface PeerRoomMemberView {
  peerId: string
  role: 'admin' | 'member'
  joinedEpoch: number
  label: string | null
  /** This desktop can deliver a room frame to that member on a paired session. */
  linked: boolean
}

/** Schema-ready bot row. No account id, session id, or Hermes key. */
export interface PeerRoomBotView {
  botRef: string
  ownerPeerId: string
  displayName: string
  certId: string
}

export interface PeerRoomMessageView {
  id: string
  roomId: string
  epoch: number
  lamport: number
  from: string
  body: string
  at: number
  direction: 'in' | 'out'
}

export interface PeerRoomView {
  roomId: string
  title: string
  epoch: number
  joinedEpoch: number
  role: 'admin' | 'member'
  muted: boolean
  archived: boolean
  left: boolean
  adminRevoked: boolean
  conflict: { epoch: number } | null
  members: readonly PeerRoomMemberView[]
  bots: readonly PeerRoomBotView[]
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
  rooms: readonly PeerRoomView[]
  roomTranscripts: Readonly<Record<string, readonly PeerRoomMessageView[]>>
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
  createRoom(title: string): Promise<{ roomId: string }>
  addRoomMember(roomId: string, peerId: string): Promise<PeerSyncStateView>
  renameRoom(roomId: string, title: string): Promise<PeerSyncStateView>
  leaveRoom(roomId: string): Promise<PeerSyncStateView>
  sendRoom(roomId: string, body: string): Promise<{ id: string }>
  setRoomMuted(roomId: string, muted: boolean): Promise<PeerSyncStateView>
  setRoomArchived(roomId: string, archived: boolean): Promise<PeerSyncStateView>
  onStateChanged(listener: (state: PeerSyncStateView) => void): () => void
  onInbound(listener: (message: PeerInbound) => void): () => void
}
