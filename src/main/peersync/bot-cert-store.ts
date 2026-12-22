/**
 * Local BotCert records under `userData/peer-sync/`.
 * The bot signing seed, platform id, and account id stay in this file.
 * None of them is copied onto a PeerSync frame.
 */
import { randomBytes, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'
import {
  assertCertShape,
  canonicalBotCert,
  signBotCert,
  verifyBotCert,
  type BotCert
} from './bot-cert'
import { PeerSyncError } from './errors'
import { DEFAULT_ISOLATED_PLATFORM, isolatedAdapterReason } from './isolated-adapters'
import { bytesToBase64Url, decodeBase64Url, ed25519KeyObjectFromSeed, ed25519PublicKeyFromSeed } from './keys'
import { quarantineCorruptFile } from './quarantine'
import { normalizeRoomTitle } from './room'

const FILE_NAME = 'bot-certs.json'
export const CERT_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_REMOTE_CERTS_PER_ROOM = 16
export const MAX_REMOTE_CERTS_PER_OWNER = 4
const FLUSH_MS = 50

export interface IssuedBot {
  cert: BotCert
  sig: string
  botRef: string
  accountId: string
  platformId: string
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
  platformId: string
  seed: string
}

export class BotCertStore {
  private readonly path: string
  private readonly flushDelayMs: number
  private readonly now: () => number
  private local: LocalRecord[] = []
  private remote: PublicBotCert[] = []
  private dirty = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(directory: string, options?: { flushDelayMs?: number; now?: () => number }) {
    this.path = join(directory, FILE_NAME)
    this.flushDelayMs = options?.flushDelayMs ?? FLUSH_MS
    this.now = options?.now ?? Date.now
    this.load()
    this.evictExpired()
  }

  issue(input: {
    roomId: string
    ownerPeerId: string
    ownerKey: KeyObject
    displayName: string
    accountId: string
    platformId?: string
    now: number
  }): IssuedBot {
    const platformId = input.platformId ?? DEFAULT_ISOLATED_PLATFORM
    const unsupported = isolatedAdapterReason(platformId)
    if (unsupported) throw new PeerSyncError('unsupported', unsupported)
    if (!isAccountId(input.accountId)) throw new PeerSyncError('room-invalid', 'Isolated bot account id is invalid')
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
      accountId: input.accountId,
      platformId
    }
    this.local.push({ ...issued, seed: bytesToBase64Url(seed) })
    this.persist()
    return issued
  }

  getLocal(certId: string): IssuedBot | null {
    const found = this.local.find((item) => item.cert.certId === certId)
    if (!found) return null
    return {
      cert: found.cert,
      sig: found.sig,
      botRef: found.botRef,
      accountId: found.accountId,
      platformId: found.platformId
    }
  }

  signingKey(certId: string): KeyObject | null {
    const found = this.local.find((item) => item.cert.certId === certId)
    if (!found) return null
    const seed = decodeBase64Url(found.seed, 32)
    if (!seed) return null
    return ed25519KeyObjectFromSeed(seed)
  }

  /**
   * Store a certificate signed by its owner. The first certificate for an id
   * wins, so another member cannot replace one by reusing its id. When a cap is
   * reached, the oldest certificate `keep` does not claim makes room.
   */
  saveRemote(cert: BotCert, sig: string, ownerSignPub: string, keep: (certId: string) => boolean = () => true): void {
    if (!verifyBotCert(ownerSignPub, cert, sig)) {
      throw new PeerSyncError('room-signature', 'Bot certificate signature is invalid')
    }
    this.evictExpired()
    if (cert.exp <= this.now()) throw new PeerSyncError('room-forbidden', 'Bot certificate is expired')
    const known = this.getPublic(cert.certId)
    if (known) {
      if (canonicalBotCert(known.cert) === canonicalBotCert(cert)) return
      throw new PeerSyncError('room-forbidden', 'Bot certificate id is already in use')
    }
    const room = this.remote.filter((item) => item.cert.roomId === cert.roomId)
    const owned = room.filter((item) => item.cert.ownerPeerId === cert.ownerPeerId)
    if (owned.length >= MAX_REMOTE_CERTS_PER_OWNER) this.evictOne(owned, keep)
    else if (room.length >= MAX_REMOTE_CERTS_PER_ROOM) this.evictOne(room, keep)
    this.remote.push({ cert, sig })
    this.dirty = true
    if (this.flushDelayMs === 0) this.flush()
    else this.schedule()
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return
    this.persist()
    this.dirty = false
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
      accountId: item.accountId,
      platformId: item.platformId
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
      quarantineCorruptFile(this.path, error)
      return
    }
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.local) || !Array.isArray(raw.remote)) {
      quarantineCorruptFile(this.path, null)
      return
    }
    try {
      this.local = raw.local.map((item) => parseLocal(item))
      this.remote = raw.remote.map((item) => parsePublic(item))
    } catch (error) {
      this.local = []
      this.remote = []
      quarantineCorruptFile(this.path, error)
    }
  }

  private evictOne(from: readonly PublicBotCert[], keep: (certId: string) => boolean): void {
    const oldest = from.find((item) => !keep(item.cert.certId))
    if (!oldest) throw new PeerSyncError('room-full', 'Bot certificate store is full')
    this.remote = this.remote.filter((item) => item !== oldest)
  }

  private evictExpired(): void {
    const now = this.now()
    const kept = this.remote.filter((item) => item.cert.exp > now)
    if (kept.length !== this.remote.length) {
      this.remote = kept
      this.dirty = true
    }
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.flushDelayMs)
    this.timer.unref?.()
  }

  private persist(): void {
    writeJsonAtomic(this.path, {
      version: 1,
      local: this.local.map((item) => ({
        cert: item.cert,
        sig: item.sig,
        botRef: item.botRef,
        accountId: item.accountId,
        platformId: item.platformId,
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
  const platformId = raw.platformId === undefined ? DEFAULT_ISOLATED_PLATFORM : raw.platformId
  if (typeof platformId !== 'string' || platformId.length === 0 || platformId.length > 32) {
    throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  }
  return { ...publicCert, botRef: raw.botRef, accountId: raw.accountId, platformId, seed: raw.seed }
}

function parsePublic(raw: unknown): PublicBotCert {
  if (!isRecord(raw) || !isRecord(raw.cert) || typeof raw.sig !== 'string') {
    throw new PeerSyncError('store-corrupt', 'Bot certificate store is invalid')
  }
  const cert = parseCert(raw.cert)
  return { cert, sig: raw.sig }
}

function parseCert(raw: Record<string, unknown>): BotCert {
  const forbidden = ['botId', 'accountId', 'platformId', 'sessionId', 'hermesSessionKey', 'seed']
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
