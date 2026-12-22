export const NOTIFICATIONS_CHANNEL = 'botark:notifications'
export const NOTIFICATIONS_CLICK_CHANNEL = 'botark:notifications:click'
export const NOTIFICATIONS_STATE_CHANGED_CHANNEL = 'botark:notifications:state-changed'

export const NOTIFICATION_CATEGORIES = ['approvals', 'replies', 'rooms'] as const

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number]
export type NotificationKind = 'approval' | 'reply' | 'room-final' | 'room-error' | 'schedule' | 'watch' | 'test'

export type NotificationSendReason =
  | 'disabled'
  | 'category-disabled'
  | 'unsupported'
  | 'duplicate'
  | 'rate-limited'
  | 'empty'
  | 'error'

export interface NotificationPreferences {
  version: 1
  enabled: boolean
  categories: Record<NotificationCategory, boolean>
}

export interface NotificationState {
  supported: boolean
  enabled: boolean
  categories: Record<NotificationCategory, boolean>
}

export interface DesktopNotificationPayload {
  /** Stable per-item dedupe key, e.g. `reply:<botId>:<messageId>` or `approval:<id>`. */
  key: string
  category: NotificationCategory
  title: string
  body: string
  kind?: NotificationKind
  botId?: string
  roomId?: string
  decisionId?: string
}

export interface DesktopNotificationClick {
  kind?: NotificationKind
  botId?: string
  roomId?: string
  decisionId?: string
}

export interface NotificationSendResult {
  shown: boolean
  reason?: NotificationSendReason
}

export interface NotificationsView {
  state: NotificationState
  sendResult?: NotificationSendResult
  badgeCount?: number
}

export type NotificationsRequest =
  | { op: 'getState' }
  | { op: 'setEnabled'; enabled: boolean }
  | { op: 'setCategory'; category: NotificationCategory; enabled: boolean }
  | { op: 'send'; payload: DesktopNotificationPayload }
  | { op: 'test'; title: string; body: string }
  | { op: 'setBadgeCount'; count: number }

export interface NotificationsBridge {
  request(request: NotificationsRequest): Promise<NotificationsView>
  onClick(listener: (payload: DesktopNotificationClick) => void): () => void
  onStateChanged?(listener: (state: NotificationState) => void): () => void
}

export const NOTIFICATION_TITLE_MAX = 200
export const NOTIFICATION_BODY_MAX = 500
export const NOTIFICATION_KEY_MAX = 512
export const NOTIFICATION_ID_MAX = 512
export const NOTIFICATION_RATE_LIMIT_WINDOW_MS = 5_000
export const NOTIFICATION_RATE_LIMIT_MAX = 10
export const NOTIFICATION_BADGE_MAX = 9_999

export function defaultNotificationPreferences(): NotificationPreferences {
  return {
    version: 1,
    enabled: true,
    categories: {
      approvals: true,
      replies: true,
      rooms: true
    }
  }
}

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && (NOTIFICATION_CATEGORIES as readonly string[]).includes(value)
}

export function isNotificationKind(value: unknown): value is NotificationKind {
  return (
    value === 'approval' ||
    value === 'reply' ||
    value === 'room-final' ||
    value === 'room-error' ||
    value === 'schedule' ||
    value === 'watch' ||
    value === 'test'
  )
}

export function normalizeNotificationPreferences(raw: unknown): NotificationPreferences {
  const base = defaultNotificationPreferences()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const record = raw as Record<string, unknown>
  const rawCategories =
    record['categories'] && typeof record['categories'] === 'object' && !Array.isArray(record['categories'])
      ? (record['categories'] as Record<string, unknown>)
      : undefined
  return {
    version: 1,
    enabled: typeof record['enabled'] === 'boolean' ? record['enabled'] : base.enabled,
    categories: {
      approvals:
        typeof rawCategories?.['approvals'] === 'boolean' ? rawCategories['approvals'] : base.categories.approvals,
      replies: typeof rawCategories?.['replies'] === 'boolean' ? rawCategories['replies'] : base.categories.replies,
      rooms: typeof rawCategories?.['rooms'] === 'boolean' ? rawCategories['rooms'] : base.categories.rooms
    }
  }
}

// Cc/Cf/Zl/Zp + U+FFFD cover C0/C1 controls, bidi overrides, zero-width
// format characters, line/paragraph separators, and replacement chars.
const FORBIDDEN_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/gu
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

