import { describe, expect, it } from 'vitest'
import { redialDelayMs } from './service'

describe('PeerSync redial delay', () => {
  it('retries a disconnected peer within two seconds', () => {
    expect(redialDelayMs(0, false)).toBe(40)
    expect(redialDelayMs(1_000, false)).toBe(2_000)
  })

  it('probes for a direct link at once, then backs off to five minutes while the relay works', () => {
    expect(redialDelayMs(0, true)).toBe(40)
    expect([1, 2, 3].map((attempt) => redialDelayMs(attempt, true))).toEqual([2_000, 4_000, 8_000])
    expect(redialDelayMs(20, true)).toBe(300_000)
    expect(redialDelayMs(5_000, true)).toBe(300_000)
  })
})
