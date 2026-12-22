import { describe, expect, it } from 'vitest'
import { bucketRelayIp, RELAY_MAX_PAYLOAD, relayReconnectDelayMs } from './limits'

describe('relay limit helpers', () => {
  it('uses 65580 as the default max payload', () => {
    expect(RELAY_MAX_PAYLOAD).toBe(65580)
  })

  it('buckets IPv6 by /64 and unwraps IPv4-mapped addresses', () => {
    expect(bucketRelayIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(bucketRelayIp('2001:db8::1')).toBe(bucketRelayIp('2001:db8::ffff'))
    expect(bucketRelayIp('2001:db8:0:0:aaaa::1')).toBe('2001:db8:0:0::/64')
    expect(bucketRelayIp('2001:db8:0:1::1')).not.toBe(bucketRelayIp('2001:db8:0:0::1'))
  })

  it('backs off exponentially and stays within the jitter bound', () => {
    expect(relayReconnectDelayMs(0, () => 0)).toBe(1000)
    expect(relayReconnectDelayMs(1, () => 0)).toBe(2000)
    expect(relayReconnectDelayMs(2, () => 0)).toBe(4000)
    expect(relayReconnectDelayMs(10, () => 0)).toBe(30_000)
    const jittered = relayReconnectDelayMs(0, () => 1)
    expect(jittered).toBeGreaterThanOrEqual(1000)
    expect(jittered).toBeLessThanOrEqual(1250)
  })
})
