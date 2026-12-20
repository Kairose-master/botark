/**
 * Local PeerSync identity: one persistent 32-byte seed.
 *
 * HKDF-SHA256 splits the seed into two scalars. The salt is empty:
 *   info "botark/peer-sync/x25519/v1"  → Noise static key
 *   info "botark/peer-sync/ed25519/v1" → signing key
 *
 * `toStaticKey()` is the byte shape `NoiseXXInitiator` / `NoiseXXResponder`
 * already accept. `staticKeyObject()` and `signingKeyObject()` are KeyObjects
 * built on demand; destroying this identity does not wipe those objects.
 * `destroy()` zeroes the seed and both derived private buffers.
 *
 * The seed is never written as plaintext. `save` takes an `IdentitySecretBox`;
 * `safeStorageIdentityBox()` is the production box and refuses the Linux
 * `basic_text` backend and a missing OS keychain, matching `dsBotStore`.
 * The file is `identity.json`, mode `0600`, via `writeJsonAtomic`.
 * A missing file loads as "no identity". A corrupt or different identity is
 * not replaced, so a bad read cannot mint a new seed.
 */
import { hkdfSync, randomBytes, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonStoreReadError, writeJsonAtomic } from '../jsonFile'
import type { NoiseStaticKeyPair } from '../crypto/noise/index'
import { PeerSyncError } from './errors'
import {
  assertEd25519PublicKey,
  assertX25519PublicKey,
  bytesToBase64Url,
  ed25519KeyObjectFromSeed,
  ed25519PublicKeyFromSeed,
  peerIdFromPublicKeys,
  safeEqualBytes,
  x25519KeyObjectFromPrivate,
  x25519PublicKeyFromPrivate
} from './keys'

export const IDENTITY_FILE_NAME = 'identity.json'
const FILE_VERSION = 1
const X25519_INFO = 'botark/peer-sync/x25519/v1'
const ED25519_INFO = 'botark/peer-sync/ed25519/v1'

export interface IdentitySecretBox {
  /** Encrypt the 32-byte seed. Must not return those same bytes. */
  encrypt(plaintext: Uint8Array): Uint8Array
  /** Decrypt to exactly 32 bytes. */
  decrypt(ciphertext: Uint8Array): Uint8Array
}

interface SafeStorageLike {
  isEncryptionAvailable?: () => boolean
  getSelectedStorageBackend?: () => string
  encryptString: (plain: string) => Buffer
  decryptString: (buffer: Buffer) => string
}

interface IdentityDocument {
  version: 1
  peerId: string
  staticPublicKey: string
  signingPublicKey: string
  seedEnc: string
  createdAt: number
}

export class PeerSyncIdentity {
  private seed: Uint8Array | null
  private x25519Priv: Uint8Array | null
  private ed25519Seed: Uint8Array | null
  private xPub: Uint8Array | null
  private ePub: Uint8Array | null
  private destroyedFlag = false
  /** Fingerprint of the static public key and the signing public key. */
  readonly peerId: string
  /** Unix milliseconds when this identity was first generated. */
  readonly createdAt: number

  private constructor(
    seed: Uint8Array,
    x25519Priv: Uint8Array,
    ed25519Seed: Uint8Array,
    xPub: Uint8Array,
    ePub: Uint8Array,
    createdAt: number
  ) {
    this.seed = seed
    this.x25519Priv = x25519Priv
    this.ed25519Seed = ed25519Seed
    this.xPub = xPub
    this.ePub = ePub
    this.peerId = peerIdFromPublicKeys(xPub, ePub)
    this.createdAt = createdAt
  }

  get destroyed(): boolean {
    return this.destroyedFlag
  }

  /** New seed and both derived keypairs. Not saved until `save` or `open`. */
  static generate(options?: { createdAt?: number }): PeerSyncIdentity {
    const createdAt = options?.createdAt ?? Date.now()
    assertTimestamp(createdAt, 'createdAt')
    const seed = new Uint8Array(randomBytes(32))
    try {
      return PeerSyncIdentity.fromSeed(seed, createdAt)
    } catch (error) {
      seed.fill(0)
      throw error
    }
  }

