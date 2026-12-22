/** Stable failure codes for the PeerSync foundation layer. */
export type PeerSyncErrorCode =
  | 'public-key'
  | 'identity-corrupt'
  | 'identity-version'
  | 'identity-mismatch'
  | 'identity-unavailable'
  | 'identity-destroyed'
  | 'invite-malformed'
  | 'invite-version'
  | 'invite-expired'
  | 'invite-oversized'
  | 'invite-endpoint'
  | 'invite-replay'
  | 'invite-ledger-corrupt'
  | 'invite-ledger-version'
  | 'invite-ledger-full'
  | 'invite-ledger-conflict'
  | 'peer-not-found'
  | 'peer-pinned'
  | 'peer-revoked'
  | 'peer-exists'
  | 'peer-key-changed'
  | 'peer-invalid'
  | 'store-version'
  | 'store-corrupt'
  | 'store-unreadable'
  | 'store-full'
  | 'store-conflict'
  | 'handshake'
  | 'dial'
  | 'dm-blocked'
  | 'unsupported'
  | 'rate-limited'
  | 'outbox-full'
  | 'room-invalid'
  | 'room-signature'
  | 'room-full'
  | 'room-forbidden'
  | 'room-epoch'
  | 'room-conflict'
  | 'relay'

export class PeerSyncError extends Error {
  readonly code: PeerSyncErrorCode

  constructor(code: PeerSyncErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PeerSyncError'
    this.code = code
  }
}

export function isPeerSyncError(error: unknown, code?: PeerSyncErrorCode): error is PeerSyncError {
  return error instanceof PeerSyncError && (code === undefined || error.code === code)
}
