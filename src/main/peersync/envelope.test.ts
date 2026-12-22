import { describe, expect, it } from 'vitest'
import { decodeFrame, encodeFrame, negotiateHello, LOCAL_HELLO } from './envelope'

describe('peer envelopes', () => {
  it('rejects an unknown type instead of turning it into a room', () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, type: 'room.create', title: 'nope' }))
    expect(() => decodeFrame(bytes)).toThrow('unsupported message type')
  })

  it('rejects invalid UTF-8', () => {
    expect(() => decodeFrame(Uint8Array.of(0xff, 0xfe))).toThrow(/UTF-8/)
  })

  it('intersects hello capabilities and version ranges', () => {
    expect(LOCAL_HELLO.caps).toEqual(['dm.v1', 'room.v1', 'bot.v1', 'relay.v1'])
    expect(negotiateHello(LOCAL_HELLO, { caps: ['dm.v1'], minVersion: 1, maxVersion: 1 })).toEqual({
      caps: ['dm.v1'],
      version: 1
    })
    expect(negotiateHello(LOCAL_HELLO, { caps: ['dm.v1', 'room.v1', 'relay.v1'], minVersion: 1, maxVersion: 1 })).toEqual({
      caps: ['dm.v1', 'room.v1', 'relay.v1'],
      version: 1
    })
    expect(negotiateHello(LOCAL_HELLO, { caps: ['dm.v1', 'room.v1', 'bot.v1'], minVersion: 1, maxVersion: 1 })).toEqual({
      caps: ['dm.v1', 'room.v1', 'bot.v1'],
      version: 1
    })
    expect(negotiateHello(LOCAL_HELLO, { caps: ['dm.v1', 'room.v1', 'bot.v1', 'relay.v1'], minVersion: 1, maxVersion: 1 })).toEqual({
      caps: ['dm.v1', 'room.v1', 'bot.v1', 'relay.v1'],
      version: 1
    })
    expect(() => negotiateHello({ caps: ['dm.v1'], minVersion: 1, maxVersion: 1 }, { caps: ['room.v1'], minVersion: 1, maxVersion: 1 })).toThrow(/capability/)
    expect(() => negotiateHello(LOCAL_HELLO, { caps: ['dm.v1'], minVersion: 2, maxVersion: 3 })).toThrow(/capability/)
  })

  it('round-trips a DM and an ack', () => {
    const dm = decodeFrame(encodeFrame({ v: 1, type: 'dm', id: 'abcdefgh', from: 'peer-from-value', body: 'hello' }))
    expect(dm).toEqual({ v: 1, type: 'dm', id: 'abcdefgh', from: 'peer-from-value', body: 'hello' })
    expect(decodeFrame(encodeFrame({ v: 1, type: 'ack', id: 'abcdefgh' }))).toEqual({ v: 1, type: 'ack', id: 'abcdefgh' })
  })
})