  /**
   * Load `identity.json`. Returns null when the file is absent.
   * Throws on a corrupt file, an unsupported version, or a key that does not match.
   * Does not create a replacement identity.
   */
  static load(directory: string, box: IdentitySecretBox): PeerSyncIdentity | null {
    const document = readIdentityDocument(identityPath(directory))
    if (!document) return null
    const staticPublicKey = decodeStoredPublicKey(document.staticPublicKey, 'x25519')
    const signingPublicKey = decodeStoredPublicKey(document.signingPublicKey, 'ed25519')
    if (peerIdFromPublicKeys(staticPublicKey, signingPublicKey) !== document.peerId) {
      throw new PeerSyncError('identity-mismatch', 'Stored peerId does not match the public keys')
    }
    const ciphertext = decodeCiphertext(document.seedEnc)
    let seed: Uint8Array | null = null
    try {
      const decrypted = box.decrypt(ciphertext)
      if (!(decrypted instanceof Uint8Array) || decrypted.byteLength !== 32) {
        if (decrypted instanceof Uint8Array) decrypted.fill(0)
        throw new PeerSyncError('identity-corrupt', 'Decrypted PeerSync identity seed is not 32 bytes')
      }
      seed = new Uint8Array(decrypted)
      decrypted.fill(0)
      const identity = PeerSyncIdentity.fromSeed(seed, document.createdAt)
      seed = null
      if (!safeEqualBytes(identity.publicKey(), staticPublicKey) || !safeEqualBytes(identity.signingPublicKey(), signingPublicKey)) {
        identity.destroy()
        throw new PeerSyncError('identity-mismatch', 'Stored public keys do not match the seed')
      }
      return identity
    } catch (error) {
      seed?.fill(0)
      if (error instanceof PeerSyncError) throw error
      throw new PeerSyncError('identity-corrupt', 'Could not decrypt the PeerSync identity', { cause: error })
    } finally {
      ciphertext.fill(0)
    }
  }

  /** Load the identity, or generate and save one when the file is absent. */
  static open(directory: string, box: IdentitySecretBox, options?: { createdAt?: number }): PeerSyncIdentity {
    const existing = PeerSyncIdentity.load(directory, box)
    if (existing) return existing
    const created = PeerSyncIdentity.generate(options)
    try {
      created.save(directory, box)
      return created
    } catch (error) {
      created.destroy()
      throw error
    }
  }

  /** Copy of the 32-byte X25519 static public key. */
  publicKey(): Uint8Array {
    this.assertLive()
    return new Uint8Array(this.xPub!)
  }

  /** Copy of the 32-byte Ed25519 signing public key. */
  signingPublicKey(): Uint8Array {
    this.assertLive()
    return new Uint8Array(this.ePub!)
  }

  /**
   * Copies for `new NoiseXXInitiator({ staticKey })` / `NoiseXXResponder`.
   * Destroying this identity does not wipe the returned buffers.
   */
  toStaticKey(): NoiseStaticKeyPair {
    this.assertLive()
    return {
      privateKey: new Uint8Array(this.x25519Priv!),
      publicKey: new Uint8Array(this.xPub!)
    }
  }

  /** X25519 private KeyObject. Independent of `destroy()` on this identity. */
  staticKeyObject(): KeyObject {
    this.assertLive()
    return x25519KeyObjectFromPrivate(this.x25519Priv!)
  }

  /** Ed25519 private KeyObject. Independent of `destroy()` on this identity. */
  signingKeyObject(): KeyObject {
    this.assertLive()
    return ed25519KeyObjectFromSeed(this.ed25519Seed!)
  }

