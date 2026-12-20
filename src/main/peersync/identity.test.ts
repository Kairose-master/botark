import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoiseXXInitiator, NoiseXXResponder } from '../crypto/noise/index'
import { writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import {
  IDENTITY_FILE_NAME,
  PeerSyncIdentity,
  safeStorageIdentityBox,
  type IdentitySecretBox
} from './identity'
import { bytesToBase64Url, peerIdFromPublicKey } from './keys'

const state = vi.hoisted(() => ({
  backend: 'gnome_libsecret',
  available: true,
  encrypts: 0
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
    getLocale: () => 'en'
  },
  safeStorage: {
    isEncryptionAvailable: () => state.available,
    getSelectedStorageBackend: () => state.backend,
    encryptString: (plain: string) => {
      state.encrypts += 1
      const buf = Buffer.from(plain, 'utf8')
      for (let i = 0; i < buf.length; i += 1) buf[i] = buf[i]! ^ 0xa5
      return buf
    },
    decryptString: (buf: Buffer) => {
      const copy = Buffer.from(buf)
      for (let i = 0; i < copy.length; i += 1) copy[i] = copy[i]! ^ 0xa5
      return copy.toString('utf8')
    }
  }
}))

const dirs: string[] = []
const EMPTY = new Uint8Array(0)

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-id-'))
  dirs.push(dir)
  return dir
}

/** Test box. Not a substitute for safeStorage; it only hides the scalar from the JSON text. */
function xorBox(): IdentitySecretBox {
  return {
    encrypt(plain) {
      const out = new Uint8Array(plain.byteLength)
      for (let i = 0; i < plain.byteLength; i += 1) out[i] = plain[i]! ^ 0x5a
      return out
    },
    decrypt(cipher) {
      const out = new Uint8Array(cipher.byteLength)
      for (let i = 0; i < cipher.byteLength; i += 1) out[i] = cipher[i]! ^ 0x5a
      return out
    }
  }
}

function liveScalar(identity: PeerSyncIdentity): Uint8Array {
  return (identity as unknown as { priv: Uint8Array }).priv
}

