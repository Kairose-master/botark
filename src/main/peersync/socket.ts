/**
 * Minimal socket surface shared by a direct PeerSync WebSocket and a
 * multiplexed relay virtual socket. Handshake and transport code only need
 * binary frames, backpressure, and close.
 */
import type { RawData } from 'ws'

export const PEER_SOCKET_OPEN = 1

export interface PeerSocket {
  readonly readyState: number
  readonly bufferedAmount: number
  send(data: Uint8Array | Buffer, options: { binary: true }): void
  close(): void
  terminate(): void
  on(event: 'message', listener: (data: RawData | Uint8Array, isBinary: boolean) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'message', listener: (data: RawData | Uint8Array, isBinary: boolean) => void): unknown
  off(event: 'close', listener: () => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
}