const URL_RE = /\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/giu
const DATA_URI_RE = /\bdata:[\w.+/-]*(?:;[\w.+-]+=[\w.+-]+)*;base64,[a-z\d+/=_-]+/giu
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?)}\],，。；：！？、]+$/u
const SECRET_KEY_SOURCE =
  '(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?(?:token|id|key)|auth(?:[_-]?token|[_-]?key|orization)?|cookie|bearer|private[_-]?key|client[_-]?secret|otp|passcode|passkey|cvv|cvc|card[_-]?number)'
// Match existing `[REDACTED]`/bracketed values whole, and consume `]` inside an
// unquoted value (`abc]def`) without eating a closing delimiter (`[token=abc]`).
const JSON_SECRET_VALUE_SOURCE = String.raw`"[^"]*"|'[^']*'|\[[^\]\r\n]*\]|[^,\s}\]]+(?:\]+[^,\s}\]]+)*`
const KEY_VALUE_SECRET_SOURCE = String.raw`"[^"]*"|'[^']*'|\[[^\]\r\n]*\]|[^\s,;&}\]]+(?:\]+[^\s,;&}\]]+)*`
const JSON_DOUBLE_KEY_SECRET_RE = new RegExp(`("${SECRET_KEY_SOURCE}"\\s*:\\s*)(${JSON_SECRET_VALUE_SOURCE})`, 'gi')
const JSON_SINGLE_KEY_SECRET_RE = new RegExp(`('${SECRET_KEY_SOURCE}'\\s*:\\s*)(${JSON_SECRET_VALUE_SOURCE})`, 'gi')
const KEY_VALUE_SECRET_RE = new RegExp(`(\\b${SECRET_KEY_SOURCE}\\b\\s*[:=]\\s*)(${KEY_VALUE_SECRET_SOURCE})`, 'gi')

const PREFIX_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(Bearer)\s+(?:\[REDACTED\]|[^\s,;)\]"']+(?:\]+[^\s,;)\]"']+)*)/gi,
  /\b(Basic)\s+[A-Za-z0-9+/=]{12,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:sk|pk|rk|ak|xox[baprs]|gh[pousr]|github_pat|glpat|hf|npm|pypi|whsec|pat|dop)[-_][A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:API_KEY|SECRET_KEY|SECRET|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|TOKEN)_[A-Za-z0-9_-]{4,}\b/gi
]

const STANDALONE_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?=[A-Za-z0-9_-]{16,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]+\b/g,
  /\b(?:\d[ -]*?){13,19}\b/g
]

