/**
 * Local PeerSync identity: one persistent X25519 static key.
 *
 * The raw scalar and public key are the `staticKey` shape consumed by
 * `NoiseXXInitiator` and `NoiseXXResponder`. `toStaticKey()` hands those
 * classes copies. `destroy()` zeroes only this object's scalar.
 *
 * The private key is never written as plaintext. `save` takes an
 * `IdentitySecretBox`; `safeStorageIdentityBox()` is the production box and
 * refuses the Linux `basic_text` backend and a missing OS keychain, matching
 * `dsBotStore`. The file is `identity.json`, mode `0600`, via `writeJsonAtomic`.
 * A missing file loads as "no identity". A corrupt or different identity is
 * not replaced, so a bad read cannot mint a new static key.
 */
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonStoreReadError, writeJsonAtomic } from '../jsonFile'
import type { NoiseStaticKeyPair } from '../crypto/noise/index'
import { PeerSyncError } from './errors'
import {
  assertX25519PublicKey,
  bytesToBase64Url,
  peerIdFromPublicKey,
  safeEqualBytes,
  x25519PublicKeyFromPrivate
} from './keys'

export const IDENTITY_FILE_NAME = 'identity.json'
const FILE_VERSION = 1

export interface IdentitySecretBox {
  /** Encrypt the 32-byte scalar. Must not return those same bytes. */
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
  publicKey: string
  privateKeyEnc: string
  createdAt: number
}

export class PeerSyncIdentity {
  private priv: Uint8Array | null
  private pub: Uint8Array | null
  private destroyedFlag = false
  /** Fingerprint of the static public key. Stable for the life of the key. */
  readonly peerId: string
  /** Unix milliseconds when this identity was first generated. */
  readonly createdAt: number

  private constructor(priv: Uint8Array, pub: Uint8Array, createdAt: number) {
    this.priv = priv
    this.pub = pub
    this.peerId = peerIdFromPublicKey(pub)
    this.createdAt = createdAt
  }

  get destroyed(): boolean {
    return this.destroyedFlag
  }

