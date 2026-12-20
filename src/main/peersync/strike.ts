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

export class HandshakeAdmission {
  private active = 0
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limit = IP_ATTEMPT_LIMIT,
    private readonly windowMs = IP_ATTEMPT_WINDOW_MS,
    private readonly cap = MAX_CONCURRENT_HANDSHAKES
  ) {}

  /**
   * Reserve a handshake slot. False means the IP is over its rate limit or
   * the process is at the concurrent cap. Neither case is a strike.
   */
  tryAdmit(ip: string): boolean {
    const now = this.now()
    const recent = (this.hits.get(ip) ?? []).filter((at) => now - at < this.windowMs)
    if (recent.length >= this.limit) {
      this.hits.set(ip, recent)
      return false
    }
    if (this.active >= this.cap) {
      this.hits.set(ip, recent)
      return false
    }
    recent.push(now)
    this.hits.set(ip, recent)
    this.active += 1
    return true
  }

  release(): void {
    if (this.active > 0) this.active -= 1
  }

  get inFlight(): number {
    return this.active
  }
}
