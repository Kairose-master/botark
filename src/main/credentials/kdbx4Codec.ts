import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { deriveArgon2Key, type Argon2Variant } from './argon2Kdf'
import { domainFromLoginUrl } from './domainPolicy'
import { CredentialVaultError } from './errors'
import { ChaCha20Stream, Salsa20Stream } from './kdbxStreamCiphers'
import { firstChild, parseKdbxXml, serializeKdbxXml, type KdbxXmlElement } from './kdbxXml'
import { zeroizeEntries, type DecryptedCredentialEntry } from './localVaultProvider'

export const MAX_KDBX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_KDBX_KEY_FILE_BYTES = 1024 * 1024
export const MAX_KDBX_PAYLOAD_BYTES = 128 * 1024 * 1024
export const MAX_KDBX_ENTRIES = 2_000
export const MAX_KDBX_AES_ROUNDS = 50_000_000
export const KDBX_WRITE_BLOCK_BYTES = 1024 * 1024

const KDBX_SIGNATURE_1 = 0x9aa2d903
const KDBX_SIGNATURE_2 = 0xb54bfb67
const CIPHER_AES256_HEX = '31c1f2e6bf714350be5805216afc5aff'
const CIPHER_CHACHA20_HEX = 'd6038a2b8b6f4cb5a524339a31dbb59a'
const CIPHER_TWOFISH_HEX = 'ad68f29f576f4bb9a36ad47af965346c'
const KDF_AES_HEX = 'c9d9f39a628a4460bf740d08c18a4fea'
const KDF_ARGON2D_HEX = 'ef636ddf8c29444b91f7a9a403e30a0c'
const KDF_ARGON2ID_HEX = '9e298b1956db4773b23dfc3ec6f0a1e6'
const SALSA20_KDBX_NONCE = Buffer.from('e830094b97205d2a', 'hex')
const BASE64_STRICT_RE = /^[A-Za-z0-9+/]*={0,2}$/

const HEADER_END = 0
const HEADER_CIPHER = 2
const HEADER_COMPRESSION = 3
const HEADER_MASTER_SEED = 4
const HEADER_ENCRYPTION_IV = 7
const HEADER_KDF_PARAMETERS = 11

const INNER_END = 0
const INNER_STREAM_ID = 1
const INNER_STREAM_KEY = 2

export interface KdbxVarValue {
  type: number
  bytes: Buffer
}

export interface KdbxHeaderField {
  id: number
  data: Buffer
}

export interface KdbxCredentialsInput {
  masterPassword?: string
  /** Ownership transfers to the callee (wiped before returning). */
  keyFileBytes?: Buffer
  /** Pre-derived 32-byte composite key (copied, never wiped by the callee). */
  compositeKey?: Buffer
}

/**
 * Fully authenticated and decrypted KDBX4 document. Keeps the complete XML DOM plus the exact
 * decrypted bytes of every `<Value Protected="True">` element so a read-modify-write cycle can
 * re-emit untouched groups, entries, custom fields, attachments, and history byte-for-byte.
 * Call `dispose()` to wipe all key material and plaintext buffers.
 */
export interface DecryptedKdbx4Document {
  versionRaw: number
  cipherHex: string
  compression: 0 | 1
  headerFields: KdbxHeaderField[]
  kdfVersionRaw: number
  kdfSaltLength: number
  kdfDict: Map<string, KdbxVarValue>
  innerHeaderFields: KdbxHeaderField[]
  innerStreamId: 0 | 2 | 3
  innerKeyLength: number
  /** True when the payload XML contained comments, which a re-serialization would drop. */
  hasXmlComments: boolean
  /** True when the payload XML contained processing instructions other than the leading `<?xml ...?>` declaration. */
  hasXmlProcessingInstructions: boolean
  root: KdbxXmlElement
  protectedValues: Map<KdbxXmlElement, Buffer>
  compositeKey: Buffer
  dispose(): void
}

export function corrupt(message: string): never {
  throw new CredentialVaultError('kdbx_corrupt', message)
}

export function unsupported(message: string): never {
  throw new CredentialVaultError('kdbx_unsupported', message)
}

function u32le(value: number): Buffer {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(value >>> 0, 0)
  return out
}

function u64le(value: number | bigint): Buffer {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE(BigInt(value), 0)
  return out
}

function tlv(id: number, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([id]), u32le(data.length), data])
}

function parseVariantDictionary(buf: Buffer): { versionRaw: number; map: Map<string, KdbxVarValue> } {
  if (buf.length < 3) corrupt('Invalid KDBX KDF parameters.')
  const versionRaw = buf.readUInt16LE(0)
  if ((versionRaw & 0xff00) !== 0x0100) unsupported('Unsupported KDBX variant dictionary version.')
  const map = new Map<string, KdbxVarValue>()
  let offset = 2
  while (offset < buf.length) {
    const type = buf[offset]!
    offset += 1
    if (type === 0) return { versionRaw, map }
    if (offset + 4 > buf.length) corrupt('Truncated KDBX variant dictionary.')
    const nameLen = buf.readUInt32LE(offset)
    offset += 4
    if (nameLen > 256 || offset + nameLen + 4 > buf.length) corrupt('Invalid KDBX variant dictionary key.')
    const name = buf.subarray(offset, offset + nameLen).toString('utf8')
    offset += nameLen
    const valueLen = buf.readUInt32LE(offset)
    offset += 4
    if (valueLen > 4096 || offset + valueLen > buf.length) corrupt('Invalid KDBX variant dictionary value.')
    map.set(name, { type, bytes: Buffer.from(buf.subarray(offset, offset + valueLen)) })
    offset += valueLen
  }
  corrupt('Unterminated KDBX variant dictionary.')
}

