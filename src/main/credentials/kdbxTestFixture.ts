import { argon2Sync, createCipheriv, createHash, createHmac } from 'node:crypto'
import { gzipSync } from 'node:zlib'

export const KDBX_CIPHER_UUIDS = {
  aes256: Buffer.from('31c1f2e6bf714350be5805216afc5aff', 'hex'),
  chacha20: Buffer.from('d6038a2b8b6f4cb5a524339a31dbb59a', 'hex'),
  twofish: Buffer.from('ad68f29f576f4bb9a36ad47af965346c', 'hex')
} as const

export const KDBX_KDF_UUIDS = {
  aes: Buffer.from('c9d9f39a628a4460bf740d08c18a4fea', 'hex'),
  argon2d: Buffer.from('ef636ddf8c29444b91f7a9a403e30a0c', 'hex'),
  argon2id: Buffer.from('9e298b1956db4773b23dfc3ec6f0a1e6', 'hex')
} as const

export interface KdbxFixtureEntry {
  uuid?: string
  title: string
  username: string
  password: string
  url?: string
  notes?: string
  totp?: string
  group?: string
  recycleBin?: boolean
}

export interface KdbxFixtureXmlHelpers {
  /** Encrypts a protected value with the inner stream in exact call order. */
  protect: (plain: string) => string
  escapeXml: (text: string) => string
  fieldXml: (key: string, value: string, isProtected?: boolean) => string
}

export interface KdbxFixtureOptions {
  password?: string
  keyFileSecret?: Buffer
  keyFileFormat?: 'raw32' | 'hex64' | 'xml1' | 'xml2' | 'arbitrary'
  cipher?: keyof typeof KDBX_CIPHER_UUIDS
  kdf?: keyof typeof KDBX_KDF_UUIDS
  kdfOverrides?: Record<string, number>
  compression?: 'none' | 'gzip'
  innerStream?: 'none' | 'salsa20' | 'chacha20'
  majorVersion?: number
  blockSize?: number
  entries?: KdbxFixtureEntry[]
  /** Extra XML appended inside `<Meta>` (e.g. `<Binaries>`, `<CustomData>`, unknown elements). */
  extraMetaXml?: string
  /** Replaces the `<Root>…</Root>` element; use `helpers.protect` in exact document order. */
  rootXml?: (helpers: KdbxFixtureXmlHelpers) => string
  /** Extra outer header fields inserted before the KDF parameters (e.g. `{ id: 9 }` Comment). */
  extraHeaderFields?: Array<{ id: number; data: Buffer }>
  extraXml?: string
  tamper?: 'headerSha' | 'headerHmac' | 'blockHmac' | 'blockCiphertext'
}

function u32le(value: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(value >>> 0, 0)
  return b
}

function u64le(value: number | bigint): Buffer {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(value), 0)
  return b
}

function tlv(id: number, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([id]), u32le(data.length), data])
}

function varDictEntry(type: number, name: string, value: Buffer): Buffer {
  const nameBytes = Buffer.from(name, 'utf8')
  return Buffer.concat([Buffer.from([type]), u32le(nameBytes.length), nameBytes, u32le(value.length), value])
}

function buildVariantDictionary(kdf: keyof typeof KDBX_KDF_UUIDS, salt: Buffer, overrides: Record<string, number> = {}): Buffer {
  const parts: Buffer[] = [Buffer.from([0x00, 0x01])]
  parts.push(varDictEntry(0x42, '$UUID', KDBX_KDF_UUIDS[kdf]))
  parts.push(varDictEntry(0x42, 'S', salt))
  if (kdf === 'aes') {
    parts.push(varDictEntry(0x05, 'R', u64le(overrides['rounds'] ?? 1_000)))
  } else {
    parts.push(varDictEntry(0x04, 'P', u32le(overrides['parallelism'] ?? 2)))
    parts.push(varDictEntry(0x05, 'M', u64le(overrides['memoryBytes'] ?? 16 * 1024 * 1024)))
    parts.push(varDictEntry(0x05, 'I', u64le(overrides['iterations'] ?? 2)))
    parts.push(varDictEntry(0x04, 'V', u32le(overrides['version'] ?? 0x13)))
  }
  parts.push(Buffer.from([0x00]))
  return Buffer.concat(parts)
}

