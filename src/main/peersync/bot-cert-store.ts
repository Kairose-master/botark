/**
 * Local BotCert records under `userData/peer-sync/`.
 * The bot signing seed and the Gemini account id stay in this file.
 * Neither is copied onto a PeerSync frame.
 */
import { randomBytes, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import {
  assertCertShape,
  signBotCert,
  verifyBotCert,
  type BotCert
} from './bot-cert'
import { PeerSyncError } from './errors'
import { bytesToBase64Url, decodeBase64Url, ed25519KeyObjectFromSeed, ed25519PublicKeyFromSeed } from './keys'
import { normalizeRoomTitle } from './room'

const FILE_NAME = 'bot-certs.json'
export const CERT_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface IssuedBot {
  cert: BotCert
  sig: string
  botRef: string
  accountId: string
}

export interface PublicBotCert {
  cert: BotCert
  sig: string
}

interface LocalRecord {
  cert: BotCert
  sig: string
  botRef: string
  accountId: string
  seed: string
}

export class BotCertStore {
  private readonly path: string
  private local: LocalRecord[] = []
  private remote: PublicBotCert[] = []

  constructor(directory: string) {
    this.path = join(directory, FILE_NAME)
    this.load()
  }

  issue(input: {
    roomId: string
    ownerPeerId: string
    ownerKey: KeyObject
    displayName: string
    accountId: string
    now: number
  }): IssuedBot {
    if (!isAccountId(input.accountId)) throw new PeerSyncError('room-invalid', 'Gemini account id is invalid')
    const displayName = normalizeRoomTitle(input.displayName)
    const seed = randomBytes(32)
    const botPubKey = bytesToBase64Url(ed25519PublicKeyFromSeed(seed))
    const cert: BotCert = {
      certId: randomBytes(16).toString('base64url'),
      roomId: input.roomId,
      ownerPeerId: input.ownerPeerId,
      botPubKey,
      displayName,
      label: displayName,
      iat: input.now,
      exp: input.now + CERT_TTL_MS
    }
    assertCertShape(cert)
    const sig = signBotCert(input.ownerKey, cert)
    const issued: IssuedBot = {
      cert,
      sig,
      botRef: randomBytes(16).toString('base64url'),
      accountId: input.accountId
    }
    this.local.push({ ...issued, seed: bytesToBase64Url(seed) })
    this.persist()
    return issued
  }

  getLocal(certId: string): IssuedBot | null {
    const found = this.local.find((item) => item.cert.certId === certId)
    if (!found) return null
    return { cert: found.cert, sig: found.sig, botRef: found.botRef, accountId: found.accountId }
  }

  signingKey(certId: string): KeyObject | null {
    const found = this.local.find((item) => item.cert.certId === certId)
    if (!found) return null
    const seed = decodeBase64Url(found.seed, 32)
    if (!seed) return null
    return ed25519KeyObjectFromSeed(seed)
  }

  saveRemote(cert: BotCert, sig: string, ownerSignPub: string): void {
    if (!verifyBotCert(ownerSignPub, cert, sig)) {
      throw new PeerSyncError('room-signature', 'Bot certificate signature is invalid')
    }
    const next = { cert, sig }
    const index = this.remote.findIndex((item) => item.cert.certId === cert.certId)
    if (index >= 0) this.remote[index] = next
    else this.remote.push(next)
    this.persist()
  }

  getPublic(certId: string): PublicBotCert | null {
    const local = this.local.find((item) => item.cert.certId === certId)
    if (local) return { cert: local.cert, sig: local.sig }
    return this.remote.find((item) => item.cert.certId === certId) ?? null
  }

  listLocal(): IssuedBot[] {
    return this.local.map((item) => ({
      cert: item.cert,
      sig: item.sig,
      botRef: item.botRef,
      accountId: item.accountId
    }))
  }

  listRemote(): PublicBotCert[] {
    return this.remote.map((item) => ({ cert: item.cert, sig: item.sig }))
  }

  listPublic(): PublicBotCert[] {
    const byId = new Map<string, PublicBotCert>()
    for (const item of this.remote) byId.set(item.cert.certId, item)
    for (const item of this.local) byId.set(item.cert.certId, { cert: item.cert, sig: item.sig })
    return [...byId.values()]
  }

  private load(): void {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new PeerSyncError('store-corrupt', 'Bot certificate store is unreadable', { cause: error })
    }
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.local) || !Array.isArray(raw.remote)) {
      throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
    }
    this.local = raw.local.map((item) => parseLocal(item))
    this.remote = raw.remote.map((item) => parsePublic(item))
  }

  private persist(): void {
    writeJsonAtomic(this.path, {
      version: 1,
      local: this.local.map((item) => ({
        cert: item.cert,
        sig: item.sig,
        botRef: item.botRef,
        accountId: item.accountId,
        seed: item.seed
      })),
      remote: this.remote.map((item) => ({ cert: item.cert, sig: item.sig }))
    }, 0o600)
  }
}

function parseLocal(raw: unknown): LocalRecord {
  if (!isRecord(raw)) throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  const publicCert = parsePublic(raw)
  if (typeof raw.botRef !== 'string' || typeof raw.accountId !== 'string' || typeof raw.seed !== 'string') {
    throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  }
  if (!decodeBase64Url(raw.seed, 32) || !isAccountId(raw.accountId)) {
    throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  }
  return { ...publicCert, botRef: raw.botRef, accountId: raw.accountId, seed: raw.seed }
}

function parsePublic(raw: unknown): PublicBotCert {
  if (!isRecord(raw) || !isRecord(raw.cert) || typeof raw.sig !== 'string') {
    throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  }
  const cert = parseCert(raw.cert)
  return { cert, sig: raw.sig }
}

function parseCert(raw: Record<string, unknown>): BotCert {
  const forbidden = ['botId', 'accountId', 'sessionId', 'hermesSessionKey', 'seed']
  if (forbidden.some((key) => Object.hasOwn(raw, key))) {
    throw new PeerSyncError('store-corrupt', 'Bot certificate carries a forbidden field')
  }
  const cert: BotCert = {
    certId: stringField(raw.certId),
    roomId: stringField(raw.roomId),
    ownerPeerId: stringField(raw.ownerPeerId),
    botPubKey: stringField(raw.botPubKey),
    displayName: stringField(raw.displayName),
    label: stringField(raw.label),
    iat: numberField(raw.iat),
    exp: numberField(raw.exp)
  }
  assertCertShape(cert)
  return cert
}

function stringField(value: unknown): string {
  if (typeof value !== 'string') throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  return value
}

function numberField(value: unknown): number {
  if (typeof value !== 'number') throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  return value
}

function isAccountId(value: string): boolean {
  return /^[\w-]{1,100}$/.test(value)
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
