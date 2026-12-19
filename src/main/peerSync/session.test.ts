import { describe, expect, it } from 'vitest'
import {
  ADVERTISED_CAPS,
  BACKOFF_CAP_MS,
  HEARTBEAT_MS,
  MAX_FRAME_BYTES,
  MAX_HANDSHAKES_PER_MIN,
  MAX_UNAUTH_PER_IP,
  NONCE_LIMIT,
  REKEY_AGE_MS,
  REKEY_EVERY,
  PreAuthLimiter,
  addressCandidates,
  backoffMs,
  negotiateFeatures,
  peerWsAgentFor,
  sessionMaintenance,
  shouldBypassProxy,
  tieBreak
} from './session'

describe('peer session policy', () => {
  it('advertises dm.v1 and room.v1 and keeps the smaller initiator', () => {
    expect(ADVERTISED_CAPS).toEqual({ proto: 1, features: ['dm.v1', 'room.v1'] })
    expect(negotiateFeatures(['room.v1', 'bot.v1', 'dm.v1', 'dm.v1'])).toEqual(['room.v1', 'dm.v1'])
    expect(negotiateFeatures(['bot.v1'])).toEqual([])
    expect(negotiateFeatures(['room.v1', 'bot.v1'])).toEqual(['room.v1'])
    expect(tieBreak('AAAA', 'BBBB')).toBe('existing')
    expect(tieBreak('BBBB', 'AAAA')).toBe('incoming')
    expect(tieBreak('AAAA', 'AAAA')).toBe('existing')
    expect(HEARTBEAT_MS).toBe(30_000)
    expect(MAX_FRAME_BYTES).toBe(64 * 1024)
    expect(MAX_UNAUTH_PER_IP).toBe(4)
    expect(REKEY_EVERY).toBe(2 ** 20)
  })

  it('backs off from 1s to 60s and orders dial targets', () => {
    expect(backoffMs(0)).toBe(1_000)
    expect(backoffMs(1)).toBe(2_000)
    expect(backoffMs(2)).toBe(4_000)
    expect(backoffMs(16)).toBe(BACKOFF_CAP_MS)
    expect(addressCandidates({
      last: '10.0.0.2:19552',
      presence: ['10.0.0.2:19552', '192.168.1.4:19552'],
      invite: ['192.168.1.4:19552', '100.64.0.8:19552']
    })).toEqual(['10.0.0.2:19552', '192.168.1.4:19552', '100.64.0.8:19552'])
  })

  it('rekeys on the message boundary and rotates before nonce 2^32 or at 24h', () => {
    expect(sessionMaintenance({ sendCount: REKEY_EVERY, ageMs: 0 })).toBe('rekey-send')
    expect(sessionMaintenance({ sendCount: REKEY_EVERY - 1, ageMs: 0 })).toBe('ok')
    expect(sessionMaintenance({ sendCount: NONCE_LIMIT, ageMs: 0 })).toBe('rotate')
    expect(sessionMaintenance({ sendCount: 1, ageMs: REKEY_AGE_MS, timeRekeyed: false })).toBe('rekey-time')
    expect(sessionMaintenance({ sendCount: 1, ageMs: REKEY_AGE_MS, timeRekeyed: true })).toBe('ok')
  })

  it('rejects the 5th unauthenticated slot and the 21st handshake in a minute', () => {
    let now = 1_000
    const gate = new PreAuthLimiter(() => now)
    expect(gate.tryAcquire('::ffff:10.0.0.1')).toBe(true)
    expect(gate.tryAcquire('10.0.0.1')).toBe(true)
    expect(gate.tryAcquire('10.0.0.1')).toBe(true)
    expect(gate.tryAcquire('10.0.0.1')).toBe(true)
    expect(gate.tryAcquire('10.0.0.1')).toBe(false)
    gate.release('10.0.0.1')
    expect(gate.tryAcquire('10.0.0.1')).toBe(true)
    gate.release('10.0.0.1')
    gate.release('10.0.0.1')
    gate.release('10.0.0.1')
    gate.release('10.0.0.1')
    for (let i = 5; i < MAX_HANDSHAKES_PER_MIN; i += 1) {
      expect(gate.tryAcquire('10.0.0.1')).toBe(true)
      gate.release('10.0.0.1')
    }
    expect(gate.tryAcquire('10.0.0.1')).toBe(false)
    now += 60_001
    expect(gate.tryAcquire('10.0.0.1')).toBe(true)
  })

  it('bypasses the proxy for LAN, loopback, and Tailscale, and refuses a bad proxy on the public internet', () => {
    expect(shouldBypassProxy('127.0.0.1')).toBe(true)
    expect(shouldBypassProxy('::1')).toBe(true)
    expect(shouldBypassProxy('10.1.1.1')).toBe(true)
    expect(shouldBypassProxy('192.168.0.20')).toBe(true)
    expect(shouldBypassProxy('172.16.0.1')).toBe(true)
    expect(shouldBypassProxy('172.15.0.1')).toBe(false)
    expect(shouldBypassProxy('100.64.0.1')).toBe(true)
    expect(shouldBypassProxy('100.127.255.9')).toBe(true)
    expect(shouldBypassProxy('100.63.0.1')).toBe(false)
    expect(shouldBypassProxy('100.128.0.1')).toBe(false)
    expect(shouldBypassProxy('fd7a:115c:a1e0::1')).toBe(true)
    expect(shouldBypassProxy('fd7a:115c:a1e1::1')).toBe(false)
    expect(shouldBypassProxy('8.8.8.8')).toBe(false)
    expect(peerWsAgentFor('127.0.0.1', 'ftp://not-a-proxy')).toBeUndefined()
    expect(peerWsAgentFor('192.168.1.9', 'http://127.0.0.1:9')).toBeUndefined()
    expect(() => peerWsAgentFor('8.8.8.8', 'ftp://not-a-proxy')).toThrow()
  })
})
