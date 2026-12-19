/**
 * Line-oriented AES-256-GCM log. Each line is an independent ciphertext so one
 * corrupt row does not hide the rest. The file is replaced atomically at mode 0600.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

const IV_BYTES = 12
const TAG_BYTES = 16

function sealLine(key: Uint8Array, plain: string): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, body, tag]).toString('base64url')
}

function openLine(key: Uint8Array, line: string): string | null {
  try {
    const raw = Buffer.from(line, 'base64url')
    if (raw.length < IV_BYTES + TAG_BYTES) return null
    const iv = raw.subarray(0, IV_BYTES)
    const tag = raw.subarray(raw.length - TAG_BYTES)
    const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

export class SealedLog {
  constructor(
    readonly path: string,
    private readonly key: Uint8Array
  ) {
    if (key.length !== 32) throw new Error('PeerSync log key must be 32 bytes')
  }

  read(): string[] {
    let text = ''
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const out: string[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      const plain = openLine(this.key, line.trim())
      if (plain !== null) out.push(plain)
    }
    return out
  }

  write(lines: readonly string[]): void {
    const payload = lines.map((line) => sealLine(this.key, line)).join('\n') + (lines.length ? '\n' : '')
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      try {
        chmodSync(tmp, 0o600)
      } catch {
        /* Windows or a filesystem without mode bits. */
      }
      renameSync(tmp, this.path)
      try {
        chmodSync(this.path, 0o600)
      } catch {
        /* best effort */
      }
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        /* best effort */
      }
      throw error
    }
  }
}