function normalizeNotificationWhitespace(value: string): string {
  return value
    .replace(LONE_SURROGATE_RE, ' ')
    .replace(FORBIDDEN_UNICODE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function sanitizeNotificationUrlToken(token: string): string {
  const trailing = TRAILING_URL_PUNCTUATION_RE.exec(token)?.[0] ?? ''
  const raw = trailing ? token.slice(0, -trailing.length) : token
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.username = ''
      parsed.password = ''
      parsed.search = ''
      parsed.hash = ''
      return `${parsed.toString()}${trailing}`
    }
    return `[redacted url]${trailing}`
  } catch {
    const stripped = raw
      .replace(/^([a-z][a-z\d+.-]*:\/\/)[^/@\s]+@/i, '$1')
      .replace(/[?#][\s\S]*$/, '')
    const safe = /^[a-z][a-z\d+.-]*:\/\//i.test(stripped) ? stripped : '[redacted url]'
    return `${safe}${trailing}`
  }
}

function redactNotificationUrls(text: string): string {
  return text
    .replace(DATA_URI_RE, '[inline data]')
    .replace(URL_RE, (token) => sanitizeNotificationUrlToken(token))
}

function redactNotificationPaths(text: string): string {
  return text
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\/(?:Users|home|root|var|tmp|private|etc|opt|mnt|Volumes|Library)\/)[^"']*\1/g, '$1[local path]$1')
    .replace(/\b[A-Za-z]:[\\/][^\s<>"'`|)\]},;]+/g, '[local path]')
    .replace(/\\\\[A-Za-z0-9._-]+\\[^\s<>"'`|)\]},;]+/g, '[local path]')
    .replace(/(?<![\w:/])\/(?:Users|home|root|var|tmp|private|etc|opt|mnt|Volumes|Library)(?:\/[^\s<>"'`|)\]},;]*)?/g, '[local path]')
}

function redactKeyValueSecret(_match: string, prefix: string, value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return `${prefix}"[REDACTED]"`
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return `${prefix}'[REDACTED]'`
  return `${prefix}[REDACTED]`
}

function redactNotificationSecrets(text: string): string {
  let redacted = text
  for (const pattern of PREFIX_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (...args: unknown[]) => {
      const scheme = typeof args[1] === 'string' ? args[1] : undefined
      return scheme ? `${scheme} [REDACTED]` : '[REDACTED]'
    })
  }
  redacted = redacted.replace(JSON_DOUBLE_KEY_SECRET_RE, redactKeyValueSecret)
  redacted = redacted.replace(JSON_SINGLE_KEY_SECRET_RE, redactKeyValueSecret)
  redacted = redacted.replace(KEY_VALUE_SECRET_RE, redactKeyValueSecret)
  for (const pattern of STANDALONE_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]')
  }
  return redacted
}

/**
 * Lock-screen-safe notification text: strips bidi/zero-width/control
 * characters, redacts secrets, strips URL userinfo/query/fragments, and
 * replaces local absolute paths. Never send raw model/user text to the OS
 * without going through this helper.
 */
export function redactNotificationText(value: unknown): string {
  if (typeof value !== 'string') return ''
  let text = normalizeNotificationWhitespace(value)
  if (!text) return ''
  text = redactNotificationUrls(text)
  text = redactNotificationPaths(text)
  text = redactNotificationSecrets(text)
  // Redacting a glued secret (`sk-…/Users/alice`) can expose a leading `/` to the path pass.
  text = redactNotificationPaths(text)
  return normalizeNotificationWhitespace(text)
}

function truncateNotificationText(value: string, maxChars: number): string {
  if (!value || maxChars <= 0) return ''
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('').trimEnd()}…`
}

/** Collapse/redact notification display text and truncate by Unicode code points. */
export function sanitizeNotificationText(value: unknown, maxChars: number): string {
  return truncateNotificationText(redactNotificationText(value), maxChars)
}

/** Stable keys/ids are not display text: normalise Unicode but preserve UUIDs/hashes. */
export function sanitizeNotificationIdentifier(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  return truncateNotificationText(normalizeNotificationWhitespace(value), maxChars)
}

function sanitizeId(value: unknown): string | undefined {
  const clean = sanitizeNotificationIdentifier(value, NOTIFICATION_ID_MAX)
  return clean || undefined
}

export function sanitizeNotificationPayload(raw: unknown): DesktopNotificationPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!isNotificationCategory(record['category'])) return null
  const key = sanitizeNotificationIdentifier(record['key'], NOTIFICATION_KEY_MAX)
  const title = sanitizeNotificationText(record['title'], NOTIFICATION_TITLE_MAX)
  const body = sanitizeNotificationText(record['body'], NOTIFICATION_BODY_MAX)
  if (!key || (!title && !body)) return null
  const kind = isNotificationKind(record['kind']) ? record['kind'] : undefined
  const botId = sanitizeId(record['botId'])
  const roomId = sanitizeId(record['roomId'])
  const decisionId = sanitizeId(record['decisionId'])
  return {
    key,
    category: record['category'],
    title,
    body,
    ...(kind ? { kind } : {}),
    ...(botId ? { botId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(decisionId ? { decisionId } : {})
  }
}

export function sanitizeNotificationClick(raw: unknown): DesktopNotificationClick | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const kind = isNotificationKind(record['kind']) ? record['kind'] : undefined
  const botId = sanitizeId(record['botId'])
  const roomId = sanitizeId(record['roomId'])
  const decisionId = sanitizeId(record['decisionId'])
  if (!kind && !botId && !roomId && !decisionId) return undefined
  return {
    ...(kind ? { kind } : {}),
    ...(botId ? { botId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(decisionId ? { decisionId } : {})
  }
}

export interface BoundedKeySet {
  readonly size: number
  has(key: string): boolean
  add(key: string): void
  delete(key: string): void
  clear(): void
}

/** Insertion-ordered bounded set; re-adding refreshes recency. */
export function createBoundedKeySet(limit = 512): BoundedKeySet {
  const max = Math.max(1, Math.trunc(limit))
  const keys = new Set<string>()
  return {
    get size() {
      return keys.size
    },
    has(key) {
      return keys.has(key)
    },
    add(key) {
      if (keys.has(key)) keys.delete(key)
      keys.add(key)
      while (keys.size > max) {
        const oldest = keys.values().next().value
        if (oldest === undefined) break
        keys.delete(oldest)
      }
    },
    delete(key) {
      keys.delete(key)
    },
    clear() {
      keys.clear()
    }
  }
}
