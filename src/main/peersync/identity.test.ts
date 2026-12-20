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
  it('persists a deterministic peerId and reloads the same static key', () => {
    expect(peerIdFromPublicKey(new Uint8Array(32).fill(0x11))).toBe('aqYp_45S0ht8yaCc3z23mkRncdrmaiFqJvLysplWcbE')

    const dir = tempDir()
    const box = xorBox()
    const created = PeerSyncIdentity.open(dir, box, { createdAt: 1_711_000_000_000 })
    const pub = created.publicKey()
    const secret = bytesToBase64Url(created.toStaticKey().privateKey as Uint8Array)
    const path = join(dir, IDENTITY_FILE_NAME)
    expect(readFileSync(path, 'utf8')).not.toContain(secret)
    expect(created.peerId).toBe(peerIdFromPublicKey(pub))
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    created.destroy()

    const loaded = PeerSyncIdentity.load(dir, box)
    expect(loaded!.peerId).toBe(peerIdFromPublicKey(pub))
    expect(loaded!.createdAt).toBe(1_711_000_000_000)
    expect(loaded!.publicKey()).toEqual(pub)
    loaded!.destroy()
  })

  it('handshakes Noise XX, and destroy() zeroes only its own scalar', () => {
    const alice = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_000 })
    const bob = PeerSyncIdentity.generate({ createdAt: 1_700_000_000_100 })
    const alicePub = alice.publicKey()
    const bobPub = bob.publicKey()
    const aliceLive = liveScalar(alice)
    const aliceCopy = alice.toStaticKey()
    const bobCopy = bob.toStaticKey()
    expect(aliceCopy.privateKey).not.toBe(aliceLive)

    alice.destroy()
    bob.destroy()
    expect([...aliceLive].every((byte) => byte === 0)).toBe(true)
    expect([...(aliceCopy.privateKey as Uint8Array)].some((byte) => byte !== 0)).toBe(true)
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
    const [respSend, respRecv] = resp.split()
    expect(respRecv.decryptWithAd(EMPTY, initSend.encryptWithAd(EMPTY, payload))).toEqual(payload)
    initSend.destroy()
    initRecv.destroy()
    respSend.destroy()
    respRecv.destroy()
    init.destroy()
    resp.destroy()
  })

  it('fails closed on a plaintext box, basic_text, or a corrupt file', async () => {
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

    const path = join(dir, IDENTITY_FILE_NAME)
    writeFileSync(path, '{')
    expect(() => PeerSyncIdentity.open(dir, xorBox())).toThrow(expect.objectContaining({ code: 'identity-corrupt' }))
    expect(readFileSync(path, 'utf8')).toBe('{')
    id.destroy()
  })
})
