/**
 * Owner-signed BotCert and the checks for a bot-authored room message.
 * The domain tag is not the roster, human message, or leave tag, so a
 * signature from one of those payloads cannot verify here.
 * Local account ids and session keys are not fields of this certificate.
 */
import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { PeerSyncError } from './errors'
import { assertEd25519PublicKey, bytesToBase64Url, decodeBase64Url } from './keys'
import { verifyBotRoomMessage, type RoomMessageBody } from './room'

export const CERT_DOMAIN = 'botark/peer-sync/bot-cert/v1\0'
/** `exp` is at most this far after `iat`. */
export const CERT_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000
const CERT_TIME_CEILING = 10_000_000_000_000

export interface BotCert {
  certId: string
  roomId: string
  ownerPeerId: string
  /** Base64url Ed25519 public key. The matching seed never leaves this machine. */
  botPubKey: string
  displayName: string
  label: string
  iat: number
  exp: number
}

export interface EpochBotView {
  certId: string
  ownerPeerId: string
  displayName: string
}

export interface EpochMemberView {
  peerId: string
}

export type InboundBotDisposition = 'ok' | 'retry' | 'reject'

export function canonicalBotCert(cert: BotCert): string {
  return JSON.stringify({
    botPubKey: cert.botPubKey,
    certId: cert.certId,
    displayName: cert.displayName,
    exp: cert.exp,
    iat: cert.iat,
    label: cert.label,
    ownerPeerId: cert.ownerPeerId,
    roomId: cert.roomId
  })
}

export function signBotCert(key: KeyObject, cert: BotCert): string {
  assertCertShape(cert)
  return bytesToBase64Url(new Uint8Array(sign(null, domainBytes(canonicalBotCert(cert)), key)))
}

export function verifyBotCert(signPub: string, cert: BotCert, signature: string): boolean {
  try {
    assertCertShape(cert)
  } catch {
    return false
  }
  return verifyText(signPub, domainBytes(canonicalBotCert(cert)), signature)
}

/** A receiver this far behind the issuer retries instead of dropping the certificate. */
export const CERT_IAT_SKEW_MS = 5 * 60 * 1000

/** True while `now` is inside `[iat, exp)`. The expiry instant itself is closed. */
export function certUsable(cert: BotCert, now: number): boolean {
  try {
    assertCertShape(cert)
  } catch {
    return false
  }
  return Number.isSafeInteger(now) && now >= cert.iat && now < cert.exp
}

/**
 * `exp` stays fail-closed. A small future `iat` is retryable so a receiver a
 * few seconds behind the issuer does not ACK and drop the certificate.
 */
export function certArrival(cert: BotCert, now: number): 'ok' | 'retry' | 'reject' {
  try {
    assertCertShape(cert)
  } catch {
    return 'reject'
  }
  if (!Number.isSafeInteger(now) || now >= cert.exp) return 'reject'
  if (now < cert.iat) return cert.iat - now <= CERT_IAT_SKEW_MS ? 'retry' : 'reject'
  return 'ok'
}

export function assertCertShape(cert: BotCert): void {
  if (!isId(cert.certId) || !isId(cert.roomId) || !isPeerId(cert.ownerPeerId)) {
    throw new PeerSyncError('room-invalid', 'Bot certificate is invalid')
  }
  const pub = decodeBase64Url(cert.botPubKey, 32)
  if (!pub) throw new PeerSyncError('room-invalid', 'Bot certificate key is invalid')
  assertEd25519PublicKey(pub)
  if (!isLabel(cert.displayName) || !isLabel(cert.label)) {
    throw new PeerSyncError('room-invalid', 'Bot certificate name is invalid')
  }
  if (!isCertTime(cert.iat) || !isCertTime(cert.exp) || cert.exp <= cert.iat) {
    throw new PeerSyncError('room-invalid', 'Bot certificate lifetime is invalid')
  }
  if (cert.exp - cert.iat > CERT_MAX_TTL_MS) {
    throw new PeerSyncError('room-invalid', 'Bot certificate lifetime is too long')
  }
}

/**
 * Fail-closed checks for one inbound bot-authored `room.msg`.
 * A missing certificate is retryable. Everything else is a permanent reject.
 */
export function acceptInboundBot(input: {
  quarantined: boolean
  ownerRevoked: boolean
  latestRevoked: readonly string[]
  epochRevoked: readonly string[]
  epochBots: readonly EpochBotView[]
  epochMembers: readonly EpochMemberView[]
  from: string
  certId: string
  hop: number
  hopLimit: number
  cert: BotCert | null
  certSig: string
  ownerSignPub: string
  message: RoomMessageBody
  messageSig: string
  now: number
}): InboundBotDisposition {
  if (input.quarantined || input.ownerRevoked) return 'reject'
  if (input.latestRevoked.includes(input.certId) || input.epochRevoked.includes(input.certId)) return 'reject'
  const bot = input.epochBots.find((item) => item.certId === input.certId)
  if (!bot || bot.ownerPeerId !== input.from) return 'reject'
  if (!input.epochMembers.some((member) => member.peerId === input.from)) return 'reject'
  if (!Number.isSafeInteger(input.hop) || input.hop < 1 || input.hop > input.hopLimit) return 'reject'
  if (!input.cert) return 'retry'
  if (input.cert.certId !== input.certId || input.cert.ownerPeerId !== input.from) return 'reject'
  if (input.cert.displayName !== bot.displayName) return 'reject'
  if (input.message.certId !== input.certId || input.message.hop !== input.hop) return 'reject'
  if (!certUsable(input.cert, input.now)) return 'reject'
  if (!verifyBotCert(input.ownerSignPub, input.cert, input.certSig)) return 'reject'
  if (!verifyBotRoomMessage(input.cert.botPubKey, input.message, input.messageSig)) return 'reject'
  return 'ok'
}

function domainBytes(canonical: string): Buffer {
  return Buffer.concat([Buffer.from(CERT_DOMAIN, 'utf8'), Buffer.from(canonical, 'utf8')])
}

function verifyText(signPub: string, message: Buffer, signature: string): boolean {
  const publicBytes = decodeBase64Url(signPub, 32)
  const sig = decodeBase64Url(signature, 64)
  if (!publicBytes || !sig) return false
  try {
    assertEd25519PublicKey(publicBytes)
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: signPub },
      format: 'jwk'
    })
    return verify(null, message, publicKey, sig)
  } catch {
    return false
  }
}

function isId(value: string): boolean {
  return /^[A-Za-z0-9_-]{8,64}$/.test(value)
}

function isPeerId(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value)
}

function isLabel(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 80) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function isCertTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= CERT_TIME_CEILING
}
