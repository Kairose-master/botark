/**
 * Invite strike rule.
 *
 * A failure counts only after `msg1` decrypts and the token inside it does
 * not match. Unauthenticated garbage must not burn the invite. Five counted
 * failures drop it. Per-IP rate limit and the concurrent handshake cap are
 * separate and never increment the strike counter.
 */
import { IP_ATTEMPT_LIMIT, IP_ATTEMPT_WINDOW_MS, MAX_CONCURRENT_HANDSHAKES, STRIKE_LIMIT } from './limits'

export class InviteStrikes {
  failures = 0

  /** Decrypted msg1 whose token failed `safeEqual`. Returns true when the invite must be dropped. */
  noteBadToken(): boolean {
    this.failures += 1
    return this.failures >= STRIKE_LIMIT
  }

  /** Ciphertext that did not decrypt. Does not count. */
  noteUnauthenticated(): void {
    /* intentionally empty */
  }
}

const MAX_TRACKED_IPS = 1024

export class HandshakeAdmission {
  private active = 0
  /** Bumped by `reset()` so a release from a stopped listener cannot free a newer slot. */
  private epoch = 0
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limit = IP_ATTEMPT_LIMIT,
    private readonly windowMs = IP_ATTEMPT_WINDOW_MS,
    private readonly cap = MAX_CONCURRENT_HANDSHAKES
  ) {}

  /**
   * Reserve a handshake slot. `null` means the IP is over its rate limit or
   * the process is at the concurrent cap. Neither case is a strike.
   * The returned function is idempotent and a no-op after `reset()`.
   */
  tryAdmit(ip: string): (() => void) | null {
    const now = this.now()
    this.prune(now)
    const recent = this.hits.get(ip) ?? []
    if (recent.length >= this.limit) return null
    if (this.active >= this.cap) return null
    recent.push(now)
    this.hits.delete(ip)
    this.hits.set(ip, recent)
    this.active += 1
    const epoch = this.epoch
    let released = false
    return () => {
      if (released || epoch !== this.epoch) return
      released = true
      if (this.active > 0) this.active -= 1
    }
  }

  /** Count one attempt against the IP rate limit without reserving a handshake slot. */
  tryCharge(ip: string): boolean {
    const release = this.tryAdmit(ip)
    release?.()
    return release !== null
  }

  /** Drop idle IP buckets and forget the oldest ones past the cap. */
  private prune(now: number): void {
    for (const [ip, stamps] of this.hits) {
      const recent = stamps.filter((at) => now - at < this.windowMs)
      if (recent.length === 0) this.hits.delete(ip)
      else this.hits.set(ip, recent)
    }
    while (this.hits.size > MAX_TRACKED_IPS) {
      const oldest = this.hits.keys().next().value
      if (oldest === undefined) break
      this.hits.delete(oldest)
    }
  }

  /** Clear in-flight slots and IP history. In-flight releases from the previous epoch do nothing. */
  reset(): void {
    this.epoch += 1
    this.active = 0
    this.hits.clear()
  }

  get inFlight(): number {
    return this.active
  }

  get trackedIps(): number {
    return this.hits.size
  }
}
