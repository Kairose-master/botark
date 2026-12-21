/**
 * Local owner approval before a bot reply is signed onto a peer room.
 * Denial and expiry produce no remote frame. The caller sends nothing
 * unless `releaseApprovedReply` returns a body.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { PeerBotApprovalView } from '@shared/peerSync'

export interface ApprovalBinding {
  approvalId: string
  nonce: string
  roomId: string
  rosterEpoch: number
  certId: string
  body: string
}

interface PendingApproval {
  approvalId: string
  nonce: string
  roomId: string
  rosterEpoch: number
  certId: string
  displayName: string
  body: string
  hash: string
  hop: number
  expiresAt: number
  state: 'pending' | 'used' | 'denied'
}

export interface ApprovedReply {
  body: string
  roomId: string
  rosterEpoch: number
  certId: string
  hop: number
  displayName: string
}

export class OutboundApprovalGate {
  private readonly pending = new Map<string, PendingApproval>()

  constructor(
    private readonly now: () => number,
    private readonly ttlMs = 5 * 60 * 1000
  ) {}

  create(input: {
    roomId: string
    rosterEpoch: number
    certId: string
    displayName: string
    body: string
    hop: number
  }): PeerBotApprovalView {
    const approval: PendingApproval = {
      approvalId: randomBytes(16).toString('base64url'),
      nonce: randomBytes(16).toString('base64url'),
      roomId: input.roomId,
      rosterEpoch: input.rosterEpoch,
      certId: input.certId,
      displayName: input.displayName,
      body: input.body,
      hash: hashBody(input.body),
      hop: input.hop,
      expiresAt: this.now() + this.ttlMs,
      state: 'pending'
    }
    this.pending.set(approval.approvalId, approval)
    return viewOf(approval)
  }

  list(): PeerBotApprovalView[] {
    this.expireDue()
    return [...this.pending.values()].filter((item) => item.state === 'pending').map(viewOf)
  }

  deny(approvalId: string): void {
    const found = this.pending.get(approvalId)
    if (!found || found.state !== 'pending') return
    found.state = 'denied'
  }

  /**
   * Single-use. A mismatch leaves the approval pending so the owner can
   * still approve the exact bytes. Expiry and a successful take cannot be reused.
   */
  take(binding: ApprovalBinding): ApprovedReply | null {
    this.expireDue()
    const found = this.pending.get(binding.approvalId)
    if (!found || found.state !== 'pending') return null
    if (this.now() >= found.expiresAt) {
      found.state = 'denied'
      return null
    }
    if (
      found.nonce !== binding.nonce
      || found.roomId !== binding.roomId
      || found.rosterEpoch !== binding.rosterEpoch
      || found.certId !== binding.certId
      || found.hash !== hashBody(binding.body)
    ) {
      return null
    }
    found.state = 'used'
    return {
      body: found.body,
      roomId: found.roomId,
      rosterEpoch: found.rosterEpoch,
      certId: found.certId,
      hop: found.hop,
      displayName: found.displayName
    }
  }

  private expireDue(): void {
    const now = this.now()
    for (const item of this.pending.values()) {
      if (item.state === 'pending' && now >= item.expiresAt) item.state = 'denied'
    }
  }
}

export function hashBody(body: string): string {
  return createHash('sha256').update(Buffer.from(body, 'utf8')).digest('base64url')
}

/**
 * Send only after the approval matches and `recheck` still passes.
 * A null result means the caller must not write a remote frame.
 */
export function releaseApprovedReply<T>(
  gate: OutboundApprovalGate,
  binding: ApprovalBinding,
  recheck: (approved: ApprovedReply) => boolean,
  send: (approved: ApprovedReply) => T
): T | null {
  const approved = gate.take(binding)
  if (!approved) return null
  if (!recheck(approved)) return null
  return send(approved)
}

function viewOf(approval: PendingApproval): PeerBotApprovalView {
  return {
    approvalId: approval.approvalId,
    nonce: approval.nonce,
    roomId: approval.roomId,
    rosterEpoch: approval.rosterEpoch,
    certId: approval.certId,
    displayName: approval.displayName,
    body: approval.body,
    expiresAt: approval.expiresAt
  }
}
