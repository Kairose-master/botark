import { createHash, sign, verify } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoiseXXInitiator, NoiseXXResponder } from '../crypto/noise/index'
import { PeerSyncError } from './errors'
import {
  IDENTITY_FILE_NAME,
  PeerSyncIdentity,
  safeStorageIdentityBox,
  type IdentitySecretBox
} from './identity'
import { bytesToBase64Url, peerIdFromPublicKeys } from './keys'

const state = vi.hoisted(() => ({
  backend: 'gnome_libsecret',
  available: true,
  encrypts: 0,
  failEncrypt: false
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
      if (state.failEncrypt) throw new Error('keychain write failed')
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

/** Test box. Not a substitute for safeStorage; it only hides the seed from the JSON text. */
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

function liveBytes(identity: PeerSyncIdentity, field: 'seed' | 'x25519Priv' | 'ed25519Seed'): Uint8Array {
  return (identity as unknown as Record<string, Uint8Array>)[field]!
}

afterEach(() => {
  state.backend = 'gnome_libsecret'
  state.available = true
  state.encrypts = 0
  state.failEncrypt = false
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerSyncIdentity', () => {
  it('persists a deterministic peerId and reloads the same seed', () => {
    const staticKey = new Uint8Array(32).fill(0x11)
    const signingKey = new Uint8Array(32).fill(0x22)
    const expected = createHash('sha256').update('botark-peer-v1').update(staticKey).update(signingKey).digest('base64url')
    expect(peerIdFromPublicKeys(staticKey, signingKey)).toBe(expected)

    const dir = tempDir()
    const box = xorBox()
    const created = PeerSyncIdentity.open(dir, box, { createdAt: 1_711_000_000_000 })
    const pub = created.publicKey()
    const signPub = created.signingPublicKey()
    const seed = bytesToBase64Url(liveBytes(created, 'seed'))
    const scalar = bytesToBase64Url(created.toStaticKey().privateKey as Uint8Array)
    const path = join(dir, IDENTITY_FILE_NAME)
    const disk = readFileSync(path, 'utf8')
    expect(disk).not.toContain(seed)
    expect(disk).not.toContain(scalar)
    expect(created.peerId).toBe(peerIdFromPublicKeys(pub, signPub))
    expect(created.staticKeyObject().asymmetricKeyType).toBe('x25519')
    expect(created.signingKeyObject().asymmetricKeyType).toBe('ed25519')
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    created.destroy()

    const loaded = PeerSyncIdentity.load(dir, box)
    expect(loaded!.peerId).toBe(peerIdFromPublicKeys(pub, signPub))
    expect(loaded!.createdAt).toBe(1_711_000_000_000)
    expect(loaded!.publicKey()).toEqual(pub)
    expect(loaded!.signingPublicKey()).toEqual(signPub)
    loaded!.destroy()
  })

  it('handshakes Noise XX, and destroy() zeroes only its own secrets', () => {
    const alice = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_000 })
    const bob = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_100 })
    const alicePub = alice.publicKey()
    const bobPub = bob.publicKey()
    const aliceLive = liveBytes(alice, 'x25519Priv')
    const aliceSeed = liveBytes(alice, 'seed')
    const aliceSign = liveBytes(alice, 'ed25519Seed')
    const aliceCopy = alice.toStaticKey()
    const bobCopy = bob.toStaticKey()
    const signer = alice.signingKeyObject()
    const message = Buffer.from('peersync-sign')
    const signature = sign(null, message, signer)
    expect(aliceCopy.privateKey).not.toBe(aliceLive)

    alice.destroy()
    bob.destroy()
    expect([...aliceLive, ...aliceSeed, ...aliceSign].every((byte) => byte === 0)).toBe(true)
    expect([...(aliceCopy.privateKey as Uint8Array)].some((byte) => byte !== 0)).toBe(true)
    expect(verify(null, message, signer, signature)).toBe(true)
    expect(() => alice.toStaticKey()).toThrow(PeerSyncError)

    const init = new NoiseXXInitiator({ staticKey: aliceCopy })
    const resp = new NoiseXXResponder({ staticKey: bobCopy })
    const payload = new TextEncoder().encode('peersync')
    expect(resp.readMessage1(init.writeMessage1(payload))).toEqual(payload)
    expect(init.readMessage2(resp.writeMessage2(EMPTY))).toEqual(EMPTY)
    expect(resp.readMessage3(init.writeMessage3(Uint8Array.of(9)))).toEqual(Uint8Array.of(9))
    expect(resp.remoteStatic()).toEqual(alicePub)
    expect(init.remoteStatic()).toEqual(bobPub)
    const [initSend, initRecv] = init.split()
    const [, respRecv] = resp.split()
    expect(respRecv.decryptWithAd(EMPTY, initSend.encryptWithAd(EMPTY, payload))).toEqual(payload)
    initSend.destroy()
    initRecv.destroy()
    respRecv.destroy()
    init.destroy()
    resp.destroy()
  })

  it('fails closed on a plaintext box, basic_text, encrypt failure, or a corrupt file', async () => {
    const dir = tempDir()
    const id = PeerSyncIdentity.generate({ createdAt: 1_720_000_000_000 })
    const plaintext: IdentitySecretBox = {
      encrypt: (plain) => new Uint8Array(plain),
      decrypt: (cipher) => new Uint8Array(cipher)
    }
    expect(() => id.save(dir, plaintext)).toThrow(/plaintext/)
    expect(readdirSync(dir)).toEqual([])

    state.backend = 'basic_text'
    await expect(safeStorageIdentityBox()).rejects.toMatchObject({
      code: 'identity-unavailable',
      message: expect.stringMatching(/basic_text|Secret Service|plaintext/)
    })
    expect(state.encrypts).toBe(0)

    state.backend = 'gnome_libsecret'
    state.failEncrypt = true
    const box = await safeStorageIdentityBox()
    expect(() => id.save(tempDir(), box)).toThrow(expect.objectContaining({ code: 'identity-unavailable' }))
    state.failEncrypt = false

    const path = join(dir, IDENTITY_FILE_NAME)
    writeFileSync(path, '{')
    expect(() => PeerSyncIdentity.open(dir, xorBox())).toThrow(expect.objectContaining({ code: 'identity-corrupt' }))
    expect(readFileSync(path, 'utf8')).toBe('{')
    id.destroy()
  })
})
