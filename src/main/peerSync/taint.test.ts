import { describe, expect, it } from 'vitest'
import { CipherState } from '../crypto/noise'
import { buildEnvelope } from './envelope'
import { peerSendCongested } from './session'
import { ingestPeerEnvelope, unwrapTaintedText } from './taint'

describe('peer ingest boundary', () => {
  it('brands remote envelopes and rejects invalid UTF-8', () => {
    const envelope = buildEnvelope({ type: 'dm.msg', from: 'A'.repeat(26), ts: 1, body: { text: 'hello' } })
    const bytes = new TextEncoder().encode(JSON.stringify(envelope))
    const ingested = ingestPeerEnvelope(bytes, { features: ['dm.v1'] })
    expect(ingested.ok).toBe(true)
    if (!ingested.ok || !ingested.envelope.text) return
    expect(ingested.envelope.tainted).toBe(true)
    expect(unwrapTaintedText(ingested.envelope.text)).toBe('hello')
    expect(ingestPeerEnvelope(Uint8Array.of(0xff, 0xfe), { features: ['dm.v1'] })).toMatchObject({ ok: false, error: 'schema' })
    expect(peerSendCongested(1024 * 1024)).toBe(true)
    expect(peerSendCongested(0)).toBe(false)
  })

  it('zero-fills a cipher key on destroy', () => {
    const cipher = new CipherState(new Uint8Array(32).fill(9))
    const internal = (cipher as unknown as { key: Uint8Array | null }).key
    expect(internal).toBeInstanceOf(Uint8Array)
    cipher.destroy()
    expect(Array.from(internal!)).toEqual(Array(32).fill(0))
    expect((cipher as unknown as { key: Uint8Array | null }).key).toBeNull()
    expect(() => cipher.encryptWithAd(new Uint8Array(), Uint8Array.of(1))).toThrow(/poisoned/)
  })
})