function serializeVariantDictionary(versionRaw: number, dict: ReadonlyMap<string, KdbxVarValue>): Buffer {
  const version = Buffer.alloc(2)
  version.writeUInt16LE(versionRaw & 0xffff, 0)
  const parts: Buffer[] = [version]
  for (const [name, entry] of dict) {
    const nameBytes = Buffer.from(name, 'utf8')
    parts.push(Buffer.from([entry.type]), u32le(nameBytes.length), nameBytes, u32le(entry.bytes.length), entry.bytes)
  }
  parts.push(Buffer.from([0x00]))
  return Buffer.concat(parts)
}

function varUInt(dict: ReadonlyMap<string, KdbxVarValue>, key: string): number | undefined {
  const entry = dict.get(key)
  if (!entry) return undefined
  if (entry.type === 0x04 && entry.bytes.length === 4) return entry.bytes.readUInt32LE(0)
  if (entry.type === 0x0c && entry.bytes.length === 4) return entry.bytes.readInt32LE(0)
  if ((entry.type === 0x05 || entry.type === 0x0d) && entry.bytes.length === 8) {
    const big = entry.type === 0x05 ? entry.bytes.readBigUInt64LE(0) : entry.bytes.readBigInt64LE(0)
    if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) return Number.NaN
    return Number(big)
  }
  return Number.NaN
}

function varBytes(dict: ReadonlyMap<string, KdbxVarValue>, key: string): Buffer | undefined {
  const entry = dict.get(key)
  return entry?.type === 0x42 ? entry.bytes : undefined
}

export function isKdbxSignature(fileBytes: Buffer): boolean {
  return (
    fileBytes.length >= 12 &&
    fileBytes.readUInt32LE(0) === KDBX_SIGNATURE_1 &&
    fileBytes.readUInt32LE(4) === KDBX_SIGNATURE_2
  )
}

function deriveKeyFileComponent(raw: Buffer): Buffer {
  if (raw.length === 0) corrupt('KeePass key file is empty.')
  if (raw.length === 32) return Buffer.from(raw)
  const asText = raw.toString('utf8').trim()
  if (/^[a-f0-9]{64}$/i.test(asText)) return Buffer.from(asText, 'hex')
  if (asText.startsWith('<?xml') || asText.startsWith('<KeyFile')) {
    let root: KdbxXmlElement
    try {
      root = parseKdbxXml(asText)
    } catch {
      corrupt('Malformed KeePass XML key file.')
    }
    if (root.name !== 'KeyFile') corrupt('Invalid KeePass key file format.')
    const versionText = firstChild(root, 'Meta')?.children.find((c) => c.name === 'Version')?.text?.trim() ?? ''
    const major = Number.parseInt(versionText.split('.')[0] ?? '', 10)
    const dataEl = firstChild(root, 'Key')?.children.find((c) => c.name === 'Data')
    if (!dataEl) corrupt('KeePass key file is missing Key/Data.')
    if (major === 1) {
      const compact = dataEl.text.replace(/\s+/g, '')
      if (!BASE64_STRICT_RE.test(compact)) corrupt('Invalid base64 in KeePass key file.')
      const key = Buffer.from(compact, 'base64')
      if (key.length !== 32) corrupt('KeePass key file key must be 32 bytes.')
      return key
    }
    if (major === 2) {
      const compact = dataEl.text.replace(/\s+/g, '')
      if (!/^[a-f0-9]{64}$/i.test(compact)) corrupt('Invalid hex key in KeePass v2 key file.')
      const key = Buffer.from(compact, 'hex')
      const expectedHash = createHash('sha256').update(key).digest().subarray(0, 4).toString('hex').toUpperCase()
      if (dataEl.attributes['Hash']?.toUpperCase() !== expectedHash) {
        key.fill(0)
        corrupt('KeePass key file integrity hash mismatch.')
      }
      return key
    }
    unsupported(`Unsupported KeePass key file version (${versionText || 'unknown'}).`)
  }
  return createHash('sha256').update(raw).digest()
}

/**
 * Derives the 32-byte KDBX composite key from a master password and/or key file.
 * Takes ownership of `credentials.keyFileBytes` (wiped before returning) and copies
 * `credentials.compositeKey` when supplied.
 */
export function computeKdbxCompositeKey(credentials: KdbxCredentialsInput): Buffer {
  if (credentials.keyFileBytes) {
    let keyFileKey: Buffer | undefined
    try {
      keyFileKey = deriveKeyFileComponent(credentials.keyFileBytes)
    } finally {
      credentials.keyFileBytes.fill(0)
    }
    const parts: Buffer[] = []
    try {
      if (credentials.masterPassword) parts.push(createHash('sha256').update(Buffer.from(credentials.masterPassword, 'utf8')).digest())
      parts.push(keyFileKey)
      return createHash('sha256').update(Buffer.concat(parts)).digest()
    } finally {
      for (const part of parts) part.fill(0)
    }
  }
  if (credentials.compositeKey) {
    if (credentials.compositeKey.length !== 32) {
      throw new CredentialVaultError('invalid_master_password', 'Unlock the KeePass database again before writing.')
    }
    return Buffer.from(credentials.compositeKey)
  }
  if (!credentials.masterPassword) {
    throw new CredentialVaultError('invalid_master_password', 'Enter the KeePass master password or choose a key file.')
  }
  return createHash('sha256').update(createHash('sha256').update(Buffer.from(credentials.masterPassword, 'utf8')).digest()).digest()
}

