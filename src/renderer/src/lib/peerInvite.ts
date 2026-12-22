/** Renderer-side invite hints. The main process stays the only validator of a token. */
const INVITE_PREFIX = 'botark://peer-invite?'
/** Same byte cap as `INVITE_TOKEN_MAX_BYTES` in the main process. */
const INVITE_MAX_LENGTH = 2048

/**
 * Return `text` as an invite token when the whole text is one unexpired invite,
 * or null. An invite embedded in other text is ignored on purpose.
 */
export function findPeerInvite(text: string, now = Date.now(), ownToken?: string | null): string | null {
  const token = text.trim()
  if (token.length > INVITE_MAX_LENGTH || !token.startsWith(INVITE_PREFIX) || /\s/.test(token)) return null
  if (token === ownToken) return null
  const expiry = new URLSearchParams(token.slice(INVITE_PREFIX.length)).getAll('exp')
  if (expiry.length !== 1 || !/^[1-9]\d{0,15}$/.test(expiry[0]!)) return null
  return Number(expiry[0]) > now ? token : null
}

/** Whole seconds left, rounded up so the invite reads 0:00 only once it has expired. */
export function inviteSecondsLeft(expiresAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

/** `m:ss` countdown. */
export function formatInviteCountdown(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
