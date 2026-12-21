import { createCipheriv, createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { app } from 'electron'
import type { KdbxConnectionView } from '@shared/credentialVault'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { deriveArgon2Key, type Argon2Variant } from './argon2Kdf'
import { domainFromLoginUrl } from './domainPolicy'
import { CredentialVaultError } from './errors'
import { ChaCha20Stream, Salsa20Stream } from './kdbxStreamCiphers'
import { firstChild, parseKdbxXml, type KdbxXmlElement } from './kdbxXml'
import { zeroizeEntries, type DecryptedCredentialEntry } from './localVaultProvider'

export const KDBX_CONFIG_FILE = 'botark-credential-kdbx.json'
export const MAX_KDBX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_KDBX_KEY_FILE_BYTES = 1024 * 1024
export const MAX_KDBX_PAYLOAD_BYTES = 128 * 1024 * 1024
export const MAX_KDBX_ENTRIES = 2_000
export const MAX_KDBX_AES_ROUNDS = 50_000_000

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

interface StoredKdbxConfig {
  version: 1
  databasePath: string
  keyFilePath?: string
  lastUnlockedAtMs?: number
}

type VarValue = { type: number; bytes: Buffer }

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function corrupt(message: string): never {
  throw new CredentialVaultError('kdbx_corrupt', message)
}

function unsupported(message: string): never {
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

function parseVariantDictionary(buf: Buffer): Map<string, VarValue> {
  if (buf.length < 3) corrupt('Invalid KDBX KDF parameters.')
  const version = buf.readUInt16LE(0)
  if ((version & 0xff00) !== 0x0100) unsupported('Unsupported KDBX variant dictionary version.')
  const map = new Map<string, VarValue>()
  let offset = 2
  while (offset < buf.length) {
    const type = buf[offset]!
    offset += 1
    if (type === 0) return map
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

function varUInt(dict: Map<string, VarValue>, key: string): number | undefined {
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

function varBytes(dict: Map<string, VarValue>, key: string): Buffer | undefined {
  const entry = dict.get(key)
  return entry?.type === 0x42 ? entry.bytes : undefined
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

function computeCompositeKey(masterPassword: string | undefined, keyFileKey: Buffer | undefined): Buffer {
  const parts: Buffer[] = []
  try {
    if (masterPassword) parts.push(createHash('sha256').update(Buffer.from(masterPassword, 'utf8')).digest())
    if (keyFileKey) parts.push(Buffer.from(keyFileKey))
    if (parts.length === 0) {
      throw new CredentialVaultError('invalid_master_password', 'Enter the KeePass master password or choose a key file.')
    }
    return createHash('sha256').update(Buffer.concat(parts)).digest()
  } finally {
    for (const part of parts) part.fill(0)
  }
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

async function transformKdbxCompositeKey(compositeKey: Buffer, dict: Map<string, VarValue>): Promise<Buffer> {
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

function formatKdbxUuid(bytes: Buffer): string {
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

function readStringField(
  entryEl: KdbxXmlElement,
  key: string,
  protectedValues: Map<KdbxXmlElement, Buffer>
): { text: string; buffer?: Buffer } {
  for (const strEl of entryEl.children) {
    if (strEl.name !== 'String') continue
    const k = firstChild(strEl, 'Key')?.text ?? ''
    if (k !== key) continue
    const valEl = firstChild(strEl, 'Value')
    if (!valEl) return { text: '' }
    const protectedBuf = protectedValues.get(valEl)
    if (protectedBuf) return { text: protectedBuf.toString('utf8'), buffer: protectedBuf }
    return { text: valEl.text }
  }
  return { text: '' }
}

function isEntryExpired(entryEl: KdbxXmlElement): boolean {
  const times = firstChild(entryEl, 'Times')
  return firstChild(times ?? entryEl, 'Expires')?.text === 'True'
}

/**
 * Parses and authenticates a KDBX4 database buffer without mutating `fileBytes`.
 * Takes ownership of `credentials.keyFileBytes` (wiped before returning).
 */
export async function parseKdbx4Database(
  fileBytes: Buffer,
  credentials: { masterPassword?: string; keyFileBytes?: Buffer },
  nowMs = Date.now(),
  guard?: () => void
): Promise<DecryptedCredentialEntry[]> {
  if (fileBytes.length < 12) corrupt('File is too small to be a KeePass database.')
  if (fileBytes.readUInt32LE(0) !== KDBX_SIGNATURE_1 || fileBytes.readUInt32LE(4) !== KDBX_SIGNATURE_2) {
    unsupported('Not a KeePass .kdbx database (invalid file signature).')
  }
  const majorVersion = fileBytes.readUInt32LE(8) >>> 16
  if (majorVersion !== 4) {
    unsupported(`Only KeePass KDBX4 databases are supported (detected KDBX${majorVersion}).`)
  }

  let cipherHex = ''
  let compression = 0
  let masterSeed: Buffer | undefined
  let encryptionIv: Buffer | undefined
  let kdfDict: Map<string, VarValue> | undefined
  let offset = 12
  let sawEnd = false
  while (offset + 5 <= fileBytes.length) {
    const fieldId = fileBytes[offset]!
    const size = fileBytes.readUInt32LE(offset + 1)
    offset += 5
    if (size > fileBytes.length - offset) corrupt('Truncated KeePass header field.')
    const data = fileBytes.subarray(offset, offset + size)
    offset += size
    if (fieldId === 0) {
      sawEnd = true
      break
    }
    if (fieldId === 2) cipherHex = data.toString('hex')
    else if (fieldId === 3 && data.length === 4) compression = data.readUInt32LE(0)
    else if (fieldId === 4) masterSeed = Buffer.from(data)
    else if (fieldId === 7) encryptionIv = Buffer.from(data)
    else if (fieldId === 11) kdfDict = parseVariantDictionary(data)
  }
  if (!sawEnd || !masterSeed || masterSeed.length !== 32 || !encryptionIv || !kdfDict) {
    corrupt('KeePass header is missing required fields.')
  }
  if (offset + 64 > fileBytes.length) corrupt('KeePass header is truncated.')
  const headerBytes = fileBytes.subarray(0, offset)
  const headerSha = fileBytes.subarray(offset, offset + 32)
  const headerHmac = fileBytes.subarray(offset + 32, offset + 64)
  if (!timingSafeEqual(createHash('sha256').update(headerBytes).digest(), headerSha)) {
    corrupt('KeePass header checksum mismatch.')
  }
  if (cipherHex === CIPHER_TWOFISH_HEX) {
    unsupported('Twofish-encrypted KeePass databases are not supported; use AES-256 or ChaCha20 in KDBX4.')
  }
  if (cipherHex !== CIPHER_AES256_HEX && cipherHex !== CIPHER_CHACHA20_HEX) {
    unsupported('Unsupported KeePass outer cipher (supported KDBX4 ciphers: AES-256 and ChaCha20).')
  }
  const expectedIvLen = cipherHex === CIPHER_AES256_HEX ? 16 : 12
  if (encryptionIv.length !== expectedIvLen) corrupt('Invalid KeePass encryption IV length.')
  if (compression !== 0 && compression !== 1) unsupported('Unsupported KeePass compression algorithm.')

  const entries: DecryptedCredentialEntry[] = []
  const protectedValues = new Map<KdbxXmlElement, Buffer>()
  let innerStream: ChaCha20Stream | Salsa20Stream | undefined
  let keyFileKey: Buffer | undefined
  let compositeKey: Buffer | undefined
  let transformedKey: Buffer | undefined
  let cipherKey: Buffer | undefined
  let hmacKey: Buffer | undefined
  let ciphertext: Buffer | undefined
  let decrypted: Buffer | undefined
  let payloadPlain: Buffer | undefined
  let xmlBytes: Buffer | undefined

  try {
    if (credentials.keyFileBytes) {
      try {
        keyFileKey = deriveKeyFileComponent(credentials.keyFileBytes)
      } finally {
        credentials.keyFileBytes.fill(0)
      }
    }
    compositeKey = computeCompositeKey(credentials.masterPassword, keyFileKey)
    keyFileKey?.fill(0)
    keyFileKey = undefined

    transformedKey = await transformKdbxCompositeKey(compositeKey, kdfDict)
    guard?.()
    compositeKey.fill(0)
    compositeKey = undefined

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
    let innerStreamId = 0
    let innerKey: Buffer | undefined
    let innerOffset = 0
    let innerEnd = false
    while (innerOffset + 5 <= payloadPlain.length) {
      const fieldId = payloadPlain[innerOffset]!
      const size = payloadPlain.readUInt32LE(innerOffset + 1)
      innerOffset += 5
      if (size > payloadPlain.length - innerOffset) corrupt('Truncated KeePass inner header.')
      const data = payloadPlain.subarray(innerOffset, innerOffset + size)
      innerOffset += size
      if (fieldId === 0) {
        innerEnd = true
        break
      }
      if (fieldId === 1 && data.length === 4) innerStreamId = data.readUInt32LE(0)
      else if (fieldId === 2) innerKey = Buffer.from(data)
    }
    if (!innerEnd) corrupt('KeePass inner header is incomplete.')
    if (innerStreamId === 2) {
      if (!innerKey) corrupt('KeePass inner Salsa20 key is missing.')
      const hashed = createHash('sha256').update(innerKey).digest()
      try {
        innerStream = new Salsa20Stream(hashed, SALSA20_KDBX_NONCE)
      } finally {
        hashed.fill(0)
        innerKey.fill(0)
      }
    } else if (innerStreamId === 3) {
      if (!innerKey || innerKey.length < 44) corrupt('KeePass inner ChaCha20 key is missing.')
      const hashed = createHash('sha512').update(innerKey).digest()
      try {
        innerStream = new ChaCha20Stream(hashed.subarray(0, 32), hashed.subarray(32, 44), 0)
      } finally {
        hashed.fill(0)
        innerKey.fill(0)
      }
    } else if (innerStreamId !== 0) {
      unsupported('Unsupported KeePass inner random stream algorithm.')
    }

    xmlBytes = payloadPlain.subarray(innerOffset)
    const xmlText = xmlBytes.toString('utf8')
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

    // 7. Extract login entries, skipping the Recycle Bin and expired entries.
    const meta = firstChild(root, 'Meta')
    const recycleEnabled = firstChild(meta ?? root, 'RecycleBinEnabled')?.text !== 'False'
    const recycleUuid = recycleEnabled ? firstChild(meta ?? root, 'RecycleBinUUID')?.text?.trim() : undefined
    const rootGroup = firstChild(firstChild(root, 'Root') ?? root, 'Group')

    const takeBuffer = (field: { text: string; buffer?: Buffer }): Buffer => {
      if (!field.buffer) return field.text ? Buffer.from(field.text, 'utf8') : Buffer.alloc(0)
      for (const [el, buf] of protectedValues) {
        if (buf === field.buffer) {
          protectedValues.delete(el)
          break
        }
      }
      return field.buffer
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

          const hasPassword = passField.buffer ? passField.buffer.length > 0 : passField.text.length > 0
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
            ? totpField.buffer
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
  } finally {
    keyFileKey?.fill(0)
    compositeKey?.fill(0)
    transformedKey?.fill(0)
    cipherKey?.fill(0)
    hmacKey?.fill(0)
    ciphertext?.fill(0)
    decrypted?.fill(0)
    payloadPlain?.fill(0)
    xmlBytes?.fill(0)
    masterSeed?.fill(0)
    encryptionIv?.fill(0)
    innerStream?.dispose()
    for (const buf of protectedValues.values()) buf.fill(0)
    protectedValues.clear()
    if (kdfDict) {
      for (const entry of kdfDict.values()) entry.bytes.fill(0)
      kdfDict.clear()
    }
  }
}

export function defaultKdbxConfigPath(): string {
  return join(app.getPath('userData'), KDBX_CONFIG_FILE)
}

function validateLocalPath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || raw.includes('\0') || !isAbsolute(raw)) {
    throw new CredentialVaultError('invalid_request', `Select an absolute local path for the ${label}.`)
  }
  return raw.trim()
}

function readBoundedFile(filePath: string, maxBytes: number, label: string): Buffer {
  let stats
  try {
    stats = statSync(filePath)
  } catch {
    throw new CredentialVaultError('kdbx_not_configured', `The selected ${label} no longer exists.`)
  }
  if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes) {
    throw new CredentialVaultError('kdbx_unsupported', `The selected ${label} is empty or exceeds the size limit.`)
  }
  try {
    return readFileSync(filePath)
  } catch {
    throw new CredentialVaultError('kdbx_not_configured', `Could not read the selected ${label}.`)
  }
}

/**
 * Read-only KeePass `.kdbx` (KDBX4) provider.
 * Persists only local file paths in a 0600 config file; unlocks and authenticates the
 * database in the main process and never writes to or modifies the user's `.kdbx` file.
 */
export class KdbxVaultProvider {
  private readonly filePath: string

  constructor(opts: { filePath?: string } = {}) {
    this.filePath = opts.filePath ?? defaultKdbxConfigPath()
  }

  private readConfig(): StoredKdbxConfig | undefined {
    if (!existsSync(this.filePath)) return undefined
    const raw = readJsonFile<unknown>(this.filePath, null, (v) => v === null || isRecord(v))
    if (!isRecord(raw) || raw['version'] !== 1 || typeof raw['databasePath'] !== 'string') return undefined
    try {
      const databasePath = validateLocalPath(raw['databasePath'], 'KeePass database')
      const keyFilePath =
        typeof raw['keyFilePath'] === 'string' && raw['keyFilePath']
          ? validateLocalPath(raw['keyFilePath'], 'KeePass key file')
          : undefined
      return {
        version: 1,
        databasePath,
        ...(keyFilePath ? { keyFilePath } : {}),
        ...(typeof raw['lastUnlockedAtMs'] === 'number' ? { lastUnlockedAtMs: raw['lastUnlockedAtMs'] } : {})
      }
    } catch {
      return undefined
    }
  }

  private writeConfig(cfg: StoredKdbxConfig): void {
    writeJsonAtomic(this.filePath, cfg, 0o600)
  }

  /** Main-process-only accessor used by the broker when attaching a key file; never crosses IPC. */
  getConfigForMainProcess(): { databasePath: string; keyFilePath?: string } | undefined {
    const cfg = this.readConfig()
    if (!cfg) return undefined
    return { databasePath: cfg.databasePath, ...(cfg.keyFilePath ? { keyFilePath: cfg.keyFilePath } : {}) }
  }

  getConnectionView(): KdbxConnectionView {
    const cfg = this.readConfig()
    if (!cfg) return { configured: false, hasKeyFile: false }
    return {
      configured: true,
      fileName: basename(cfg.databasePath),
      hasKeyFile: Boolean(cfg.keyFilePath),
      ...(cfg.keyFilePath ? { keyFileName: basename(cfg.keyFilePath) } : {}),
      ...(cfg.lastUnlockedAtMs !== undefined ? { lastUnlockedAtMs: cfg.lastUnlockedAtMs } : {})
    }
  }

  async configure(input: { databasePath: string; keyFilePath?: string }): Promise<void> {
    const databasePath = validateLocalPath(input.databasePath, 'KeePass database')
    const keyFilePath = input.keyFilePath ? validateLocalPath(input.keyFilePath, 'KeePass key file') : undefined
    const probe = readBoundedFile(databasePath, MAX_KDBX_FILE_BYTES, 'KeePass database')
    try {
      if (probe.length < 12 || probe.readUInt32LE(0) !== KDBX_SIGNATURE_1 || probe.readUInt32LE(4) !== KDBX_SIGNATURE_2) {
        unsupported('Selected file is not a KeePass .kdbx database.')
      }
    } finally {
      probe.fill(0)
    }
    if (keyFilePath) {
      const keyProbe = readBoundedFile(keyFilePath, MAX_KDBX_KEY_FILE_BYTES, 'KeePass key file')
      keyProbe.fill(0)
    }
    const previous = this.readConfig()
    const sameDb = previous?.databasePath === databasePath
    this.writeConfig({
      version: 1,
      databasePath,
      ...(keyFilePath ? { keyFilePath } : {}),
      ...(sameDb && previous?.lastUnlockedAtMs ? { lastUnlockedAtMs: previous.lastUnlockedAtMs } : {})
    })
  }

  async unlock(
    input: { masterPassword?: string },
    nowMs = Date.now(),
    guard?: () => void
  ): Promise<DecryptedCredentialEntry[]> {
    const cfg = this.readConfig()
    if (!cfg) {
      throw new CredentialVaultError('kdbx_not_configured', 'Choose a KeePass .kdbx database first.')
    }
    const fileBytes = readBoundedFile(cfg.databasePath, MAX_KDBX_FILE_BYTES, 'KeePass database')
    const keyFileBytes = cfg.keyFilePath
      ? readBoundedFile(cfg.keyFilePath, MAX_KDBX_KEY_FILE_BYTES, 'KeePass key file')
      : undefined
    let entries: DecryptedCredentialEntry[] | undefined
    try {
      entries = await parseKdbx4Database(
        fileBytes,
        {
          ...(input.masterPassword !== undefined ? { masterPassword: input.masterPassword } : {}),
          ...(keyFileBytes ? { keyFileBytes } : {})
        },
        nowMs,
        guard
      )
      guard?.()
      this.writeConfig({ ...cfg, lastUnlockedAtMs: nowMs })
      return entries
    } catch (error) {
      zeroizeEntries(entries ?? [])
      throw error
    } finally {
      fileBytes.fill(0)
      keyFileBytes?.fill(0)
    }
  }

  async clear(): Promise<void> {
    if (existsSync(this.filePath)) rmSync(this.filePath, { force: true })
  }
}