function aesKdfTransform(compositeKey: Buffer, seed: Buffer, rounds: number): Buffer {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_KDBX_AES_ROUNDS) {
    throw new CredentialVaultError('kdf_out_of_range', 'KeePass AES-KDF round count exceeds safe limits.')
  }
  if (seed.length !== 32) corrupt('Invalid KeePass AES-KDF seed.')
  // Batch N iterated ECB rounds of each 16-byte half as CBC over a zero buffer with IV = current half.
  let current = Buffer.from(compositeKey)
  const chunkSize = 4_096
  const zeroBuf = Buffer.alloc(16 * Math.min(rounds, chunkSize))
  let next = Buffer.alloc(32)
  let outHalf: Buffer | undefined
  try {
    let remaining = rounds
    while (remaining > 0) {
      const batch = Math.min(remaining, chunkSize)
      for (const half of [0, 16] as const) {
        const cbc = createCipheriv('aes-256-cbc', seed, current.subarray(half, half + 16))
        cbc.setAutoPadding(false)
        outHalf?.fill(0)
        outHalf = cbc.update(zeroBuf.subarray(0, 16 * batch))
        outHalf.copy(next, half, outHalf.length - 16)
      }
      const swap = current
      current = next
      next = swap
      remaining -= batch
    }
    return createHash('sha256').update(current).digest()
  } finally {
    current.fill(0)
    next.fill(0)
    zeroBuf.fill(0)
    outHalf?.fill(0)
  }
}

async function transformKdbxCompositeKey(compositeKey: Buffer, dict: ReadonlyMap<string, KdbxVarValue>): Promise<Buffer> {
  const uuid = varBytes(dict, '$UUID')?.toString('hex')
  const salt = varBytes(dict, 'S')
  if (!uuid || !salt) corrupt('KeePass KDF parameters are incomplete.')
  try {
    if (uuid === KDF_AES_HEX) {
      const rounds = varUInt(dict, 'R')
      return aesKdfTransform(compositeKey, salt, rounds ?? Number.NaN)
    }
    let variant: Argon2Variant
    if (uuid === KDF_ARGON2D_HEX) variant = 'argon2d'
    else if (uuid === KDF_ARGON2ID_HEX) variant = 'argon2id'
    else unsupported('Unsupported KeePass key derivation function.')

    if (dict.has('K') || dict.has('A')) {
      unsupported('KeePass Argon2 secret-key / associated-data parameters are not supported.')
    }
    const argonVersion = varUInt(dict, 'V')
    if (argonVersion !== 0x13) {
      unsupported('Only Argon2 v1.3 (0x13) KeePass databases are supported.')
    }
    const memoryBytes = varUInt(dict, 'M')
    const iterations = varUInt(dict, 'I')
    const parallelism = varUInt(dict, 'P')
    if (
      memoryBytes === undefined ||
      iterations === undefined ||
      parallelism === undefined ||
      !Number.isFinite(memoryBytes) ||
      memoryBytes < 1024 ||
      memoryBytes % 1024 !== 0
    ) {
      throw new CredentialVaultError('kdf_out_of_range', 'KeePass Argon2 memory parameter is invalid.')
    }
    return await deriveArgon2Key({
      variant,
      password: compositeKey,
      salt,
      iterations,
      memoryKiB: memoryBytes / 1024,
      parallelism,
      tagLength: 32
    })
  } finally {
    salt.fill(0)
  }
}

function verifyAndConcatenateHmacBlocks(buf: Buffer, startOffset: number, hmacKey: Buffer): Buffer {
  const chunks: Buffer[] = []
  let offset = startOffset
  let index = 0
  let total = 0
  for (;;) {
    if (offset + 36 > buf.length) corrupt('Truncated KeePass HMAC block stream.')
    const suppliedMac = buf.subarray(offset, offset + 32)
    const blockLen = buf.readUInt32LE(offset + 32)
    if (blockLen > buf.length - (offset + 36)) corrupt('KeePass HMAC block exceeds file size.')
    total += blockLen
    if (total > MAX_KDBX_PAYLOAD_BYTES) corrupt('KeePass database payload is too large.')
    const blockData = buf.subarray(offset + 36, offset + 36 + blockLen)
    const idxBytes = u64le(index)
    const lenBytes = u32le(blockLen)
    const blockKey = createHash('sha512').update(idxBytes).update(hmacKey).digest()
    let expectedMac: Buffer | undefined
    try {
      expectedMac = createHmac('sha256', blockKey).update(idxBytes).update(lenBytes).update(blockData).digest()
      if (!timingSafeEqual(suppliedMac, expectedMac)) {
        corrupt('KeePass database integrity verification failed (HMAC block mismatch).')
      }
    } finally {
      blockKey.fill(0)
      expectedMac?.fill(0)
    }
    offset += 36 + blockLen
    if (blockLen === 0) break
    chunks.push(blockData)
    index += 1
  }
  if (offset !== buf.length) corrupt('Unexpected trailing data after KeePass HMAC block stream.')
  return Buffer.concat(chunks, total)
}

function buildHmacBlocks(ciphertext: Buffer, hmacKey: Buffer, blockSize = KDBX_WRITE_BLOCK_BYTES): Buffer {
  const parts: Buffer[] = []
  let offset = 0
  let index = 0
  for (;;) {
    const chunk = ciphertext.subarray(offset, offset + blockSize)
    offset += chunk.length
    const idxBytes = u64le(index)
    const blockKey = createHash('sha512').update(idxBytes).update(hmacKey).digest()
    let mac: Buffer | undefined
    try {
      mac = createHmac('sha256', blockKey).update(idxBytes).update(u32le(chunk.length)).update(chunk).digest()
      parts.push(mac, u32le(chunk.length), chunk)
      mac = undefined
    } finally {
      blockKey.fill(0)
      mac?.fill(0)
    }
    index += 1
    if (chunk.length === 0) break
  }
  return Buffer.concat(parts)
}

