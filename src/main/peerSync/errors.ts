export type PeerSyncErrorCode =
  | 'denied'
  | 'handshake'
  | 'invite'
  | 'sas'
  | 'timeout'
  | 'disabled'
  | 'unavailable'
  | 'envelope'
  | 'room'

export class PeerSyncError extends Error {
  readonly code: PeerSyncErrorCode
  /** The invite failure counter was already updated. */
  noted = false

  constructor(message: string, code: PeerSyncErrorCode) {
    super(message)
    this.name = 'PeerSyncError'
    this.code = code
  }
}