  /** New X25519 static identity. Not saved until `save` or `open`. */
  static generate(options?: { createdAt?: number }): PeerSyncIdentity {
    const createdAt = options?.createdAt ?? Date.now()
    assertTimestamp(createdAt, 'createdAt')
    const { privateKey, publicKey } = generateKeyPairSync('x25519')
    const privJwk = privateKey.export({ format: 'jwk' })
    const pubJwk = publicKey.export({ format: 'jwk' })
    if (typeof privJwk.d !== 'string' || typeof pubJwk.x !== 'string') {
      throw new PeerSyncError('identity-unavailable', 'X25519 key generation failed')
    }
    const privRaw = Buffer.from(privJwk.d, 'base64url')
    const pubRaw = Buffer.from(pubJwk.x, 'base64url')
    const priv = new Uint8Array(privRaw)
    const pub = new Uint8Array(pubRaw)
    privRaw.fill(0)
    pubRaw.fill(0)
    try {
      if (priv.byteLength !== 32 || pub.byteLength !== 32 || !safeEqualBytes(x25519PublicKeyFromPrivate(priv), pub)) {
        throw new PeerSyncError('identity-unavailable', 'X25519 key generation failed')
      }
      assertX25519PublicKey(pub)
      return new PeerSyncIdentity(priv, pub, createdAt)
    } catch (error) {
      priv.fill(0)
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
    const publicKey = decodePublicKey(document.publicKey)
    if (peerIdFromPublicKey(publicKey) !== document.peerId) {
      throw new PeerSyncError('identity-mismatch', 'Stored peerId does not match the static public key')
    }
    const ciphertext = decodeCiphertext(document.privateKeyEnc)
    let scalar: Uint8Array | null = null
    try {
      const decrypted = box.decrypt(ciphertext)
      if (!(decrypted instanceof Uint8Array) || decrypted.byteLength !== 32) {
        if (decrypted instanceof Uint8Array) decrypted.fill(0)
        throw new PeerSyncError('identity-corrupt', 'Decrypted PeerSync identity key is not 32 bytes')
      }
      scalar = new Uint8Array(decrypted)
      decrypted.fill(0)
      const derived = x25519PublicKeyFromPrivate(scalar)
      if (!safeEqualBytes(derived, publicKey)) {
        throw new PeerSyncError('identity-mismatch', 'Stored public key does not match the private key')
      }
      const identity = new PeerSyncIdentity(scalar, publicKey, document.createdAt)
      scalar = null
      return identity
    } catch (error) {
      scalar?.fill(0)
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

  /** Copy of the 32-byte static public key. */
  publicKey(): Uint8Array {
    this.assertLive()
    return new Uint8Array(this.pub!)
  }

  /**
   * Copies for `new NoiseXXInitiator({ staticKey })` / `NoiseXXResponder`.
   * Destroying this identity does not wipe the returned buffers.
   */
  toStaticKey(): NoiseStaticKeyPair {
    this.assertLive()
    return {
      privateKey: new Uint8Array(this.priv!),
      publicKey: new Uint8Array(this.pub!)
    }
  }

  /**
   * Encrypt the scalar and write `identity.json`.
   * Refuses to replace a file that belongs to a different public key.
   */
  save(directory: string, box: IdentitySecretBox): void {
    this.assertLive()
    const path = identityPath(directory)
    const existing = readIdentityDocument(path)
    if (existing && (existing.peerId !== this.peerId || existing.publicKey !== bytesToBase64Url(this.pub!))) {
      throw new PeerSyncError('identity-mismatch', 'Refusing to overwrite a different PeerSync identity')
    }
    const scratch = new Uint8Array(this.priv!)
    let cipher: Uint8Array | null = null
    try {
      const produced = box.encrypt(scratch)
      if (!(produced instanceof Uint8Array) || produced.byteLength === 0 || produced.byteLength > 8192) {
        throw new PeerSyncError('identity-unavailable', 'Identity secret box returned an unusable ciphertext')
      }
      cipher = new Uint8Array(produced)
      if (produced !== scratch) produced.fill(0)
      if (cipher.byteLength === scratch.byteLength && safeEqualBytes(cipher, scratch)) {
        throw new PeerSyncError('identity-unavailable', 'Identity secret box returned the private key in plaintext')
      }
      const document: IdentityDocument = {
        version: FILE_VERSION,
        peerId: this.peerId,
        publicKey: bytesToBase64Url(this.pub!),
        privateKeyEnc: Buffer.from(cipher).toString('base64'),
        createdAt: this.createdAt
      }
      writeJsonAtomic(path, document, 0o600)
    } finally {
      scratch.fill(0)
      cipher?.fill(0)
    }
  }

  /**
   * Idempotent. Zeroes this object's scalar and drops the public key.
   * Copies already returned by `toStaticKey()` stay intact, and the saved file is not deleted.
   */
  destroy(): void {
    if (this.destroyedFlag) return
    this.destroyedFlag = true
    this.priv?.fill(0)
    this.priv = null
    this.pub = null
  }

  private assertLive(): void {
    if (this.destroyedFlag || !this.priv || !this.pub) {
      throw new PeerSyncError('identity-destroyed', 'PeerSync identity has been destroyed')
    }
  }
}

/**
 * OS-keychain box. Fails closed on the Linux `basic_text` backend and when
 * `safeStorage` encryption is unavailable, so the scalar is never written in plaintext.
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
        throw new PeerSyncError('identity-unavailable', 'Refusing to encrypt a non-32-byte identity scalar')
      }
      const encoded = Buffer.from(plaintext).toString('base64url')
      return new Uint8Array(safeStorage.encryptString(encoded))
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
        throw new PeerSyncError('identity-corrupt', 'Decrypted PeerSync identity key is not 32 bytes')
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
  const keys = Object.keys(raw)
  if (keys.length !== 5 || keys.some((key) => !['version', 'peerId', 'publicKey', 'privateKeyEnc', 'createdAt'].includes(key))) {
    return false
  }
  return raw.version === FILE_VERSION
    && typeof raw.peerId === 'string'
    && typeof raw.publicKey === 'string'
    && typeof raw.privateKeyEnc === 'string'
    && typeof raw.createdAt === 'number'
    && Number.isSafeInteger(raw.createdAt)
    && raw.createdAt >= 0
}

function decodePublicKey(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) {
    throw new PeerSyncError('identity-corrupt', 'Stored public key encoding is invalid')
  }
  const raw = Buffer.from(text, 'base64url')
  if (raw.byteLength !== 32 || raw.toString('base64url') !== text) {
    throw new PeerSyncError('identity-corrupt', 'Stored public key encoding is invalid')
  }
  const publicKey = new Uint8Array(raw)
  assertX25519PublicKey(publicKey)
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