afterEach(() => {
  state.backend = 'gnome_libsecret'
  state.available = true
  state.encrypts = 0
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerSyncIdentity', () => {
  it('derives a stable full-digest peerId from the static public key', () => {
    const pub = new Uint8Array(32).fill(0x11)
    expect(peerIdFromPublicKey(pub)).toBe('aqYp_45S0ht8yaCc3z23mkRncdrmaiFqJvLysplWcbE')
    expect(peerIdFromPublicKey(Uint8Array.from(pub))).toBe(peerIdFromPublicKey(pub))
    const flipped = Uint8Array.from(pub)
    flipped[0] = 0x12
    expect(peerIdFromPublicKey(flipped)).not.toBe(peerIdFromPublicKey(pub))
  })

  it('generates an X25519 identity Noise XX can handshake, then zeroes only its own scalar', () => {
    const alice = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_000 })
    const bob = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_100 })
    const alicePub = alice.publicKey()
    const bobPub = bob.publicKey()
    const aliceLive = liveScalar(alice)
    const aliceCopy = alice.toStaticKey()
    const bobCopy = bob.toStaticKey()
    expect(alice.peerId).toBe(peerIdFromPublicKey(alicePub))
    expect(alicePub).not.toBe(bobPub)
    expect(aliceCopy.privateKey).not.toBe(aliceLive)
    expect(aliceCopy.publicKey).toEqual(alicePub)

    const init = new NoiseXXInitiator({ staticKey: aliceCopy })
    const resp = new NoiseXXResponder({ staticKey: bobCopy })
    alice.destroy()
    bob.destroy()
    expect(alice.destroyed).toBe(true)
    expect([...aliceLive].every((byte) => byte === 0)).toBe(true)
    expect([...(aliceCopy.privateKey as Uint8Array)].some((byte) => byte !== 0)).toBe(true)
    expect(() => alice.toStaticKey()).toThrow(PeerSyncError)
    expect(() => alice.publicKey()).toThrow(/destroyed/)
    alice.destroy()

    const payload = new TextEncoder().encode('peersync')
    expect(resp.readMessage1(init.writeMessage1(payload))).toEqual(payload)
    expect(init.readMessage2(resp.writeMessage2(EMPTY))).toEqual(EMPTY)
    expect(resp.readMessage3(init.writeMessage3(Uint8Array.of(9)))).toEqual(Uint8Array.of(9))
    expect(resp.remoteStatic()).toEqual(alicePub)
    expect(init.remoteStatic()).toEqual(bobPub)
    expect(Buffer.from(init.handshakeHash()).toString('hex')).toBe(Buffer.from(resp.handshakeHash()).toString('hex'))
    const [initSend, initRecv] = init.split()
    const [respSend, respRecv] = resp.split()
    const toBob = initSend.encryptWithAd(EMPTY, payload)
    expect(respRecv.decryptWithAd(EMPTY, toBob)).toEqual(payload)
    const toAlice = respSend.encryptWithAd(EMPTY, Uint8Array.of(1, 2, 3))
    expect(initRecv.decryptWithAd(EMPTY, toAlice)).toEqual(Uint8Array.of(1, 2, 3))
    initSend.destroy()
    initRecv.destroy()
    respSend.destroy()
    respRecv.destroy()
    init.destroy()
    resp.destroy()
  })

  it('reloads the same static key from an 0600 file and can handshake again', () => {
    const dir = tempDir()
    const box = xorBox()
    const created = PeerSyncIdentity.open(dir, box, { createdAt: 1_711_000_000_000 })
    const peerId = created.peerId
    const pub = created.publicKey()
    const path = join(dir, IDENTITY_FILE_NAME)
    const disk = readFileSync(path, 'utf8')
    expect(disk).toContain(peerId)
    expect(disk).toContain(bytesToBase64Url(pub))
    expect(disk).not.toContain(bytesToBase64Url(created.toStaticKey().privateKey as Uint8Array))
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    created.destroy()

    const loaded = PeerSyncIdentity.load(dir, box)
    expect(loaded).not.toBeNull()
    expect(loaded!.peerId).toBe(peerId)
    expect(loaded!.createdAt).toBe(1_711_000_000_000)
    expect(loaded!.publicKey()).toEqual(pub)
    const again = PeerSyncIdentity.open(dir, box)
    expect(again.peerId).toBe(peerId)
    expect(again).not.toBe(loaded)

    const init = new NoiseXXInitiator({ staticKey: loaded!.toStaticKey() })
    const resp = new NoiseXXResponder({ staticKey: again.toStaticKey() })
    const hello = Uint8Array.of(4, 5, 6)
    expect(resp.readMessage1(init.writeMessage1(hello))).toEqual(hello)
    expect(init.readMessage2(resp.writeMessage2(hello))).toEqual(hello)
    expect(resp.readMessage3(init.writeMessage3(hello))).toEqual(hello)
    expect(init.remoteStatic()).toEqual(pub)
    expect(resp.remoteStatic()).toEqual(pub)
    loaded!.destroy()
    expect(() => again.toStaticKey()).not.toThrow()
    again.destroy()
    init.destroy()
    resp.destroy()
  })

  it('refuses plaintext, a different identity, and a corrupt file without minting a new key', () => {
    const dir = tempDir()
    const box = xorBox()
    const id = PeerSyncIdentity.generate({ createdAt: 1_720_000_000_000 })
    const path = join(dir, IDENTITY_FILE_NAME)
    const plaintext: IdentitySecretBox = {
      encrypt: (plain) => new Uint8Array(plain),
      decrypt: (cipher) => new Uint8Array(cipher)
    }
    expect(() => id.save(dir, plaintext)).toThrow(/plaintext/)
    expect(() => PeerSyncIdentity.open(dir, plaintext)).toThrow(/plaintext/)
    expect(readdirSync(dir)).toEqual([])

    id.save(dir, box)
    const other = PeerSyncIdentity.generate()
    expect(() => other.save(dir, box)).toThrow(expect.objectContaining({ code: 'identity-mismatch' }))
    expect(PeerSyncIdentity.load(dir, box)!.peerId).toBe(id.peerId)

    const original = readFileSync(path, 'utf8')
    const tampered = JSON.parse(original) as { peerId: string; privateKeyEnc: string }
    tampered.peerId = other.peerId
    writeFileSync(path, JSON.stringify(tampered))
    expect(() => PeerSyncIdentity.load(dir, box)).toThrow(expect.objectContaining({ code: 'identity-mismatch' }))
    tampered.peerId = id.peerId
    tampered.privateKeyEnc = Buffer.from('not-the-key').toString('base64')
    writeFileSync(path, JSON.stringify(tampered))
    expect(() => PeerSyncIdentity.load(dir, box)).toThrow(PeerSyncError)
    writeFileSync(path, '{')
    expect(() => PeerSyncIdentity.open(dir, box)).toThrow(expect.objectContaining({ code: 'identity-corrupt' }))
    expect(readFileSync(path, 'utf8')).toBe('{')
    writeJsonAtomic(path, { version: 2, peerId: id.peerId, publicKey: 'x', privateKeyEnc: 'eA==', createdAt: 1 })
    expect(() => PeerSyncIdentity.load(dir, box)).toThrow(expect.objectContaining({ code: 'identity-version' }))
    expect(readFileSync(path, 'utf8')).toContain('"version": 2')
    expect(PeerSyncIdentity.load(tempDir(), box)).toBeNull()
    id.destroy()
    other.destroy()
    expect(() => id.save(dir, box)).toThrow(expect.objectContaining({ code: 'identity-destroyed' }))
  })

  it('stores the scalar with safeStorage and fails closed when the keychain is weak or missing', async () => {
    const dir = tempDir()
    const id = PeerSyncIdentity.generate({ createdAt: 1_730_000_000_000 })
    const secret = bytesToBase64Url(id.toStaticKey().privateKey as Uint8Array)
    state.backend = 'basic_text'
    await expect(safeStorageIdentityBox()).rejects.toThrow(/basic_text|Secret Service|plaintext/)
    expect(state.encrypts).toBe(0)
    expect(readdirSync(dir)).toEqual([])

    state.backend = 'gnome_libsecret'
    state.available = false
    await expect(safeStorageIdentityBox()).rejects.toThrow(/keychain|unavailable|plaintext/i)
    expect(state.encrypts).toBe(0)

    state.available = true
    const box = await safeStorageIdentityBox()
    id.save(dir, box)
    const disk = readFileSync(join(dir, IDENTITY_FILE_NAME), 'utf8')
    expect(disk).not.toContain(secret)
    expect(state.encrypts).toBe(1)
    const loaded = PeerSyncIdentity.load(dir, box)
    expect(loaded!.peerId).toBe(id.peerId)
    expect(loaded!.publicKey()).toEqual(id.publicKey())
    const resp = new NoiseXXResponder({ staticKey: loaded!.toStaticKey() })
    const init = new NoiseXXInitiator({ staticKey: id.toStaticKey() })
    const payload = Uint8Array.of(7)
    expect(resp.readMessage1(init.writeMessage1(payload))).toEqual(payload)
    expect(init.readMessage2(resp.writeMessage2(payload))).toEqual(payload)
    expect(resp.readMessage3(init.writeMessage3(payload))).toEqual(payload)
    expect(resp.remoteStatic()).toEqual(id.publicKey())
    init.destroy()
    resp.destroy()
    loaded!.destroy()
    id.destroy()
  })
})
