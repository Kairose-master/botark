import type { Cookie, CookiesSetDetails } from 'electron'
import { isGoogleSigningCookie } from './googleFirstPartyAuth'

const cookieNamePattern = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/
const cookieValuePattern = /^[\x20-\x3a\x3c-\x7e]*$/

interface CookieInput {
  name: string
  value: string
  domain?: unknown
  path?: unknown
  secure?: unknown
  httpOnly?: unknown
  hostOnly?: unknown
  sameSite?: unknown
  expirationDate?: unknown
  expires?: unknown
  session?: unknown
}

export interface GoogleCookieImportOptions {
  targetOrigin: string
  cookieOrigins: readonly string[]
  allowedCurlOrigins?: readonly string[]
  invalidInputMessage: string
  wrongOriginMessage: string
  missingSigningCookieMessage: string
  invalidJsonMessage?: string
  authUserFromUrl?: (url: string) => string | undefined
  parseAuthUserHeader?: (value: string) => string | undefined
  cookieHostDefaults?: (name: string, defaultHost: string) => { host: string; hostOnly?: boolean } | undefined
  onError: (message: string) => Error
}

export function parseCookieHeader(header: string): CookieInput[] {
  return header.replace(/^Cookie:[ \t]*/i, '').split(';').flatMap((pair) => {
    const delimiter = pair.indexOf('=')
    if (delimiter < 1) return []
    const name = pair.slice(0, delimiter).trim()
    const rawValue = pair.slice(delimiter + 1).trim()
    const value = rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
      ? rawValue.slice(1, -1)
      : rawValue
    return [{ name, value }]
  })
}