function createInnerStream(streamId: 0 | 2 | 3, innerKey: Buffer): ChaCha20Stream | Salsa20Stream | undefined {
  if (streamId === 2) {
    if (innerKey.length === 0) corrupt('KeePass inner Salsa20 key is missing.')
    const hashed = createHash('sha256').update(innerKey).digest()
    try {
      return new Salsa20Stream(hashed, SALSA20_KDBX_NONCE)
    } finally {
      hashed.fill(0)
    }
  }
  if (streamId === 3) {
    if (innerKey.length < 44) corrupt('KeePass inner ChaCha20 key is missing.')
    const hashed = createHash('sha512').update(innerKey).digest()
    try {
      return new ChaCha20Stream(hashed.subarray(0, 32), hashed.subarray(32, 44), 0)
    } finally {
      hashed.fill(0)
    }
  }
  return undefined
}

export function formatKdbxUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function decodeProtectedBase64(text: string): Buffer {
  const compact = text.replace(/\s+/g, '')
  if (!compact) return Buffer.alloc(0)
  if (!BASE64_STRICT_RE.test(compact) || compact.length % 4 !== 0) {
    corrupt('Invalid base64 in protected KeePass value.')
  }
  return Buffer.from(compact, 'base64')
}

/**
 * Authenticates and decrypts a KDBX4 buffer into a DOM + protected-value map without mutating
 * `fileBytes`. Header HMAC and every payload HMAC block are verified before any decryption.
 * Takes ownership of `credentials.keyFileBytes` (wiped before returning).
 */
