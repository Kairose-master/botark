/**
 * PeerSync: local identity, invite tokens, the paired-peer store, and direct
 * LAN/Tailscale human DMs, signed group rooms, and owner-approved bot replies.
 */
export { PeerSyncError, isPeerSyncError } from './errors'
export type { PeerSyncErrorCode } from './errors'

export {
  X25519_LOW_ORDER_PUBLIC_KEYS,
  assertEd25519PublicKey,
  assertX25519PublicKey,
  bytesToBase64Url,
  ed25519KeyObjectFromSeed,
  ed25519PublicKeyFromSeed,
  inviteIdFromNonce,
  isLowOrderX25519PublicKey,
  peerIdFromPublicKeys,
  x25519KeyObjectFromPrivate,
  x25519PublicKeyFromPrivate
} from './keys'

export { MAX_ENDPOINTS, MOBILE_SYNC_PORT, normalizePeerEndpoint, normalizePeerEndpoints } from './endpoints'

export { IDENTITY_FILE_NAME, PeerSyncIdentity, safeStorageIdentityBox } from './identity'
export type { IdentitySecretBox } from './identity'

export {
  INVITE_LEDGER_FILE_NAME,
  INVITE_LEDGER_MAX,
  INVITE_MAX_CLOCK_SKEW_MS,
  INVITE_REPLAY_RETENTION_MS,
  INVITE_TTL_MS,
  INVITE_URI_PREFIX,
  INVITE_VERSION,
  InviteReplayGuard,
  LABEL_MAX_CODE_POINTS,
  createInvite,
  decodeInvite,
  encodeInvite,
  normalizePeerLabel
} from './invite'
export type { CreateInviteOptions, InviteReplayGuardOptions, PeerInvite } from './invite'

export { PEER_STORE_FILE_NAME, PEER_STORE_MAX, PeerStore } from './peer-store'
export { OpaqueRelay } from './relay/server'
export { normalizeRelayUrl, resolveRelayUrl } from './relay/url'
export { RELAY_CONFIG_FILE_NAME, RelayConfigStore } from './relay-config'
export type {
  AddPeerInput,
  PairFromInviteOptions,
  PeerRecord,
  PeerStatus,
  PeerStoreOptions,
  RemovePeerOptions
} from './peer-store'