export function splitCurlArguments(source: string): string[] {
  // DevTools wraps Windows arguments in ^" and uses ^ for metacharacters
  // and line continuations. Parse the copied text without invoking a shell.
  const isCmd = /\^["\r\n]/.test(source) || /^curl\.exe[ \t]+"/i.test(source)
  const command = isCmd
    ? source.replace(/\^(?:\r?\n|([^\r\n]))/g, (_match, char?: string) => char ?? '')
    : source.replace(/\\\r?\n/g, '')
  const parts = isCmd
    ? /"((?:[^"]|"")*)"|[^\s"]+/g
    : /\$'((?:[^'\\]|\\.)*)'|'([^']*)'|"((?:[^"\\]|\\.)*)"|(\\.)|(?:[^\s'"\\$]|\$(?!'))+/g

  const args: string[] = []
  let end = -1
  for (const match of command.matchAll(parts)) {
    const [text, escaped, singleQuoted, doubleQuoted, bareEscape] = match
    let value = text
    if (isCmd && escaped !== undefined) {
      value = escaped.replace(/""/g, '"').replace(/\\\\/g, '\\')
    } else if (!isCmd) {
      value = singleQuoted ?? doubleQuoted?.replace(/\\(["\\$])/g, '$1') ?? bareEscape?.slice(1) ?? text
      if (escaped !== undefined) {
        value = escaped.replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|([\\'nrt]))/gi, (_match, hex8?: string, hex16?: string, char?: string) => {
          const hex = hex16 ?? hex8
          if (hex) return String.fromCharCode(Number.parseInt(hex, 16))
          if (char === 'n') return '\n'
          if (char === 'r') return '\r'
          if (char === 't') return '\t'
          return char ?? ''
        })
      }
    }
    if (match.index === end) args[args.length - 1] += value
    else args.push(value)
    end = match.index + text.length
  }
  return args
}

function parseCurl(input: string, options: GoogleCookieImportOptions): { cookies: CookieInput[]; authUser?: string; host: string } {
  const args = splitCurlArguments(input).slice(1)
  const cookies: CookieInput[] = []
  let target = ''
  let authUser: string | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (/^https?:\/\//i.test(arg)) {
      target ||= arg
      continue
    }
    const equals = arg.indexOf('=')
    let option = equals < 0 ? arg : arg.slice(0, equals)
    let attachedValue: string | undefined
    if (!arg.startsWith('--') && arg.length > 2 && (arg.startsWith('-H') || arg.startsWith('-b'))) {
      option = arg.slice(0, 2)
      attachedValue = arg.slice(2)
    }
    const takesValue = /^(?:-H|--header|-b|--cookie|--url|-X|--request|-A|--user-agent|-e|--referer|-d|--data(?:-raw|-binary|-ascii|-urlencode)?)$/
    if (!takesValue.test(option)) continue
    const value = attachedValue ?? (equals < 0 ? args[++i] ?? '' : arg.slice(equals + 1))
    const isHeader = option === '-H' || option === '--header'
    if (option === '--url') target = value
    else if (option === '-b' || option === '--cookie' || (isHeader && /^Cookie:/i.test(value))) {
      cookies.push(...parseCookieHeader(value))
    } else if (isHeader && /^X-Goog-AuthUser:/i.test(value)) {
      authUser = options.parseAuthUserHeader?.(value.slice(value.indexOf(':') + 1).trim())
    }
  }

  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw options.onError(options.invalidInputMessage)
  }
  const allowed = options.allowedCurlOrigins ?? options.cookieOrigins
  if (!allowed.some((origin) => origin === url.origin)) {
    throw options.onError(options.wrongOriginMessage)
  }
  return {
    cookies,
    authUser: authUser ?? options.authUserFromUrl?.(url.href),
    host: url.hostname
  }
}

function parseCookieJson(input: string, options: GoogleCookieImportOptions): { cookies: CookieInput[]; hasMetadata: boolean } {
  let raw: unknown
  try {
    raw = JSON.parse(input)
  } catch {
    throw options.onError(options.invalidJsonMessage ?? 'Cookie JSON 格式无效。')
  }
  if (Array.isArray(raw)) {
    const cookies = raw.filter((cookie): cookie is CookieInput =>
      Boolean(cookie && typeof cookie === 'object' && typeof cookie.name === 'string' && typeof cookie.value === 'string')
    )
    return { cookies, hasMetadata: true }
  }
  if (!raw || typeof raw !== 'object') throw options.onError(options.invalidInputMessage)
  if ('cookieHeader' in raw && typeof raw.cookieHeader === 'string') {
    return { cookies: parseCookieHeader(raw.cookieHeader), hasMetadata: false }
  }
  if ('cookies' in raw && Array.isArray(raw.cookies)) {
    const cookies = raw.cookies.filter((cookie): cookie is CookieInput =>
      Boolean(cookie && typeof cookie === 'object' && typeof cookie.name === 'string' && typeof cookie.value === 'string')
    )
    return { cookies, hasMetadata: true }
  }
  const cookies = Object.entries(raw).flatMap(([name, value]) =>
    typeof value === 'string' ? [{ name, value }] : []
  )
  return { cookies, hasMetadata: false }
}

function parseTabularCookies(input: string): { cookies: CookieInput[]; hasMetadata: boolean } | undefined {
  if (!input.includes('\t')) return undefined
  const out: CookieInput[] = []
  for (const rawLine of input.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    if (/^#HttpOnly_/i.test(line)) {
      line = line.slice('#HttpOnly_'.length)
    } else if (line.startsWith('#')) {
      continue
    }
    const fields = line.split('\t').map((f) => f.trim())
    if (fields.length >= 7 && fields[5] && fields[6] !== undefined && /^(?:TRUE|FALSE)$/i.test(fields[1]!)) {
      // Netscape cookies.txt: domain, includeSubdomains, path, secure, expires, name, value
      const expires = Number(fields[4])
      out.push({
        domain: fields[0],
        path: fields[2] || '/',
        secure: /^TRUE$/i.test(fields[3]!),
        name: fields[5]!,
        value: fields[6]!,
        ...(expires > 0 ? { expirationDate: expires } : { session: true })
      })
      continue
    }
    if (fields.length >= 3 && fields[0] && !/^name$/i.test(fields[0]!)) {
      // DevTools Application -> Cookies table copy: Name, Value, Domain, Path, Expires / Max-Age, ...
      const domain = fields[2]!
      const expiryRaw = fields[4] ?? ''
      const httpOnly = /^(?:✓|true)$/i.test(fields[6] ?? '') ? true : undefined
      const secure = /^(?:✓|true)$/i.test(fields[7] ?? '') ? true : undefined
      const sameSiteRaw = (fields[8] ?? '').toLowerCase()
      out.push({
        name: fields[0]!,
        value: fields[1] ?? '',
        domain,
        hostOnly: domain ? !domain.startsWith('.') : undefined,
        path: fields[3] && fields[3].startsWith('/') ? fields[3] : '/',
        httpOnly,
        secure,
        ...(sameSiteRaw ? { sameSite: sameSiteRaw } : {}),
        ...(!expiryRaw || /^session$/i.test(expiryRaw)
          ? { session: true }
          : /^\d+(?:\.\d+)?$/.test(expiryRaw)
            ? { expirationDate: Number(expiryRaw) }
            : { expires: expiryRaw })
      })
    }
  }
  return out.length > 0 ? { cookies: out, hasMetadata: true } : undefined
}

export function googleCookieIdentity(cookie: CookiesSetDetails): string {
  return JSON.stringify([cookie.domain ?? new URL(cookie.url).hostname, cookie.path, cookie.name])
}

function parseRequestHeadersBlock(
  input: string,
  options: GoogleCookieImportOptions
): { cookies: CookieInput[]; authUser?: string } | undefined {
  if (!input.includes('\n')) return undefined
  const cookies: CookieInput[] = []
  let authUser: string | undefined
  for (const line of input.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9-]+):[ \t]*(.*)$/.exec(line.trim())
    if (!match) continue
    const name = match[1]!.toLowerCase()
    const value = match[2]!.trim()
    if (name === 'cookie') cookies.push(...parseCookieHeader(value))
    else if (name === 'x-goog-authuser') authUser = options.parseAuthUserHeader?.(value)
  }
  return cookies.length > 0 ? { cookies, authUser } : undefined
}