export async function decryptKdbx4Document(
  fileBytes: Buffer,
  credentials: KdbxCredentialsInput,
  guard?: () => void
): Promise<DecryptedKdbx4Document> {
  if (fileBytes.length < 12) corrupt('File is too small to be a KeePass database.')
  if (!isKdbxSignature(fileBytes)) {
    unsupported('Not a KeePass .kdbx database (invalid file signature).')
  }
  const versionRaw = fileBytes.readUInt32LE(8)
  const majorVersion = versionRaw >>> 16
  if (majorVersion !== 4) {
    unsupported(`Only KeePass KDBX4 databases are supported (detected KDBX${majorVersion}).`)
  }

  let cipherHex = ''
  let compression = 0
  let masterSeed: Buffer | undefined
  let encryptionIv: Buffer | undefined
  let kdfDict: Map<string, KdbxVarValue> | undefined
  let kdfVersionRaw = 0x0100
  const headerFields: KdbxHeaderField[] = []
  let offset = 12
  let sawEnd = false
  while (offset + 5 <= fileBytes.length) {
    const fieldId = fileBytes[offset]!
    const size = fileBytes.readUInt32LE(offset + 1)
    offset += 5
    if (size > fileBytes.length - offset) {
      for (const field of headerFields) field.data.fill(0)
      corrupt('Truncated KeePass header field.')
    }
    const data = Buffer.from(fileBytes.subarray(offset, offset + size))
    offset += size
    headerFields.push({ id: fieldId, data })
    if (fieldId === HEADER_END) {
      sawEnd = true
      break
    }
    if (fieldId === HEADER_CIPHER) cipherHex = data.toString('hex')
    else if (fieldId === HEADER_COMPRESSION && data.length === 4) compression = data.readUInt32LE(0)
    else if (fieldId === HEADER_MASTER_SEED) masterSeed = data
    else if (fieldId === HEADER_ENCRYPTION_IV) encryptionIv = data
    else if (fieldId === HEADER_KDF_PARAMETERS) {
      try {
        const parsed = parseVariantDictionary(data)
        kdfDict = parsed.map
        kdfVersionRaw = parsed.versionRaw
      } catch (error) {
        for (const field of headerFields) field.data.fill(0)
        throw error
      }
    }
  }
  if (!sawEnd || !masterSeed || masterSeed.length !== 32 || !encryptionIv || !kdfDict) {
    for (const field of headerFields) field.data.fill(0)
    if (kdfDict) for (const entry of kdfDict.values()) entry.bytes.fill(0)
    corrupt('KeePass header is missing required fields.')
  }
  if (offset + 64 > fileBytes.length) {
    for (const field of headerFields) field.data.fill(0)
    for (const entry of kdfDict.values()) entry.bytes.fill(0)
    corrupt('KeePass header is truncated.')
  }
  const headerBytes = fileBytes.subarray(0, offset)
  const headerSha = fileBytes.subarray(offset, offset + 32)
  const headerHmac = fileBytes.subarray(offset + 32, offset + 64)
  if (!timingSafeEqual(createHash('sha256').update(headerBytes).digest(), headerSha)) {
    for (const field of headerFields) field.data.fill(0)
    for (const entry of kdfDict.values()) entry.bytes.fill(0)
    corrupt('KeePass header checksum mismatch.')
  }
  try {
    if (cipherHex === CIPHER_TWOFISH_HEX) {
      unsupported('Twofish-encrypted KeePass databases are not supported; use AES-256 or ChaCha20 in KDBX4.')
    }
    if (cipherHex !== CIPHER_AES256_HEX && cipherHex !== CIPHER_CHACHA20_HEX) {
      unsupported('Unsupported KeePass outer cipher (supported KDBX4 ciphers: AES-256 and ChaCha20).')
    }
    const expectedIvLen = cipherHex === CIPHER_AES256_HEX ? 16 : 12
    if (encryptionIv.length !== expectedIvLen) corrupt('Invalid KeePass encryption IV length.')
    if (compression !== 0 && compression !== 1) unsupported('Unsupported KeePass compression algorithm.')
  } catch (error) {
    for (const field of headerFields) field.data.fill(0)
    for (const entry of kdfDict.values()) entry.bytes.fill(0)
    throw error
  }

  const protectedValues = new Map<KdbxXmlElement, Buffer>()
  const innerHeaderFields: KdbxHeaderField[] = []
  let innerStream: ChaCha20Stream | Salsa20Stream | undefined
  let compositeKey: Buffer | undefined
  let transformedKey: Buffer | undefined
  let cipherKey: Buffer | undefined
  let hmacKey: Buffer | undefined
  let ciphertext: Buffer | undefined
  let decrypted: Buffer | undefined
  let payloadPlain: Buffer | undefined
  let xmlBytes: Buffer | undefined
  let kdfSaltLength = 32
  let innerStreamId: 0 | 2 | 3 = 0
  let innerKeyLength = 64

  const wipePartial = (): void => {
    compositeKey?.fill(0)
    transformedKey?.fill(0)
    cipherKey?.fill(0)
    hmacKey?.fill(0)
    ciphertext?.fill(0)
    decrypted?.fill(0)
    payloadPlain?.fill(0)
    xmlBytes?.fill(0)
    innerStream?.dispose()
    for (const buf of protectedValues.values()) buf.fill(0)
    protectedValues.clear()
    for (const field of headerFields) field.data.fill(0)
    for (const field of innerHeaderFields) field.data.fill(0)
    for (const entry of kdfDict!.values()) entry.bytes.fill(0)
    kdfDict!.clear()
  }

  try {
    compositeKey = computeKdbxCompositeKey(credentials)
    kdfSaltLength = varBytes(kdfDict, 'S')?.length ?? 32
    transformedKey = await transformKdbxCompositeKey(compositeKey, kdfDict)
    guard?.()

    cipherKey = createHash('sha256').update(masterSeed).update(transformedKey).digest()
    hmacKey = createHash('sha512').update(masterSeed).update(transformedKey).update(Buffer.from([1])).digest()
    transformedKey.fill(0)
    transformedKey = undefined

    // 1. Authenticate header HMAC before touching any encrypted payload block.
    const headerHmacKey = createHash('sha512').update(Buffer.alloc(8, 0xff)).update(hmacKey).digest()
    let expectedHeaderHmac: Buffer | undefined
    try {
      expectedHeaderHmac = createHmac('sha256', headerHmacKey).update(headerBytes).digest()
      if (!timingSafeEqual(headerHmac, expectedHeaderHmac)) {
        throw new CredentialVaultError('invalid_master_password', 'Incorrect KeePass master password or key file.')
      }
    } finally {
      headerHmacKey.fill(0)
      expectedHeaderHmac?.fill(0)
    }

    // 2. Verify EVERY HMAC block in constant time BEFORE decrypting any payload bytes.
    ciphertext = verifyAndConcatenateHmacBlocks(fileBytes, offset + 64, hmacKey)
    hmacKey.fill(0)
    hmacKey = undefined

    // 3. Decrypt outer payload cipher (AES-256-CBC or ChaCha20 with counter 0).
    if (cipherHex === CIPHER_AES256_HEX) {
      try {
        const decipher = createDecipheriv('aes-256-cbc', cipherKey, encryptionIv)
        decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      } catch {
        corrupt('KeePass AES payload decryption failed.')
      }
    } else {
      const outerStream = new ChaCha20Stream(cipherKey, encryptionIv, 0)
      try {
        decrypted = outerStream.xor(ciphertext)
      } finally {
        outerStream.dispose()
      }
    }
    cipherKey.fill(0)
    cipherKey = undefined
    ciphertext.fill(0)
    ciphertext = undefined

    // 4. Decompress with a strict output bound to prevent gzip bombs.
    if (compression === 1) {
      try {
        payloadPlain = gunzipSync(decrypted, { maxOutputLength: MAX_KDBX_PAYLOAD_BYTES })
      } catch {
        corrupt('KeePass gzip decompression failed or exceeded size limit.')
      }
      decrypted.fill(0)
    } else {
      payloadPlain = decrypted
    }
    decrypted = undefined

    // 5. Parse inner header and initialize the inner protected-value stream.
    let rawInnerStreamId = 0
    let innerKey: Buffer | undefined
    let innerOffset = 0
    let innerEnd = false
    while (innerOffset + 5 <= payloadPlain.length) {
      const fieldId = payloadPlain[innerOffset]!
      const size = payloadPlain.readUInt32LE(innerOffset + 1)
      innerOffset += 5
      if (size > payloadPlain.length - innerOffset) corrupt('Truncated KeePass inner header.')
      const data = Buffer.from(payloadPlain.subarray(innerOffset, innerOffset + size))
      innerOffset += size
      innerHeaderFields.push({ id: fieldId, data })
      if (fieldId === INNER_END) {
        innerEnd = true
        break
      }
      if (fieldId === INNER_STREAM_ID && data.length === 4) rawInnerStreamId = data.readUInt32LE(0)
      else if (fieldId === INNER_STREAM_KEY) innerKey = data
    }
    if (!innerEnd) corrupt('KeePass inner header is incomplete.')
    if (rawInnerStreamId !== 0 && rawInnerStreamId !== 2 && rawInnerStreamId !== 3) {
      unsupported('Unsupported KeePass inner random stream algorithm.')
    }
    innerStreamId = rawInnerStreamId
    innerKeyLength = innerKey?.length ?? (innerStreamId === 2 ? 32 : 64)
    if (innerKey) {
      try {
        innerStream = createInnerStream(innerStreamId, innerKey)
      } finally {
        innerKey.fill(0)
      }
    } else if (innerStreamId !== 0) {
      createInnerStream(innerStreamId, Buffer.alloc(0))
    }

    xmlBytes = payloadPlain.subarray(innerOffset)
    const xmlText = xmlBytes.toString('utf8')
    const hasXmlComments = xmlText.includes('<!--')
    // The leading XML declaration is re-emitted on write; any other `<?...?>` would be dropped.
    const hasXmlProcessingInstructions = xmlText.replace(/^\uFEFF?\s*<\?xml\b[^?]*\?>/, '').includes('<?')
    xmlBytes.fill(0)
    payloadPlain.fill(0)
    xmlBytes = undefined
    payloadPlain = undefined

    // 6. Parse XML strictly (no DOCTYPE/XXE) and decrypt protected values in exact document order.
    let root: KdbxXmlElement
    try {
      root = parseKdbxXml(xmlText, (el) => {
        if (el.name !== 'Value' || el.attributes['Protected'] !== 'True') return
        const enc = decodeProtectedBase64(el.text)
        let plain: Buffer | undefined
        try {
          plain = innerStream ? innerStream.xor(enc) : Buffer.from(enc)
          protectedValues.set(el, plain)
        } finally {
          enc.fill(0)
        }
        el.text = ''
      })
    } catch (error) {
      if (error instanceof CredentialVaultError) throw error
      corrupt(error instanceof Error ? error.message.slice(0, 160) : 'KeePass XML document is malformed.')
    }
    if (root.name !== 'KeePassFile') corrupt('KeePass XML root element is invalid.')
    innerStream?.dispose()
    innerStream = undefined

    const ownedCompositeKey = compositeKey
    const ownedDict = kdfDict
    let disposed = false
    return {
      versionRaw,
      cipherHex,
      compression: compression as 0 | 1,
      headerFields,
      kdfVersionRaw,
      kdfSaltLength,
      kdfDict: ownedDict,
      innerHeaderFields,
      innerStreamId,
      innerKeyLength,
      hasXmlComments,
      hasXmlProcessingInstructions,
      root,
      protectedValues,
      compositeKey: ownedCompositeKey,
      dispose(): void {
        if (disposed) return
        disposed = true
        ownedCompositeKey.fill(0)
        for (const buf of protectedValues.values()) buf.fill(0)
        protectedValues.clear()
        for (const field of headerFields) field.data.fill(0)
        for (const field of innerHeaderFields) field.data.fill(0)
        for (const entry of ownedDict.values()) entry.bytes.fill(0)
        ownedDict.clear()
      }
    }
  } catch (error) {
    wipePartial()
    throw error
  }
}