  /**
   * Encrypt the seed and write `identity.json`.
   * Refuses to replace a file that belongs to a different peer.
   */
  save(directory: string, box: IdentitySecretBox): void {
    this.assertLive()
    const path = identityPath(directory)
    const existing = readIdentityDocument(path)
    const staticPublicKey = bytesToBase64Url(this.xPub!)
    const signingPublicKey = bytesToBase64Url(this.ePub!)
    if (existing && (
      existing.peerId !== this.peerId
      || existing.staticPublicKey !== staticPublicKey
      || existing.signingPublicKey !== signingPublicKey
    )) {
      throw new PeerSyncError('identity-mismatch', 'Refusing to overwrite a different PeerSync identity')
    }
    const scratch = new Uint8Array(this.seed!)
    let cipher: Uint8Array | null = null
    try {
      const produced = box.encrypt(scratch)
      if (!(produced instanceof Uint8Array) || produced.byteLength === 0 || produced.byteLength > 8192) {
        throw new PeerSyncError('identity-unavailable', 'Identity secret box returned an unusable ciphertext')
      }
      cipher = new Uint8Array(produced)
      if (produced !== scratch) produced.fill(0)
      if (cipher.byteLength === scratch.byteLength && safeEqualBytes(cipher, scratch)) {
        throw new PeerSyncError('identity-unavailable', 'Identity secret box returned the seed in plaintext')
      }
      const document: IdentityDocument = {
        version: FILE_VERSION,
        peerId: this.peerId,
        staticPublicKey,
        signingPublicKey,
        seedEnc: Buffer.from(cipher).toString('base64'),
        createdAt: this.createdAt
      }
      writeJsonAtomic(path, document, 0o600)
    } finally {
      scratch.fill(0)
      cipher?.fill(0)
    }
  }

  /**
   * Idempotent. Zeroes the seed and both derived private buffers.
   * Copies already returned by `toStaticKey()` / KeyObject accessors stay intact,
   * and the saved file is not deleted.
   */
  destroy(): void {
    if (this.destroyedFlag) return
    this.destroyedFlag = true
    this.seed?.fill(0)
    this.x25519Priv?.fill(0)
    this.ed25519Seed?.fill(0)
    this.seed = null
    this.x25519Priv = null
    this.ed25519Seed = null
    this.xPub = null
    this.ePub = null
  }

  private assertLive(): void {
    if (this.destroyedFlag || !this.seed || !this.x25519Priv || !this.ed25519Seed || !this.xPub || !this.ePub) {
      throw new PeerSyncError('identity-destroyed', 'PeerSync identity has been destroyed')
    }
  }

  private static fromSeed(seed: Uint8Array, createdAt: number): PeerSyncIdentity {
    const x25519Priv = hkdf32(seed, X25519_INFO)
    const ed25519Seed = hkdf32(seed, ED25519_INFO)
    try {
      const xPub = x25519PublicKeyFromPrivate(x25519Priv)
      const ePub = ed25519PublicKeyFromSeed(ed25519Seed)
      assertX25519PublicKey(xPub)
      assertEd25519PublicKey(ePub)
      return new PeerSyncIdentity(seed, x25519Priv, ed25519Seed, xPub, ePub, createdAt)
    } catch (error) {
      x25519Priv.fill(0)
      ed25519Seed.fill(0)
      throw error
    }
  }
}

function hkdf32(seed: Uint8Array, info: string): Uint8Array {
  const raw = hkdfSync('sha256', seed, '', info, 32)
  const view = Buffer.from(raw)
  const out = new Uint8Array(view)
  view.fill(0)
  new Uint8Array(raw).fill(0)
  return out
}

/**
 * OS-keychain box. Fails closed on the Linux `basic_text` backend and when
 * `safeStorage` encryption is unavailable, so the seed is never written in plaintext.
 */