function aesKdfTransform(composite: Buffer, seed: Buffer, rounds: number): Buffer {
  let block = Buffer.from(composite)
  const cipher = createCipheriv('aes-256-ecb', seed, null)
  cipher.setAutoPadding(false)
  for (let i = 0; i < rounds; i++) {
    block = cipher.update(block)
  }
  return createHash('sha256').update(block).digest()
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function chacha20XorFixture(data: Buffer, key: Buffer, nonce: Buffer): Buffer {
  const cipher = createCipheriv('chacha20', key, Buffer.concat([Buffer.alloc(4), nonce]))
  return Buffer.concat([cipher.update(data), cipher.final()])
}

function salsa20XorFixture(data: Buffer, key: Buffer, nonce: Buffer): Buffer {
  const rotl = (v: number, n: number) => ((v << n) | (v >>> (32 - n))) >>> 0
  const state = new Uint32Array(16)
  const sigma = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]
  state[0] = sigma[0]; state[5] = sigma[1]; state[10] = sigma[2]; state[15] = sigma[3]
  for (let i = 0; i < 4; i++) {
    state[1 + i] = key.readUInt32LE(i * 4)
    state[11 + i] = key.readUInt32LE(16 + i * 4)
  }
  state[6] = nonce.readUInt32LE(0)
  state[7] = nonce.readUInt32LE(4)
  const out = Buffer.alloc(data.length)
  const block = Buffer.alloc(64)
  let offset = 0
  while (offset < data.length) {
    const x = Uint32Array.from(state)
    for (let r = 0; r < 10; r++) {
      for (const [a, b, c, d] of [[0, 4, 8, 12], [5, 9, 13, 1], [10, 14, 2, 6], [15, 3, 7, 11]]) {
        x[b] = (x[b]! ^ rotl((x[a]! + x[d]!) >>> 0, 7)) >>> 0
        x[c] = (x[c]! ^ rotl((x[b]! + x[a]!) >>> 0, 9)) >>> 0
        x[d] = (x[d]! ^ rotl((x[c]! + x[b]!) >>> 0, 13)) >>> 0
        x[a] = (x[a]! ^ rotl((x[d]! + x[c]!) >>> 0, 18)) >>> 0
      }
      for (const [a, b, c, d] of [[0, 1, 2, 3], [5, 6, 7, 4], [10, 11, 8, 9], [15, 12, 13, 14]]) {
        x[b] = (x[b]! ^ rotl((x[a]! + x[d]!) >>> 0, 7)) >>> 0
        x[c] = (x[c]! ^ rotl((x[b]! + x[a]!) >>> 0, 9)) >>> 0
        x[d] = (x[d]! ^ rotl((x[c]! + x[b]!) >>> 0, 13)) >>> 0
        x[a] = (x[a]! ^ rotl((x[d]! + x[c]!) >>> 0, 18)) >>> 0
      }
    }
    for (let i = 0; i < 16; i++) block.writeUInt32LE((x[i]! + state[i]!) >>> 0, i * 4)
    const take = Math.min(64, data.length - offset)
    for (let i = 0; i < take; i++) out[offset + i] = data[offset + i]! ^ block[i]!
    offset += take
    state[8] = (state[8]! + 1) >>> 0
    if (state[8] === 0) state[9] = (state[9]! + 1) >>> 0
  }
  return out
}

