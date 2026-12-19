import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PEER_ENVELOPE_MAX_BYTES } from '@shared/peerSync'
import { SeenLog, buildEnvelope, newEnvelopeId, parseEnvelope } from './envelope'
import { SealedLog } from './sealedLog'

const PEER = 'A'.repeat(26)
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function valid(type = 'dm.msg', body: Record<string, unknown> = { text: 'hello' }) {
  return {
    v: 1,
    id: newEnvelopeId(),
    type,
    from: PEER,
    sender: PEER,
    ts: 10,
    extra: 'drop me',
    body
  }
}

describe('peer envelopes', () => {
  it('strips unknown fields and rejects schema errors', () => {
    const parsed = parseEnvelope(valid())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.envelope).not.toHaveProperty('extra')
    expect(parsed.envelope.body).toEqual({ text: 'hello' })
    expect(newEnvelopeId()).toMatch(/^[A-Z2-7]{26}$/)

    expect(parseEnvelope(null).ok).toBe(false)
    expect(parseEnvelope({ ...valid(), v: 2 })).toMatchObject({ ok: false, error: 'schema' })
    expect(parseEnvelope({ ...valid(), id: 'nope' })).toMatchObject({ ok: false, error: 'schema' })
    expect(parseEnvelope({ ...valid(), sender: 'B'.repeat(26) }).ok).toBe(true)
    expect(parseEnvelope({ ...valid(), body: { text: 'x'.repeat(8001) } })).toMatchObject({ ok: false, error: 'schema' })
    expect(parseEnvelope({ ...valid('ack', { ids: [newEnvelopeId()], status: 'seen' }) })).toMatchObject({ ok: false, error: 'schema' })
    expect(parseEnvelope({ ...valid('ack', { ids: [newEnvelopeId()], status: 'delivered' }) }).ok).toBe(true)
  })

  it('rejects plaintext over 48 KiB and unknown or unnegotiated types', () => {
    const huge = { ...valid(), pad: 'x'.repeat(PEER_ENVELOPE_MAX_BYTES) }
    expect(parseEnvelope(huge)).toMatchObject({ ok: false, error: 'too_large' })
    expect(parseEnvelope(valid('room.msg', { text: 'nope' }), { features: ['dm.v1'] })).toMatchObject({
      ok: false,
      error: 'unsupported'
    })
    expect(parseEnvelope(valid(), { features: [] })).toMatchObject({ ok: false, error: 'unsupported' })
    expect(parseEnvelope(valid('error', { code: 'rate_limited' }), { features: [] }).ok).toBe(true)
    const built = buildEnvelope({ type: 'dm.msg', from: PEER, ts: 1, body: { text: 'hi' } })
    expect(parseEnvelope(built, { features: ['dm.v1'] }).ok).toBe(true)
  })

  it('remembers ids once for 7 days and ignores duplicates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-seen-'))
    dirs.push(dir)
    const key = new Uint8Array(32).fill(7)
    let now = 1_000
    const seen = new SeenLog(new SealedLog(join(dir, 'seen.jsonl'), key), () => now)
    seen.load()
    const id = newEnvelopeId()
    expect(seen.remember(PEER, id)).toBe(true)
    expect(seen.remember(PEER, id)).toBe(false)
    expect(seen.has(PEER, id)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(join(dir, 'seen.jsonl')).mode & 0o777).toBe(0o600)
    const plain = readFileSync(join(dir, 'seen.jsonl'), 'utf8')
    expect(plain).not.toContain(id)

    now += 8 * 24 * 60 * 60 * 1000
    const reloaded = new SeenLog(new SealedLog(join(dir, 'seen.jsonl'), key), () => now)
    reloaded.load()
    expect(reloaded.has(PEER, id)).toBe(false)
  })

  it('accepts 10,000 random JSON values without throwing', () => {
    let state = 0x12345678
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 0x100000000
    }
    const gen = (depth: number): unknown => {
      const roll = next()
      if (depth > 4 || roll < 0.2) {
        if (roll < 0.05) return null
        if (roll < 0.1) return roll > 0.07
        if (roll < 0.15) return Math.floor(next() * 10_000)
        return next() > 0.5 ? '' : 'x'.repeat(Math.floor(next() * 40))
      }
      if (roll < 0.55) return Array.from({ length: Math.floor(next() * 5) }, () => gen(depth + 1))
      const obj: Record<string, unknown> = {}
      const count = Math.floor(next() * 6)
      for (let i = 0; i < count; i += 1) obj[`k${i}`] = gen(depth + 1)
      if (next() > 0.4) {
        obj.v = next() > 0.5 ? 1 : '1'
        obj.type = next() > 0.5 ? 'dm.msg' : 'room.msg'
        obj.id = next() > 0.5 ? PEER : null
        obj.from = PEER
        obj.sender = next() > 0.5 ? PEER : 4
        obj.ts = next() > 0.5 ? 1 : 'now'
        obj.body = next() > 0.5 ? { text: 'hi', tainted: false } : 'nope'
        obj.unknown = { nested: true }
      }
      return obj
    }
    let thrown = 0
    for (let i = 0; i < 10_000; i += 1) {
      const value = i % 7 === 0 ? JSON.stringify(gen(0)) : gen(0)
      try {
        const parsed = parseEnvelope(value, { features: i % 2 === 0 ? ['dm.v1'] : [] })
        if (parsed.ok !== true && parsed.ok !== false) thrown += 1
      } catch {
        thrown += 1
      }
    }
    expect(thrown).toBe(0)
  })
})