interface StringFieldRead {
  text: string
  valueEl?: KdbxXmlElement
  protectedBuf?: Buffer
}

function readStringField(
  entryEl: KdbxXmlElement,
  key: string,
  protectedValues: ReadonlyMap<KdbxXmlElement, Buffer>
): StringFieldRead {
  for (const strEl of entryEl.children) {
    if (strEl.name !== 'String') continue
    const k = firstChild(strEl, 'Key')?.text ?? ''
    if (k !== key) continue
    const valEl = firstChild(strEl, 'Value')
    if (!valEl) return { text: '' }
    const protectedBuf = protectedValues.get(valEl)
    if (protectedBuf) return { text: protectedBuf.toString('utf8'), valueEl: valEl, protectedBuf }
    return { text: valEl.text, valueEl: valEl }
  }
  return { text: '' }
}

function isEntryExpired(entryEl: KdbxXmlElement): boolean {
  const times = firstChild(entryEl, 'Times')
  return firstChild(times ?? entryEl, 'Expires')?.text === 'True'
}

export function getKdbxRecycleBinUuid(root: KdbxXmlElement): string | undefined {
  const meta = firstChild(root, 'Meta')
  const recycleEnabled = firstChild(meta ?? root, 'RecycleBinEnabled')?.text !== 'False'
  return recycleEnabled ? firstChild(meta ?? root, 'RecycleBinUUID')?.text?.trim() : undefined
}

export function getKdbxRootGroup(root: KdbxXmlElement): KdbxXmlElement | undefined {
  return firstChild(firstChild(root, 'Root') ?? root, 'Group')
}

export function entryUuidHex(entryEl: KdbxXmlElement): string | undefined {
  const uuidText = firstChild(entryEl, 'UUID')?.text?.trim() ?? ''
  if (!/^[A-Za-z0-9+/=]+$/.test(uuidText)) return undefined
  const uuidBytes = Buffer.from(uuidText, 'base64')
  return uuidBytes.length === 16 ? uuidBytes.toString('hex') : undefined
}

/**
 * Extracts login entries from a decrypted document (skipping Recycle Bin and expired entries),
 * transferring ownership of password / TOTP buffers out of `doc.protectedValues`.
 */