export async function safeStorageIdentityBox(): Promise<IdentitySecretBox> {
  const { safeStorage } = (await import('electron')) as { safeStorage: SafeStorageLike }
  const guard = await import('../safeStorageGuard')
  const assertAvailable = (): void => {
    try {
      guard.rejectLinuxBasicTextBackend(safeStorage)
    } catch (error) {
      if (error instanceof PeerSyncError) throw error
      const message = error instanceof Error && error.message
        ? error.message
        : 'Linux safeStorage basic_text backend is not allowed'
      throw new PeerSyncError('identity-unavailable', message, { cause: error })
    }
    if (safeStorage.isEncryptionAvailable?.() !== true) {
      throw new PeerSyncError('identity-unavailable', guard.keychainUnavailableMessage())
    }
  }
  assertAvailable()
  return {
    encrypt(plaintext: Uint8Array): Uint8Array {
      assertAvailable()
      if (plaintext.byteLength !== 32) {
        throw new PeerSyncError('identity-unavailable', 'Refusing to encrypt a non-32-byte identity seed')
      }
      const encoded = Buffer.from(plaintext).toString('base64url')
      let encrypted: Buffer
      try {
        encrypted = safeStorage.encryptString(encoded)
      } catch (error) {
        if (error instanceof PeerSyncError) throw error
        throw new PeerSyncError('identity-unavailable', 'Could not encrypt the PeerSync identity', { cause: error })
      }
      return new Uint8Array(encrypted)
    },
    decrypt(ciphertext: Uint8Array): Uint8Array {
      assertAvailable()
      let text: string
      try {
        text = safeStorage.decryptString(Buffer.from(ciphertext))
      } catch (error) {
        throw new PeerSyncError('identity-corrupt', 'Could not decrypt the PeerSync identity', { cause: error })
      }
      const raw = Buffer.from(text, 'base64url')
      if (raw.byteLength !== 32 || raw.toString('base64url') !== text) {
        raw.fill(0)
        throw new PeerSyncError('identity-corrupt', 'Decrypted PeerSync identity seed is not 32 bytes')
      }
      const out = new Uint8Array(raw)
      raw.fill(0)
      return out
    }
  }
}

function identityPath(directory: string): string {
  if (typeof directory !== 'string' || directory.trim() === '') {
    throw new PeerSyncError('store-unreadable', 'PeerSync identity directory is required')
  }
  return join(directory, IDENTITY_FILE_NAME)
}

function assertTimestamp(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PeerSyncError('identity-corrupt', `PeerSync identity ${label} is invalid`)
  }
}

function readIdentityDocument(path: string): IdentityDocument | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new JsonStoreReadError(path, error)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    throw new PeerSyncError('identity-corrupt', 'PeerSync identity file is not valid JSON')
  }
  if (isFutureVersion(raw)) {
    throw new PeerSyncError('identity-version', 'Unsupported PeerSync identity file version')
  }
  if (!isIdentityDocument(raw)) {
    throw new PeerSyncError('identity-corrupt', 'PeerSync identity file has an invalid shape')
  }
  return raw
}

function isFutureVersion(raw: unknown): boolean {
  if (!isRecord(raw) || !Object.hasOwn(raw, 'version')) return false
  const version = raw.version
  return typeof version === 'number' && Number.isSafeInteger(version) && version > FILE_VERSION
}

function isIdentityDocument(raw: unknown): raw is IdentityDocument {
  if (!isRecord(raw)) return false
  const allowed = ['version', 'peerId', 'staticPublicKey', 'signingPublicKey', 'seedEnc', 'createdAt']
  const keys = Object.keys(raw)
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) return false
  return raw.version === FILE_VERSION
    && typeof raw.peerId === 'string'
    && typeof raw.staticPublicKey === 'string'
    && typeof raw.signingPublicKey === 'string'
    && typeof raw.seedEnc === 'string'
    && typeof raw.createdAt === 'number'
    && Number.isSafeInteger(raw.createdAt)
    && raw.createdAt >= 0
}

function decodeStoredPublicKey(text: string, kind: 'x25519' | 'ed25519'): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) {
    throw new PeerSyncError('identity-corrupt', 'Stored public key encoding is invalid')
  }
  const raw = Buffer.from(text, 'base64url')
  if (raw.byteLength !== 32 || raw.toString('base64url') !== text) {
    throw new PeerSyncError('identity-corrupt', 'Stored public key encoding is invalid')
  }
  const publicKey = new Uint8Array(raw)
  if (kind === 'x25519') assertX25519PublicKey(publicKey)
  else assertEd25519PublicKey(publicKey)
  return publicKey
}

function decodeCiphertext(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length > 16384) {
    throw new PeerSyncError('identity-corrupt', 'Stored identity ciphertext is invalid')
  }
  const raw = Buffer.from(text, 'base64')
  if (raw.byteLength === 0 || raw.toString('base64') !== text) {
    throw new PeerSyncError('identity-corrupt', 'Stored identity ciphertext is invalid')
  }
  return new Uint8Array(raw)
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}
