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
  dmChanged: 'bothub:peer-sync:dm-changed',
  createRoom: 'bothub:peer-sync:room-create',
  listRooms: 'bothub:peer-sync:room-list',
  getRoom: 'bothub:peer-sync:room-get',
  renameRoom: 'bothub:peer-sync:room-rename',
  inviteRoom: 'bothub:peer-sync:room-invite',
  kickRoom: 'bothub:peer-sync:room-kick',
  leaveRoom: 'bothub:peer-sync:room-leave',
  sendRoom: 'bothub:peer-sync:room-send',
  proposeRoom: 'bothub:peer-sync:room-propose',
  muteRoom: 'bothub:peer-sync:room-mute',
  archiveRoom: 'bothub:peer-sync:room-archive',
  markRoomRead: 'bothub:peer-sync:room-mark-read',
  setRoomBots: 'bothub:peer-sync:room-set-bots',
  roomBotTurn: 'bothub:peer-sync:room-bot-turn',
  roomBotResult: 'bothub:peer-sync:room-bot-result',
  roomChanged: 'bothub:peer-sync:room-changed'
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

/** Human DMs and rooms. Bot presence rides on `room.v1` frames, not a new feature. */
export const PEER_DM_FEATURE = 'dm.v1'
export const PEER_ROOM_FEATURE = 'room.v1'
export const PEER_DM_TEXT_MAX = 8000
export const PEER_ROOM_TEXT_MAX = PEER_DM_TEXT_MAX
/**
 * Sanity bound for one roster or `directTo` list. Not a product cap:
 * a room may hold as many people as a 48 KiB envelope can carry.
 */
export const PEER_ROOM_MEMBER_MAX = 512
/** Sanity bound for one owner's bot announcement. Not a product cap on the room. */
export const PEER_ROOM_BOTS_PER_OWNER_MAX = 256
/** Stop a bot→bot mention chain after this many bot replies in a row. */
export const PEER_ROOM_BOT_HOP_CAP = 3
export const PEER_ENVELOPE_MAX_BYTES = 48 * 1024
/** English source key for an owner-attributed bot name. */
export const OWNER_BOT_LABEL = "{0}'s {1}"

export function formatOwnerBotLabel(owner: string, bot: string, template: string = OWNER_BOT_LABEL): string {
  return template.split('{0}').join(owner).split('{1}').join(bot)
}

export const PEER_ERROR_CODES = ['unsupported', 'too_large', 'rate_limited', 'schema', 'denied'] as const
export type PeerErrorCode = (typeof PEER_ERROR_CODES)[number]

export interface PeerCaps {
  proto: 1
  features: string[]
}

/**
 * One Noise transport payload. Unknown properties are stripped by the parser.
 * `sig` is the author's Ed25519 signature on `room.*` frames. DM frames omit it.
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

export type PeerTrust = 'direct' | 'via_admin'
export type PeerRoomOrigin = 'local_user' | 'remote_peer'

export interface PeerRoomMemberView {
  peerId: string
  displayName: string
  joinedEpoch: number
  admin: boolean
  self: boolean
  trust: PeerTrust
}

export interface PeerRoomForwardView {
  origin: PeerRoomOrigin
  tainted: true
  from: string
  fromName: string
  id: string
  text: string
}

export type PeerRoomBotMode = 'mention' | 'all'

export interface PeerRoomBotView {
  ownerPeerId: string
  ownerName: string
  botId: string
  botName: string
  platform: string
  avatar?: string
  mode: PeerRoomBotMode
  self: boolean
}

export interface PeerRoomMessageView {
  id: string
  roomId: string
  epoch: number
  lamport: number
  from: string
  senderName: string
  text: string
  ts: number
  replyTo?: string
  forwardedFrom?: PeerRoomForwardView
  origin: PeerRoomOrigin
  tainted: boolean
  trust: PeerTrust
  mine: boolean
  status: 'sent' | 'read' | 'failed'
  kind: 'human' | 'bot'
  botId?: string
  botName?: string
  botPlatform?: string
  ownerName?: string
}

export interface PeerRoomProposalView {
  id: string
  from: string
  fromName: string
  peerId: string
  ts: number
}

/** Renderer DTO. Roster signatures and identity keys stay in the main process. */
export interface PeerRoomView {
  roomId: string
  name: string
  epoch: number
  adminPeerId: string
  selfAdmin: boolean
  joinedEpoch: number
  members: PeerRoomMemberView[]
  bots: PeerRoomBotView[]
  messages: PeerRoomMessageView[]
  proposals: PeerRoomProposalView[]
  muted: boolean
  archived: boolean
  left: boolean
  equivocated: boolean
}

export interface PeerRoomSummary {
  roomId: string
  name: string
  epoch: number
  memberCount: number
  botCount: number
  muted: boolean
  archived: boolean
  left: boolean
  equivocated: boolean
}

export interface PeerRoomCreateInput {
  name: string
  peerIds: string[]
}

export interface PeerRoomIdInput {
  roomId: string
}

export interface PeerRoomRenameInput {
  roomId: string
  name: string
}

export interface PeerRoomPeerInput {
  roomId: string
  peerId: string
}

export interface PeerRoomLeaveInput {
  roomId: string
  successor?: string
}

export interface PeerRoomSendInput {
  roomId: string
  text: string
  replyTo?: string
  forwardId?: string
}

export interface PeerRoomFlagInput {
  roomId: string
  enabled: boolean
}

export interface PeerRoomBotDraft {
  botId: string
  botName: string
  platform: string
  avatar?: string
  mode: PeerRoomBotMode
}

export interface PeerRoomSetBotsInput {
  roomId: string
  bots: PeerRoomBotDraft[]
}

/** Local IPC only. The prompt is fenced peer text; credentials never leave the owner. */
export interface PeerRoomBotTurn {
  requestId: string
  roomId: string
  botId: string
  botName: string
  platform: string
  ownerName: string
  causedById: string
  prompt: string
}

export interface PeerRoomBotResult {
  requestId: string
  text: string | null
}

export interface PeerRoomChanged {
  roomId: string
}
