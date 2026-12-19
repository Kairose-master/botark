export interface MediaIdentityPart {
  path: string
  name?: string
  imageId?: string
}

const SIGNATURE_PARAMS = new Set([
  'sig',
  'signature',
  'expires',
  'exp',
  'policy',
  'key-pair-id',
  'awsaccesskeyid',
  'googleaccessid',
  'ossaccesskeyid',
  'security-token',
  'x-signature',
  'x-expires',
  'x-token',
  'auth_key',
  'authkey',
  'hdnts',
  'hdnea',
  'q-sign-algorithm',
  'q-ak',
  'q-sign-time',
  'q-key-time',
  'q-header-list',
  'q-url-param-list',
  'q-signature'
])

const SIGNATURE_PARAM_PREFIXES = ['x-amz-', 'x-goog-', 'x-oss-', 'x-cos-', 'x-obs-']

// Stripped only alongside a signature so unsigned URLs keyed by `token` or similar params stay distinct.
const SIGNED_COMPANION_PARAMS = new Set([
  'sv', 'ss', 'srt', 'sp', 'st', 'se', 'spr', 'sip', 'si', 'sr',
  'skoid', 'sktid', 'skt', 'ske', 'sks', 'skv', 'saoid', 'suoid', 'scid', 'ses',
  'rscc', 'rscd', 'rsce', 'rscl', 'rsct',
  'token', 'sign', 'timestamp', 'nonce',
  'response-content-disposition', 'response-content-type', 'response-cache-control',
  'response-content-encoding', 'response-content-language', 'response-expires'
])

function isSignatureParam(lowerKey: string): boolean {
  return SIGNATURE_PARAMS.has(lowerKey) || SIGNATURE_PARAM_PREFIXES.some((prefix) => lowerKey.startsWith(prefix))
}

export function stripUrlSignatureParams(raw: string): string {
  if (!/^https?:\/\//i.test(raw) || !raw.includes('?')) return raw
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  const keys = [...url.searchParams.keys()]
  if (!keys.some((key) => isSignatureParam(key.toLowerCase()))) return raw
  let stripped = false
  for (const key of keys) {
    const lower = key.toLowerCase()
    if (isSignatureParam(lower) || SIGNED_COMPANION_PARAMS.has(lower)) {
      url.searchParams.delete(key)
      stripped = true
    }
  }
  if (!stripped) return raw
  url.searchParams.sort()
  return url.toString()
}

function decodePathSafely(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function normalizeWorkspaceMediaPath(raw: string): string {
  const noFileScheme = raw.replace(/^file:\/\//i, '')
  const strippedFs = noFileScheme.replace(/^\/?fs\/raw\//i, '')
  const wsIdx = strippedFs.search(/(?:^|\/)workspace\//i)
  if (wsIdx >= 0) {
    return strippedFs.slice(wsIdx).replace(/^\/+/, '')
  }
  return strippedFs.replace(/^\/+/, '')
}

export function isMuseFsRawHttpUrl(raw: string): boolean {
  return /^https?:\/\/(?:[^/]*\.)?muse\.ai\/fs\/raw\//i.test(raw.trim())
}

/**
 * Canonical media identity across streaming tool results, final attachments, and
 * inline Markdown (`workspace/a.png`, `/home/muse/workspace/a.png`,
 * `/fs/raw/workspace/a.png`, `https://muse.ai/fs/raw/workspace/a.png?sig=…`).
 */
export function canonicalMediaPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(',')
    if (comma < 0) return trimmed
    return `${trimmed.slice(0, comma).toLowerCase()},${trimmed.slice(comma + 1).replace(/\s+/g, '')}`
  }
  const unsigned = stripUrlSignatureParams(trimmed)
  if (/^https?:\/\//i.test(unsigned)) {
    if (isMuseFsRawHttpUrl(unsigned)) {
      try {
        const url = new URL(unsigned)
        return normalizeWorkspaceMediaPath(decodePathSafely(url.pathname))
      } catch {
        return unsigned
      }
    }
    return unsigned
  }
  return normalizeWorkspaceMediaPath(unsigned)
}

/** Prefer a durable workspace path over a signed `muse.ai/fs/raw/` URL for the same file. */
export function preferredMediaPath(current: string, incoming: string): string {
  const cur = current.trim()
  const next = incoming.trim()
  if (!next) return current
  const curIsData = /^data:/i.test(cur)
  const nextIsData = /^data:/i.test(next)
  if (curIsData !== nextIsData) return curIsData ? current : incoming
  const curIsHttp = /^https?:\/\//i.test(cur)
  const nextIsHttp = /^https?:\/\//i.test(next)
  const curCanonical = canonicalMediaPath(cur)
  const nextCanonical = canonicalMediaPath(next)
  if (!curIsHttp && isMuseFsRawHttpUrl(next) && curCanonical === nextCanonical) {
    return current
  }
  if (!nextIsHttp && /^workspace\//i.test(nextCanonical) && curCanonical === nextCanonical) {
    return nextCanonical
  }
  return incoming
}

/** Stable card key across signed-URL refreshes; matches by `imageId` or canonical path. */
export function mediaPartIdentity(part: MediaIdentityPart): string {
  const byPath = part.path ? canonicalMediaPath(part.path) : ''
  return byPath || (part.imageId ? `id:${part.imageId}` : part.name || 'part')
}

export function isSameMediaPart(a: MediaIdentityPart, b: MediaIdentityPart): boolean {
  if (a.imageId && b.imageId && a.imageId === b.imageId) return true
  const pathA = a.path ? canonicalMediaPath(a.path) : ''
  const pathB = b.path ? canonicalMediaPath(b.path) : ''
  return Boolean(pathA && pathB) && pathA === pathB
}