export function extractKdbxEntries(doc: DecryptedKdbx4Document, nowMs = Date.now()): DecryptedCredentialEntry[] {
  const { root, protectedValues } = doc
  const entries: DecryptedCredentialEntry[] = []
  try {
    const recycleUuid = getKdbxRecycleBinUuid(root)
    const rootGroup = getKdbxRootGroup(root)

    const takeBuffer = (field: StringFieldRead): Buffer => {
      if (!field.protectedBuf) return field.text ? Buffer.from(field.text, 'utf8') : Buffer.alloc(0)
      if (field.valueEl) protectedValues.delete(field.valueEl)
      return field.protectedBuf
    }

    const visitGroup = (group: KdbxXmlElement): void => {
      const groupUuid = firstChild(group, 'UUID')?.text?.trim()
      if (recycleUuid && groupUuid === recycleUuid) return
      for (const child of group.children) {
        if (entries.length >= MAX_KDBX_ENTRIES) return
        if (child.name === 'Group') {
          visitGroup(child)
        } else if (child.name === 'Entry' && !isEntryExpired(child)) {
          const titleField = readStringField(child, 'Title', protectedValues)
          const userField = readStringField(child, 'UserName', protectedValues)
          const passField = readStringField(child, 'Password', protectedValues)
          const urlField = readStringField(child, 'URL', protectedValues)
          const otpField = readStringField(child, 'otp', protectedValues)
          const legacyTotpField = readStringField(child, 'TOTP', protectedValues)
          const seedTotpField = readStringField(child, 'TimeOtp-Secret-Base32', protectedValues)
          const totpField = otpField.text ? otpField : legacyTotpField.text ? legacyTotpField : seedTotpField
          // Notes are intentionally never copied into broker entries or IPC views.

          const hasPassword = passField.protectedBuf ? passField.protectedBuf.length > 0 : passField.text.length > 0
          if (!hasPassword && !userField.text && !urlField.text) continue

          const trimmedUrl = urlField.text.trim()
          const uuidText = firstChild(child, 'UUID')?.text?.trim() ?? ''
          let idSuffix = createHash('sha256')
            .update(`${titleField.text}\0${userField.text}\0${trimmedUrl}\0${entries.length}`, 'utf8')
            .digest('hex')
            .slice(0, 32)
          if (/^[A-Za-z0-9+/=]+$/.test(uuidText)) {
            const uuidBytes = Buffer.from(uuidText, 'base64')
            if (uuidBytes.length === 16) idSuffix = formatKdbxUuid(uuidBytes)
          }
          const domain = domainFromLoginUrl(trimmedUrl)
          const domains = domain ? [domain] : []
          const passwordBuf = takeBuffer(passField)
          const hasTotp = totpField.text.length > 0
          const totpBuf = hasTotp
            ? totpField.protectedBuf
              ? takeBuffer(totpField)
              : Buffer.from(totpField.text, 'utf8')
            : undefined
          entries.push({
            id: `kdbx:${idSuffix}`,
            provider: 'kdbx',
            name: titleField.text.slice(0, 160) || domains[0] || 'KeePass Entry',
            username: userField.text.slice(0, 320),
            domains,
            matchMode: 'exact',
            ...(trimmedUrl && /^https?:\/\//i.test(trimmedUrl) ? { loginUrl: trimmedUrl.slice(0, 2048) } : {}),
            hasTotp: Boolean(totpBuf),
            scope: { botIds: [], accountIds: [], roomIds: [] },
            password: passwordBuf,
            ...(totpBuf ? { totp: totpBuf } : {}),
            readOnly: true,
            updatedAtMs: nowMs
          })
        }
      }
    }
    if (rootGroup) visitGroup(rootGroup)
    return entries
  } catch (error) {
    zeroizeEntries(entries)
    throw error
  }
}

/**
 * Re-encrypts a (possibly mutated) KDBX4 document into a complete `.kdbx` file image.
 * Preserves the original outer cipher, compression, KDF algorithm/parameters, inner stream
 * algorithm, unknown header fields, and the entire XML tree; regenerates the master seed,
 * encryption IV, KDF salt, and inner stream key with CSPRNG bytes on every write.
 */
export async function encryptKdbx4Document(doc: DecryptedKdbx4Document, guard?: () => void): Promise<Buffer> {
  const ivLength = doc.cipherHex === CIPHER_AES256_HEX ? 16 : 12
  const masterSeed = randomBytes(32)
  const encryptionIv = randomBytes(ivLength)
  const kdfSalt = randomBytes(Math.max(16, Math.min(256, doc.kdfSaltLength)))
  const innerKeyLength =
    doc.innerStreamId === 3
      ? Math.max(64, doc.innerKeyLength)
      : doc.innerStreamId === 2
        ? Math.max(32, doc.innerKeyLength)
        : doc.innerKeyLength
  const innerKey = randomBytes(innerKeyLength)
  let innerStream: ChaCha20Stream | Salsa20Stream | undefined
  let transformedKey: Buffer | undefined
  let cipherKey: Buffer | undefined
  let hmacKey: Buffer | undefined
  let xmlBuffer: Buffer | undefined
  let payloadPlain: Buffer | undefined
  let compressed: Buffer | undefined
  let ciphertext: Buffer | undefined
  let headerOut: Buffer | undefined
  let blocks: Buffer | undefined
  try {
    innerStream = createInnerStream(doc.innerStreamId, innerKey)

    // 1. Serialize XML, re-encrypting every protected value in exact document order.
    const stream = innerStream
    let protectedSeen = 0
    const xmlMarkup = serializeKdbxXml(doc.root, (el) => {
      if (el.name !== 'Value' || el.attributes['Protected'] !== 'True') return undefined
      protectedSeen += 1
      const owned = doc.protectedValues.get(el)
      const plain = owned ?? Buffer.from(el.text, 'utf8')
      try {
        const enc = stream ? stream.xor(plain) : Buffer.from(plain)
        try {
          return enc.toString('base64')
        } finally {
          enc.fill(0)
        }
      } finally {
        if (!owned) plain.fill(0)
      }
    })
    if (protectedSeen !== doc.protectedValues.size) {
      corrupt('KeePass protected value table is inconsistent with the XML document.')
    }
    xmlBuffer = Buffer.from(`<?xml version="1.0" encoding="utf-8" standalone="yes"?>${xmlMarkup}`, 'utf8')

    // 2. Inner header with a fresh inner stream key.
    const innerParts: Buffer[] = []
    let sawInnerKey = false
    let sawInnerEnd = false
    for (const field of doc.innerHeaderFields) {
      if (field.id === INNER_STREAM_KEY) {
        innerParts.push(tlv(INNER_STREAM_KEY, innerKey))
        sawInnerKey = true
      } else {
        innerParts.push(tlv(field.id, field.data))
      }
      if (field.id === INNER_END) sawInnerEnd = true
    }
    if (!sawInnerKey && doc.innerStreamId !== 0) {
      innerParts.splice(Math.max(0, innerParts.length - 1), 0, tlv(INNER_STREAM_KEY, innerKey))
    }
    if (!sawInnerEnd) innerParts.push(tlv(INNER_END, Buffer.alloc(0)))
    payloadPlain = Buffer.concat([...innerParts, xmlBuffer])
    xmlBuffer.fill(0)
    xmlBuffer = undefined

    // 3. Optional gzip compression.
    if (doc.compression === 1) {
      compressed = gzipSync(payloadPlain)
      payloadPlain.fill(0)
      payloadPlain = undefined
    } else {
      compressed = payloadPlain
      payloadPlain = undefined
    }

    // 4. Fresh KDF salt + fresh master seed -> new cipher/HMAC keys.
    // `transformKdbxCompositeKey` zeroizes the salt it receives, so it gets a throwaway copy
    // while `nextDict` keeps the real salt for serialization into the new header.
    const saltType = doc.kdfDict.get('S')?.type ?? 0x42
    const nextDict = new Map<string, KdbxVarValue>(doc.kdfDict)
    nextDict.set('S', { type: saltType, bytes: kdfSalt })
    const kdfInput = new Map<string, KdbxVarValue>(nextDict)
    kdfInput.set('S', { type: saltType, bytes: Buffer.from(kdfSalt) })
    transformedKey = await transformKdbxCompositeKey(doc.compositeKey, kdfInput)
    guard?.()
    cipherKey = createHash('sha256').update(masterSeed).update(transformedKey).digest()
    hmacKey = createHash('sha512').update(masterSeed).update(transformedKey).update(Buffer.from([1])).digest()
    transformedKey.fill(0)
    transformedKey = undefined

    // 5. Encrypt outer payload.
    if (doc.cipherHex === CIPHER_AES256_HEX) {
      const cipher = createCipheriv('aes-256-cbc', cipherKey, encryptionIv)
      ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
    } else {
      const outerStream = new ChaCha20Stream(cipherKey, encryptionIv, 0)
      try {
        ciphertext = outerStream.xor(compressed)
      } finally {
        outerStream.dispose()
      }
    }
    compressed.fill(0)
    compressed = undefined
    cipherKey.fill(0)
    cipherKey = undefined

    // 6. Outer header preserving unknown fields and original field order.
    const sig = Buffer.alloc(12)
    sig.writeUInt32LE(KDBX_SIGNATURE_1, 0)
    sig.writeUInt32LE(KDBX_SIGNATURE_2, 4)
    sig.writeUInt32LE(doc.versionRaw >>> 0, 8)
    const kdfBytes = serializeVariantDictionary(doc.kdfVersionRaw, nextDict)
    const headerParts: Buffer[] = [sig]
    for (const field of doc.headerFields) {
      if (field.id === HEADER_MASTER_SEED) headerParts.push(tlv(HEADER_MASTER_SEED, masterSeed))
      else if (field.id === HEADER_ENCRYPTION_IV) headerParts.push(tlv(HEADER_ENCRYPTION_IV, encryptionIv))
      else if (field.id === HEADER_KDF_PARAMETERS) headerParts.push(tlv(HEADER_KDF_PARAMETERS, kdfBytes))
      else headerParts.push(tlv(field.id, field.data))
    }
    kdfBytes.fill(0)
    headerOut = Buffer.concat(headerParts)
    const headerSha = createHash('sha256').update(headerOut).digest()
    const headerHmacKey = createHash('sha512').update(Buffer.alloc(8, 0xff)).update(hmacKey).digest()
    let headerHmac: Buffer
    try {
      headerHmac = createHmac('sha256', headerHmacKey).update(headerOut).digest()
    } finally {
      headerHmacKey.fill(0)
    }

    // 7. HMAC block stream over ciphertext.
    blocks = buildHmacBlocks(ciphertext, hmacKey)
    return Buffer.concat([headerOut, headerSha, headerHmac, blocks])
  } finally {
    masterSeed.fill(0)
    encryptionIv.fill(0)
    kdfSalt.fill(0)
    innerKey.fill(0)
    innerStream?.dispose()
    transformedKey?.fill(0)
    cipherKey?.fill(0)
    hmacKey?.fill(0)
    xmlBuffer?.fill(0)
    payloadPlain?.fill(0)
    compressed?.fill(0)
    ciphertext?.fill(0)
    headerOut?.fill(0)
    blocks?.fill(0)
  }
}