export function buildKdbxKeyFile(secret: Buffer, format: NonNullable<KdbxFixtureOptions['keyFileFormat']>): Buffer {
  if (format === 'raw32') return Buffer.from(secret)
  if (format === 'hex64') return Buffer.from(secret.toString('hex'), 'utf8')
  if (format === 'arbitrary') return Buffer.from('arbitrary-key-file-contents-that-get-sha256-hashed', 'utf8')
  if (format === 'xml1') {
    return Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?><KeyFile><Meta><Version>1.00</Version></Meta><Key><Data>${secret.toString('base64')}</Data></Key></KeyFile>`,
      'utf8'
    )
  }
  const hash = createHash('sha256').update(secret).digest().subarray(0, 4).toString('hex').toUpperCase()
  const hex = secret.toString('hex').toUpperCase()
  const rows = [0, 1].map((r) => [0, 1, 2, 3].map((c) => hex.slice(r * 32 + c * 8, r * 32 + c * 8 + 8)).join(' ')).join('\n            ')
  return Buffer.from(
    `<?xml version="1.0" encoding="utf-8"?>\n<KeyFile>\n    <Meta>\n        <Version>2.0</Version>\n    </Meta>\n    <Key>\n        <Data Hash="${hash}">\n            ${rows}\n        </Data>\n    </Key>\n</KeyFile>`,
    'utf8'
  )
}

export const DEFAULT_KDBX_FIXTURE_ENTRIES: KdbxFixtureEntry[] = [
  {
    uuid: '11111111-2222-4333-8444-555555555555',
    title: 'KeePass Portal & <SSO>',
    username: 'kdbx.user@example.com',
    password: 'Kdbx-Fixture-Secret!987',
    url: 'https://portal.example.com/login?next=/home',
    notes: 'Synthetic fixture entry — not a real account.',
    totp: 'otpauth://totp/Example:kdbx.user?secret=JBSWY3DPEHPK3PXP'
  },
  {
    uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    title: 'Old Deleted Login',
    username: 'deleted@example.com',
    password: 'ShouldNotAppear!000',
    url: 'https://old.example.com/',
    recycleBin: true
  }
]

export function buildKdbx4Fixture(opts: KdbxFixtureOptions = {}): { bytes: Buffer; keyFileBytes?: Buffer } {
  const password = opts.password ?? 'Kdbx-Fixture-Master!42'
  const cipherKind = opts.cipher ?? 'aes256'
  const kdfKind = opts.kdf ?? 'argon2d'
  const innerKind = opts.innerStream ?? 'chacha20'
  const masterSeed = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 7) & 0xff))
  const kdfSalt = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 29 + 3) & 0xff))
  const encryptionIv =
    cipherKind === 'chacha20'
      ? Buffer.from(Array.from({ length: 12 }, (_, i) => (i * 17 + 5) & 0xff))
      : Buffer.from(Array.from({ length: 16 }, (_, i) => (i * 19 + 11) & 0xff))
  const innerKey = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 23 + 1) & 0xff))

  const keyParts: Buffer[] = []
  let keyFileBytes: Buffer | undefined
  if (password) keyParts.push(createHash('sha256').update(Buffer.from(password, 'utf8')).digest())
  if (opts.keyFileSecret) {
    const format = opts.keyFileFormat ?? 'xml2'
    keyFileBytes = buildKdbxKeyFile(opts.keyFileSecret, format)
    if (format === 'arbitrary') keyParts.push(createHash('sha256').update(keyFileBytes).digest())
    else keyParts.push(Buffer.from(opts.keyFileSecret))
  }
  const compositeKey = createHash('sha256').update(Buffer.concat(keyParts)).digest()

  // When testing oversized KDF headers, derive the payload with minimal cost; a correct
  // reader must reject the header before ever invoking the expensive KDF.
  const safeRounds = Math.min(opts.kdfOverrides?.['rounds'] ?? 1_000, 1_000)
  const safeMem = Math.min(Math.max(8, Math.floor((opts.kdfOverrides?.['memoryBytes'] ?? 16 * 1024 * 1024) / 1024)), 16 * 1024)
  const safeIters = Math.min(Math.max(1, opts.kdfOverrides?.['iterations'] ?? 2), 2)
  const safePar = Math.min(Math.max(1, opts.kdfOverrides?.['parallelism'] ?? 2), 2)
  const transformed =
    kdfKind === 'aes'
      ? aesKdfTransform(compositeKey, kdfSalt, safeRounds)
      : argon2Sync(kdfKind === 'argon2id' ? 'argon2id' : 'argon2d', {
          message: compositeKey,
          nonce: kdfSalt,
          parallelism: safePar,
          tagLength: 32,
          memory: safeMem,
          passes: safeIters
        })
  const cipherKey = createHash('sha256').update(masterSeed).update(transformed).digest()
  const hmacKey = createHash('sha512').update(masterSeed).update(transformed).update(Buffer.from([1])).digest()

  const header = Buffer.concat([
    Buffer.from([0x03, 0xd9, 0xa2, 0x9a, 0x67, 0xfb, 0x4b, 0xb5]),
    u32le(((opts.majorVersion ?? 4) << 16) | 0x0001),
    tlv(2, KDBX_CIPHER_UUIDS[cipherKind]),
    tlv(3, u32le(opts.compression === 'none' ? 0 : 1)),
    tlv(4, masterSeed),
    tlv(7, encryptionIv),
    ...(opts.extraHeaderFields ?? []).map((field) => tlv(field.id, field.data)),
    tlv(11, buildVariantDictionary(kdfKind, kdfSalt, opts.kdfOverrides)),
    tlv(0, Buffer.from([0x0d, 0x0a, 0x0d, 0x0a]))
  ])
  const headerSha = createHash('sha256').update(header).digest()
  if (opts.tamper === 'headerSha') headerSha[0] = headerSha[0]! ^ 0xff
  const headerHmacKey = createHash('sha512').update(Buffer.from('ffffffffffffffff', 'hex')).update(hmacKey).digest()
  const headerHmac = createHmac('sha256', headerHmacKey).update(header).digest()
  if (opts.tamper === 'headerHmac') headerHmac[3] = headerHmac[3]! ^ 0x55

  const innerStreamId = innerKind === 'none' ? 0 : innerKind === 'salsa20' ? 2 : 3
  const innerHeader = Buffer.concat([
    tlv(1, u32le(innerStreamId)),
    tlv(2, innerKey),
    tlv(0, Buffer.alloc(0))
  ])

  let streamOffset = 0
  const salsaKey = createHash('sha256').update(innerKey).digest()
  const chachaHash = createHash('sha512').update(innerKey).digest()
  const protect = (plain: string): string => {
    const bytes = Buffer.from(plain, 'utf8')
    if (innerKind === 'none') return bytes.toString('base64')
    const pad = streamOffset + bytes.length
    const keystream =
      innerKind === 'salsa20'
        ? salsa20XorFixture(Buffer.alloc(pad), salsaKey, Buffer.from('e830094b97205d2a', 'hex'))
        : chacha20XorFixture(Buffer.alloc(pad), chachaHash.subarray(0, 32), chachaHash.subarray(32, 44))
    for (let i = 0; i < bytes.length; i++) bytes[i] = bytes[i]! ^ keystream[streamOffset + i]!
    streamOffset += bytes.length
    return bytes.toString('base64')
  }

  const fieldXml = (key: string, value: string, isProtected = false) =>
    `<String><Key>${escapeXml(key)}</Key><Value${isProtected ? ' Protected="True"' : ''}>${isProtected ? protect(value) : escapeXml(value)}</Value></String>`

  const renderEntry = (e: KdbxFixtureEntry, index: number) => {
    const uuid = (e.uuid ?? `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`).replace(/-/g, '')
    return `<Entry><UUID>${Buffer.from(uuid, 'hex').toString('base64')}</UUID>` +
      fieldXml('Title', e.title) +
      fieldXml('UserName', e.username) +
      fieldXml('Password', e.password, true) +
      fieldXml('URL', e.url ?? '') +
      fieldXml('Notes', e.notes ?? '') +
      (e.totp ? fieldXml('otp', e.totp, true) : '') +
      '</Entry>'
  }

  const recycleUuid = Buffer.from('99999999999949998999999999999999', 'hex').toString('base64')
  const metaXml =
    `<Meta><Generator>KeePass</Generator><RecycleBinUUID>${recycleUuid}</RecycleBinUUID><RecycleBinEnabled>True</RecycleBinEnabled>${opts.extraMetaXml ?? ''}</Meta>`
  let rootMarkup: string
  if (opts.rootXml) {
    rootMarkup = opts.rootXml({ protect, escapeXml, fieldXml })
  } else {
    const entries = opts.entries ?? DEFAULT_KDBX_FIXTURE_ENTRIES
    const activeEntries = entries.filter((e) => !e.recycleBin).map(renderEntry).join('')
    const recycledEntries = entries.filter((e) => e.recycleBin).map(renderEntry).join('')
    rootMarkup =
      `<Root><Group><UUID>${Buffer.alloc(16, 1).toString('base64')}</UUID><Name>Root</Name>${activeEntries}` +
      `<Group><UUID>${recycleUuid}</UUID><Name>Recycle Bin</Name>${recycledEntries}</Group>` +
      `</Group></Root>`
  }
  const xml =
    `<?xml version="1.0" encoding="utf-8" standalone="yes"?>` +
    `<KeePassFile>${metaXml}${rootMarkup}${opts.extraXml ?? ''}</KeePassFile>`

  let payload = Buffer.concat([innerHeader, Buffer.from(xml, 'utf8')])
  if (opts.compression !== 'none') payload = gzipSync(payload)

  let encrypted: Buffer
  if (cipherKind === 'chacha20') {
    encrypted = chacha20XorFixture(payload, cipherKey, encryptionIv)
  } else {
    const cipher = createCipheriv('aes-256-cbc', cipherKey, encryptionIv)
    encrypted = Buffer.concat([cipher.update(payload), cipher.final()])
  }

  const blockSize = opts.blockSize ?? 4_096
  const blocks: Buffer[] = []
  let offset = 0
  let index = 0
  for (;;) {
    const chunk = encrypted.subarray(offset, offset + blockSize)
    offset += chunk.length
    const idxBytes = u64le(index)
    const blockKey = createHash('sha512').update(idxBytes).update(hmacKey).digest()
    const mac = createHmac('sha256', blockKey).update(idxBytes).update(u32le(chunk.length)).update(chunk).digest()
    if (opts.tamper === 'blockHmac' && index === 0) mac[0] = mac[0]! ^ 0xff
    if (opts.tamper === 'blockCiphertext' && index === 0 && chunk.length > 0) chunk[chunk.length - 1] = chunk[chunk.length - 1]! ^ 0x01
    blocks.push(mac, u32le(chunk.length), chunk)
    index += 1
    if (chunk.length === 0) break
  }
  return {
    bytes: Buffer.concat([header, headerSha, headerHmac, ...blocks]),
    ...(keyFileBytes ? { keyFileBytes } : {})
  }
}