function normalizeExportedExpiry(cookie: CookieInput): number | undefined {
  if (cookie.session === true) return undefined
  const raw = cookie.expirationDate ?? cookie.expires
  if (typeof raw === 'number') {
    return Math.floor(raw > 1e11 ? raw / 1000 : raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000)
  }
  return undefined
}

const HOST_SPECIFIC_GOOGLE_COOKIES = new Set(['OSID', '__Secure-OSID', 'LSID', '__Host-1PLSID', '__Host-3PLSID', '__Host-GAPS'])

export function isGoogleCookieDomainForOrigins(host: string, cookieOrigins: readonly string[]): boolean {
  return (host === 'google.com' || host.endsWith('.google.com')) &&
    cookieOrigins.some((origin) => {
      const cookieHost = new URL(origin).hostname
      return cookieHost === host || cookieHost.endsWith('.' + host)
    })
}

export function parseGoogleCookieCredentials(
  rawInput: string,
  options: GoogleCookieImportOptions,
  now = Date.now() / 1000
): { cookies: CookiesSetDetails[]; authUser?: string } {
  const input = rawInput.trim()
  if (!input) throw options.onError(options.invalidInputMessage)

  const defaultHost = new URL(options.targetOrigin).hostname
  const curl = /^curl(?:\.exe)?\s/i.test(input) ? parseCurl(input, options) : undefined
  const json = !curl && (input.startsWith('[') || input.startsWith('{')) ? parseCookieJson(input, options) : undefined
  const tabular = !curl && !json ? parseTabularCookies(input) : undefined
  const headerBlock = !curl && !json && !tabular ? parseRequestHeadersBlock(input, options) : undefined
  const parsed = curl?.cookies ?? json?.cookies ?? tabular?.cookies ?? headerBlock?.cookies ?? parseCookieHeader(input)
  const hasMetadata = Boolean(json?.hasMetadata || tabular?.hasMetadata)
  const cookies = new Map<string, CookiesSetDetails>()

  for (const cookie of parsed) {
    if (!cookieNamePattern.test(cookie.name) || !cookieValuePattern.test(cookie.value)) continue
    if (cookie.domain !== undefined && typeof cookie.domain !== 'string') continue
    const domain = cookie.domain?.trim().toLowerCase()
    const hostPrefix = cookie.name.startsWith('__Host-')
    const hostDefault = options.cookieHostDefaults?.(cookie.name, curl?.host ?? defaultHost)
    const bareDomain = domain?.replace(/^\./, '')
    const applyHostDefault = domain === undefined || (
      HOST_SPECIFIC_GOOGLE_COOKIES.has(cookie.name) &&
      cookie.hostOnly !== true &&
      (!bareDomain || bareDomain === 'google.com' || bareDomain === defaultHost)
    )
    const resolvedDomain = applyHostDefault && hostDefault ? undefined : domain
    const host = resolvedDomain?.replace(/^\./, '') ??
      (applyHostDefault ? hostDefault?.host : undefined) ??
      (hostPrefix ? curl?.host ?? (cookie.name === '__Host-GAPS' ? 'accounts.google.com' : defaultHost) : 'google.com')
    if (!isGoogleCookieDomainForOrigins(host, options.cookieOrigins)) continue
    // Bare `google.com` without explicit hostOnly=true is the shared `.google.com` session cookie,
    // never an apex host-only cookie that `gemini.google.com` / `antigravity.google.com` cannot receive.
    const hostOnly = hostPrefix || cookie.hostOnly === true || (applyHostDefault && hostDefault?.hostOnly === true) ||
      (resolvedDomain !== undefined && resolvedDomain !== 'google.com' && !resolvedDomain.startsWith('.') && cookie.hostOnly !== false)
    const path = !hostPrefix && typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/'
    const expirationDate = hasMetadata ? normalizeExportedExpiry(cookie) : Math.floor(now) + 30 * 86400
    if (expirationDate !== undefined && (!Number.isFinite(expirationDate) || expirationDate <= now)) continue

    const rawSameSite = typeof cookie.sameSite === 'string' ? cookie.sameSite.toLowerCase() : undefined
    const sameSite = rawSameSite === 'none' || rawSameSite === 'no_restriction' || (!hasMetadata && rawSameSite === undefined)
      ? 'no_restriction'
      : rawSameSite === 'strict' || rawSameSite === 'unspecified' ? rawSameSite
        : 'lax'
    const normalizedDomain = hostOnly ? undefined : '.' + host
    const signingCookie = isGoogleSigningCookie(cookie.name)
    const url = new URL('https://' + host)
    url.pathname = path
    const details = {
      url: url.href,
      domain: normalizedDomain,
      name: cookie.name,
      value: cookie.value,
      path,
      secure: hostPrefix || cookie.name.startsWith('__Secure-') || sameSite === 'no_restriction' || cookie.secure !== false,
      httpOnly: signingCookie ? false : cookie.httpOnly !== false,
      sameSite,
      expirationDate
    } satisfies CookiesSetDetails
    const key = googleCookieIdentity(details)
    if (hasMetadata || !cookies.get(key)?.value) cookies.set(key, details)
  }

  const usable = [...cookies.values()]
  if (!usable.some((cookie) => cookie.name && cookie.value && isGoogleSigningCookie(cookie.name))) {
    throw options.onError(options.missingSigningCookieMessage)
  }
  return { cookies: usable, authUser: curl?.authUser ?? headerBlock?.authUser }
}

export function toStoredGoogleCookieDetails(cookie: Cookie & { domain: string }): CookiesSetDetails {
  const host = cookie.domain.replace(/^\./, '')
  const path = cookie.path || '/'
  const url = new URL('https://' + host)
  url.pathname = path
  return {
    url: url.href,
    domain: (cookie.hostOnly ?? !cookie.domain.startsWith('.')) ? undefined : cookie.domain,
    path,
    name: cookie.name,
    value: cookie.value,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expirationDate: cookie.expirationDate
  }
}
