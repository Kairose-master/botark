/** Direct PeerSync listener. Not mobile sync's 19472 and not `/api/mobile/v1/ws`. */
export const PEER_SYNC_PORT = 38471
/** Recovery probes after a saved peer port refuses the connection. */
export const PEER_SYNC_RECOVERY_TIMEOUT_MS = 400
export const PEER_SYNC_PATH = '/peer-sync/v1'
/** Set on the WebSocket server at construction, before any frame is buffered. */
export const PEER_SYNC_MAX_PAYLOAD = 65536
/** Per-peer cap. One offline peer cannot fill the outbox for everyone else. */
export const OUTBOX_MAX = 32
export const OUTBOX_PER_PEER = OUTBOX_MAX
/** Roster control frames do not consume the chat outbox, and are not dropped to make room for it. */
export const ROSTER_OUTBOX_PER_PEER = 128
export const CONNECT_TIMEOUT_MS = 10_000
export const OUTBOX_BUFFER_CAP = 65536
export const HANDSHAKE_TIMEOUT_MS = 10_000
export const MAX_CONCURRENT_HANDSHAKES = 4
export const IP_ATTEMPT_LIMIT = 20
export const IP_ATTEMPT_WINDOW_MS = 60_000
export const STRIKE_LIMIT = 5

/** True while the socket is still under the outbox high-water mark. */
export function outboxMaySend(bufferedAmount: number, cap = OUTBOX_BUFFER_CAP): boolean {
  return Number.isFinite(bufferedAmount) && bufferedAmount <= cap
}
