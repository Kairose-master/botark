/**
 * Muse Usage / quota via Next.js Server Action (HTTPS + hatch_* cookies).
 * Not Noise RPC. Never logs cookies or tokens.
 */
import type { MuseQuotaErrorCode } from '@shared/ipc'
import type { FetchFn } from './controlPlane'

const ORIGIN = 'https://muse.ai'

/** Known id from docs/museai/QUOTA.md — may change on deploy; we rediscover. */
const FALLBACK_ACTION_ID = '409b972cbb33d3e372f4ca9d3c8332677217064f62'
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DISCOVERY_BUDGET_MS = 25_000

export interface MuseQuotaTier {
  tierId: string
  name: string
  tierCode: string
  isPaid: boolean
  rank: number
}

export interface MuseQuotaUsage {
  state: string
  percentUsed: number
  resetsAt: number | null
  quotaStatus: string
}

export interface MuseSubscription {
  tier: MuseQuotaTier
  usage: MuseQuotaUsage
  statusSubtitle: string | null
  usageRowLabel: string | null
  usageRowValueLabel: string | null
  usageRowFooter: string | null
  billingSubtitle: string | null
  topupBalance: number | null
  topupTotal: number | null
  topupRowLabel: string | null
  topupRowValueLabel: string | null
  topupEligible: boolean | null
  entryPointCtaLabel: string | null
}

export interface MuseQuotaSnapshot {
  fetchedAt: number
  stale: boolean
  success: boolean
  subscription: MuseSubscription | null
  error?: string
  errorCode?: MuseQuotaErrorCode
  errorStatus?: number
}

export class MuseQuotaError extends Error {
  constructor(
    message: string,
    readonly code: MuseQuotaErrorCode = 'http',
    readonly status?: number
  ) {
    super(message)
    this.name = 'MuseQuotaError'
  }
}

export function sanitizeMuseQuotaErrorText(raw: string): string {
  return raw
    .replace(/\b(hatch_sess|hatch_gw|hatch_vml|ecto_[a-z0-9_]+|authorization|cookie)=?[^;\s]*/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

type ActionCacheKey = object | string
const MAX_CACHED_ACTION_IDS = 256
const accountActionIds = new Map<string, string>()
const deploymentActionIds = new WeakMap<object, string>()

function actionCache(key: ActionCacheKey) {
  if (typeof key === 'string') {
    return {
      read: () => accountActionIds.get(key),
      write: (id: string) => {
        accountActionIds.delete(key)
        accountActionIds.set(key, id)
        if (accountActionIds.size > MAX_CACHED_ACTION_IDS) {
          accountActionIds.delete(accountActionIds.keys().next().value!)
        }
      },
      evict: (id: string) => {
        if (accountActionIds.get(key) === id) accountActionIds.delete(key)
      }
    }
  }
  return {
    read: () => deploymentActionIds.get(key),
    write: (id: string) => deploymentActionIds.set(key, id),
    evict: () => deploymentActionIds.delete(key)
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function isUsableSubscription(sub: MuseSubscription | null): sub is MuseSubscription {
  return Boolean(sub && (sub.tier.tierId || sub.tier.tierCode || sub.usage.state !== 'UNKNOWN'))
}

function findSubscriptionHolder(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 3 || value == null || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findSubscriptionHolder(item, depth + 1)
      if (hit) return hit
    }
    return null
  }
  const record = value as Record<string, unknown>
  const directSub = obj(record['subscription'])
  if (Object.keys(directSub).length > 0) return record
  for (const key of ['result', 'value', 'return', 'data']) {
    const hit = findSubscriptionHolder(record[key], depth + 1)
    if (hit) return hit
  }
  return null
}

/** Parse Next Server Action `text/x-component` multi-line body for subscription JSON. */
export function parseSubscriptionActionBody(text: string): { success: boolean; subscription: MuseSubscription | null } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let found: Record<string, unknown> | null = null
  let serverFailure: string | null = null
  for (const line of lines) {
    const jsonPart = /^[0-9a-z]+:/i.test(line) ? line.slice(line.indexOf(':') + 1) : line
    try {
      const parsed = JSON.parse(jsonPart) as unknown
      found = findSubscriptionHolder(parsed)
      if (found) break
      const record = obj(parsed)
      if (record['success'] === false) {
        serverFailure = str(record['error'] || record['message'] || record['detail']) || 'unknown error'
      }
    } catch {
      /* skip non-JSON rows */
    }
  }
  if (!found) {
    if (serverFailure) {
      throw new MuseQuotaError(`quota: server rejected (${sanitizeMuseQuotaErrorText(serverFailure)})`, 'http')
    }
    throw new MuseQuotaError('subscription action: no subscription JSON in response', 'parse')
  }
  const sub = normalizeSubscription(found['subscription'])
  if (!sub || !isUsableSubscription(sub)) {
    throw new MuseQuotaError('subscription action: empty subscription payload', 'parse')
  }
  return { success: found['success'] !== false, subscription: sub }
}

export function normalizeSubscription(raw: unknown): MuseSubscription | null {
  const s = obj(raw)
  if (!Object.keys(s).length) return null
  const tier = obj(s['tier'])
  const usage = obj(s['usage'])
  return {
    tier: {
      tierId: str(tier['tierId'] || tier['tier_id']),
      name: str(tier['name']) || 'Muse',
      tierCode: str(tier['tierCode'] || tier['tier_code']),
      isPaid: bool(tier['isPaid'] ?? tier['is_paid']) === true,
      rank: num(tier['rank']) ?? 0
    },
    usage: {
      state: str(usage['state']) || 'UNKNOWN',
      percentUsed: Math.max(0, Math.min(100, Math.round(num(usage['percentUsed'] ?? usage['percent_used']) ?? 0))),
      resetsAt: num(usage['resetsAt'] ?? usage['resets_at']),
      quotaStatus: str(usage['quotaStatus'] || usage['quota_status'])
    },
    statusSubtitle: str(s['statusSubtitle'] || s['status_subtitle']) || null,
    usageRowLabel: str(s['usageRowLabel'] || s['usage_row_label']) || null,
    usageRowValueLabel: str(s['usageRowValueLabel'] || s['usage_row_value_label']) || null,
    usageRowFooter: str(s['usageRowFooter'] || s['usage_row_footer']) || null,
    billingSubtitle: str(s['billingSubtitle'] || s['billing_subtitle']) || null,
    topupBalance: num(s['topupBalance'] ?? s['topup_balance']),
    topupTotal: num(s['topupTotal'] ?? s['topup_total']),
    topupRowLabel: str(s['topupRowLabel'] || s['topup_row_label']) || null,
    topupRowValueLabel: str(s['topupRowValueLabel'] || s['topup_row_value_label']) || null,
    topupEligible: bool(s['topupEligible'] ?? s['topup_eligible']),
    entryPointCtaLabel: str(s['entryPointCtaLabel'] || s['entry_point_cta_label']) || 'Upgrade'
  }
}

const ACTION_NAME_PATTERN =
  '(?:fetchSubscriptionAction|getSubscriptionAction|fetchUsageAction|getUsageAction|fetchSubscription|getSubscription)'
const HEX_ID_PATTERN = '[0-9a-f]{40,64}'
const ACTION_RE = new RegExp(
  `(?:createServerReference|registerServerReference|\\.\\w+)\\)?\\(\\s*["'](${HEX_ID_PATTERN})["'][\\s\\S]{0,320}?["']${ACTION_NAME_PATTERN}["']`,
  'i'
)
const ACTION_RE_REV = new RegExp(
  `["']${ACTION_NAME_PATTERN}["'][\\s\\S]{0,320}?(?:createServerReference|registerServerReference|\\.\\w+)\\)?\\(\\s*["'](${HEX_ID_PATTERN})["']`,
  'i'
)
const LOOSE_FORWARD = new RegExp(`["']${ACTION_NAME_PATTERN}["'][\\s\\S]{0,200}?(${HEX_ID_PATTERN})`, 'gi')
const LOOSE_REVERSE = new RegExp(`(${HEX_ID_PATTERN})[\\s\\S]{0,200}?["']${ACTION_NAME_PATTERN}["']`, 'gi')
const SUBSCRIPTION_HINT_RE = /fetchSubscriptionAction|getSubscriptionAction|fetchUsageAction|getUsageAction|percentUsed|topupBalance|quotaStatus/i

const DISCOVERY_CHUNK_LIMIT = 320
const DISCOVERY_CONCURRENCY = 8

export function extractActionIdCandidatesFromSource(source: string): string[] {
  const exact: string[] = []
  const loose: string[] = []
  const pushUnique = (list: string[], id: string | undefined) => {
    if (id && !list.includes(id)) list.push(id)
  }
  pushUnique(exact, source.match(ACTION_RE)?.[1])
  pushUnique(exact, source.match(ACTION_RE_REV)?.[1])
  for (const m of source.matchAll(LOOSE_FORWARD)) pushUnique(loose, m[1])
  for (const m of source.matchAll(LOOSE_REVERSE)) pushUnique(loose, m[1])
  return [...exact, ...loose.filter((id) => !exact.includes(id))]
}

export function extractActionIdFromSource(source: string): string | null {
  return extractActionIdCandidatesFromSource(source)[0] ?? null
}

function extractDeploymentId(html: string): string | undefined {
  const match = /\bdata-dpl-id=["'](dpl_[A-Za-z0-9_-]+)["']/.exec(html)
  return match?.[1]
}

/** Decode `self.__next_f.push([1,"..."])` string literals so escaped flight JSON can be scanned accurately. */
export function decodeNextFlightPayload(html: string): string {
  const chunks: string[] = []
  const re = /self\.__next_f\.push\(\s*\[\s*1\s*,\s*("(?:\\[\s\S]|[^"\\])*")\s*\]\s*\)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    try {
      const decoded = JSON.parse(match[1]!) as unknown
      if (typeof decoded === 'string') chunks.push(decoded)
    } catch {
      /* skip malformed flight chunk */
    }
  }
  return chunks.join('')
}

function extractBalancedJsonObject(text: string, braceStart: number, maxLen = 32_768): string | null {
  if (text[braceStart] !== '{') return null
  let depth = 0
  let inStr = false
  let escaped = false
  const end = Math.min(text.length, braceStart + maxLen)
  for (let i = braceStart; i < end; i++) {
    const ch = text[i]!
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(braceStart, i + 1)
    }
  }
  return null
}

/** Extract an embedded subscription object directly from HTML / Next.js RSC flight chunks if present. */
export function extractSubscriptionFromHtml(html: string): MuseSubscription | null {
  const tryScan = (source: string): MuseSubscription | null => {
    const re = /"subscription"\s*:\s*\{/g
    let m: RegExpExecArray | null
    let attempts = 0
    while ((m = re.exec(source)) !== null && attempts++ < 8) {
      const braceIdx = m.index + m[0].length - 1
      const rawObj = extractBalancedJsonObject(source, braceIdx)
      if (!rawObj) continue
      try {
        const sub = normalizeSubscription(JSON.parse(rawObj) as unknown)
        if (isUsableSubscription(sub)) return sub
      } catch {
        /* keep scanning */
      }
    }
    return null
  }
  const direct = tryScan(html)
  if (direct) return direct
  const decoded = decodeNextFlightPayload(html)
  if (decoded) {
    const fromFlight = tryScan(decoded)
    if (fromFlight) return fromFlight
  }
  if (html.includes('\\"subscription\\"')) {
    const unescaped = html.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    return tryScan(unescaped)
  }
  return null
}

function normalizeChunkUrl(rawPath: string): string | null {
  try {
    const url = rawPath.startsWith('http') ? new URL(rawPath) : new URL(rawPath, ORIGIN)
    if (url.hostname !== 'muse.ai' && !url.hostname.endsWith('.muse.ai')) return null
    return url.href
  } catch {
    return null
  }
}

function collectChunkUrlsFromHtml(html: string, seen: Set<string>, queue: string[]): void {
  const push = (rawPath: string) => {
    const url = normalizeChunkUrl(rawPath)
    if (!url || seen.has(url)) return
    seen.add(url)
    queue.push(url)
  }
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
    const src = m[1]!
    if (/\.js(\?|$)/.test(src)) push(src)
  }
  for (const m of html.matchAll(/\/_next\/static\/[^"'\\\s<>]+\.js/g)) {
    push(m[0])
  }
}

function collectNestedChunkUrls(js: string, seen: Set<string>, queue: string[]): void {
  for (const m of js.matchAll(/["']((?:\/_next\/)?static\/(?:immutable\/)?chunks\/[A-Za-z0-9._/-]+\.js)["']/g)) {
    const raw = m[1]!
    const normalized = raw.startsWith('/') ? raw : `/_next/${raw}`
    const url = `${ORIGIN}${normalized}`
    if (!seen.has(url) && seen.size < DISCOVERY_CHUNK_LIMIT * 2) {
      seen.add(url)
      queue.push(url)
    }
  }
}

function withDeploymentQuery(url: string, deploymentId?: string): string {
  if (!deploymentId || url.includes('/_next/static/immutable/') || /[?&]dpl=/.test(url)) return url
  return `${url}${url.includes('?') ? '&' : '?'}dpl=${encodeURIComponent(deploymentId)}`
}

function isHtmlResponse(contentType: string, text: string): boolean {
  if (contentType.includes('text/html')) return true
  const trimmed = text.trimStart()
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return false
  return trimmed.startsWith('<')
}

function isLoggedOutLanding(res: Response, html: string): boolean {
  const matched = res.headers.get('x-matched-path') ?? ''
  return matched.includes('/oidc/logged-out') || /aria-label=["']Muse landing page["']/.test(html)
}

interface DiscoveryResult {
  candidates: string[]
  deploymentId?: string
  inlineSubscription: MuseSubscription | null
  authenticated: boolean
  authRejected: boolean
  challenge: boolean
  status: number
}

async function discoverSubscriptionContext(
  fetchFn: FetchFn,
  opts: { signal?: AbortSignal; extraChunkUrls?: readonly string[] } = {}
): Promise<DiscoveryResult> {
  const { signal } = opts
  const seenScripts = new Set<string>()
  const scriptQueue: string[] = []
  const priorityQueue: string[] = []
  const candidates: string[] = []
  let inlineSubscription: MuseSubscription | null = null
  let deploymentId: string | undefined
  let authRejected = false
  let challenge = false
  let sawAuthenticatedPage = false
  let lastStatus = 0
  let authStatus = 0
  let challengeStatus = 0
  const deadline = Date.now() + DISCOVERY_BUDGET_MS

  const enqueueObserved = (urls: readonly string[]) => {
    for (const raw of urls) {
      const url = normalizeChunkUrl(raw)
      if (url && !seenScripts.has(url)) {
        seenScripts.add(url)
        priorityQueue.push(url)
      }
    }
  }
  enqueueObserved(opts.extraChunkUrls ?? [])

  for (const pagePath of ['/settings', '/', '/aymh', '/chat']) {
    signal?.throwIfAborted()
    if (Date.now() > deadline) break
    try {
      const res = await fetchFn(ORIGIN + pagePath, {
        method: 'GET',
        headers: { Accept: 'text/html', 'Accept-Language': 'en-US', Referer: ORIGIN + '/' }
      })
      lastStatus = res.status
      const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
      const text = await res.text()
      if (res.status === 401 || res.status === 403) {
        if (!isHtmlResponse(contentType, text)) {
          if (res.status === 401 || /Authentication required|hatchAdmissionInvalidated/i.test(text)) {
            authRejected = true
            authStatus ||= res.status
          } else {
            challenge = true
            challengeStatus ||= res.status
          }
        } else {
          challenge = true
          challengeStatus ||= res.status
        }
        continue
      }
      if (!res.ok) continue
      if (isLoggedOutLanding(res, text)) {
        authRejected = true
        authStatus ||= 401
        continue
      }
      sawAuthenticatedPage = true
      deploymentId ??= extractDeploymentId(text)
      if (!inlineSubscription) inlineSubscription = extractSubscriptionFromHtml(text)
      for (const id of extractActionIdCandidatesFromSource(text)) {
        if (!candidates.includes(id)) candidates.push(id)
      }
      const flight = decodeNextFlightPayload(text)
      if (flight) {
        for (const id of extractActionIdCandidatesFromSource(flight)) {
          if (!candidates.includes(id)) candidates.push(id)
        }
      }
      collectChunkUrlsFromHtml(text, seenScripts, scriptQueue)
    } catch (error) {
      signal?.throwIfAborted()
      /* try next page */
    }
  }

  if (authRejected && !sawAuthenticatedPage) {
    return {
      candidates,
      deploymentId,
      inlineSubscription,
      authenticated: false,
      authRejected,
      challenge,
      status: authStatus || challengeStatus || lastStatus || 401
    }
  }

  const rankChunk = (url: string): number =>
    /settings|usage|subscription|billing|plan|quota|account/i.test(url) ? 0 : 1
  scriptQueue.sort((a, b) => rankChunk(a) - rankChunk(b))

  let scanned = 0
  while ((priorityQueue.length > 0 || scriptQueue.length > 0) && scanned < DISCOVERY_CHUNK_LIMIT && Date.now() < deadline) {
    signal?.throwIfAborted()
    const batch: string[] = []
    while (batch.length < DISCOVERY_CONCURRENCY && priorityQueue.length > 0) batch.push(priorityQueue.shift()!)
    while (
      batch.length < DISCOVERY_CONCURRENCY &&
      scriptQueue.length > 0 &&
      scanned + batch.length < DISCOVERY_CHUNK_LIMIT
    ) {
      batch.push(scriptQueue.shift()!)
    }
    if (!batch.length) break
    scanned += batch.length
    const results = await Promise.all(
      batch.map(async (url) => {
        try {
          const r = await fetchFn(withDeploymentQuery(url, deploymentId), {
            headers: { Accept: '*/*', Referer: ORIGIN + '/' }
          })
          if (!r.ok) return { js: null }
          return { js: await r.text() }
        } catch (error) {
          signal?.throwIfAborted()
          return { js: null }
        }
      })
    )
    let foundExact = false
    for (const item of results) {
      if (!item.js) continue
      const ids = extractActionIdCandidatesFromSource(item.js)
      if (ids.length > 0) {
        const hasExact = ACTION_RE.test(item.js) || ACTION_RE_REV.test(item.js)
        for (const id of ids) {
          if (!candidates.includes(id)) candidates.push(id)
        }
        if (hasExact) foundExact = true
      }
      if (SUBSCRIPTION_HINT_RE.test(item.js)) {
        const nested: string[] = []
        collectNestedChunkUrls(item.js, seenScripts, nested)
        priorityQueue.push(...nested)
      } else {
        collectNestedChunkUrls(item.js, seenScripts, scriptQueue)
      }
    }
    if (foundExact) break
  }
  return {
    candidates,
    deploymentId,
    inlineSubscription,
    authenticated: sawAuthenticatedPage,
    authRejected,
    challenge,
    status: authStatus || challengeStatus || lastStatus
  }
}

/** Best-effort: scrape muse.ai bundles for the current Server Action id. */
export async function discoverSubscriptionActionId(fetchFn: FetchFn, signal?: AbortSignal): Promise<string | null> {
  const { candidates } = await discoverSubscriptionContext(fetchFn, { signal })
  return candidates[0] ?? null
}

async function tryRestSubscriptionEndpoints(
  fetchFn: FetchFn,
  fetchedAt: number,
  signal?: AbortSignal
): Promise<{ snapshot: MuseQuotaSnapshot | null; authRejected: boolean; status: number }> {
  let authRejected = false
  let lastStatus = 0
  for (const endpoint of ['/api/subscription', '/api/hatch/subscription', '/api/billing/subscription', '/api/hatch/usage', '/api/usage']) {
    signal?.throwIfAborted()
    try {
      const res = await fetchFn(ORIGIN + endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json', Origin: ORIGIN, Referer: ORIGIN + '/' }
      })
      lastStatus = res.status
      const text = await res.text()
      const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
      if (res.status === 401 && !isHtmlResponse(contentType, text)) {
        authRejected = true
        continue
      }
      if (!res.ok) continue
      const json = JSON.parse(text) as unknown
      const root = obj(json)
      const sub = normalizeSubscription(root['subscription'] ?? root['result'] ?? root)
      if (isUsableSubscription(sub)) {
        return { snapshot: { fetchedAt, stale: false, success: true, subscription: sub }, authRejected, status: res.status }
      }
    } catch (error) {
      signal?.throwIfAborted()
      /* try next */
    }
  }
  return { snapshot: null, authRejected, status: lastStatus }
}

interface ActionAttempt {
  ok: boolean
  text: string
  status: number
  authRejected: boolean
  challenge: boolean
  actionNotFound: boolean
}

async function postAction(
  fetchFn: FetchFn,
  actionId: string,
  includeAgreement: boolean,
  opts: { allowEmptyArgsRetry?: boolean; deploymentId?: string } = {}
): Promise<ActionAttempt> {
  const bodies = opts.allowEmptyArgsRetry
    ? [JSON.stringify([{ includeAgreement }]), '[]']
    : [JSON.stringify([{ includeAgreement }])]
  let authRejected = false
  let challenge = false
  let actionNotFound = false
  let lastStatus = 0
  let lastText = ''
  let authStatus = 0
  let challengeStatus = 0

  for (const body of bodies) {
    for (const actionPath of ['/', '/settings']) {
      const res = await fetchFn(ORIGIN + actionPath, {
        method: 'POST',
        headers: {
          Accept: 'text/x-component',
          'Content-Type': 'text/plain;charset=UTF-8',
          'Next-Action': actionId,
          Origin: ORIGIN,
          Referer: ORIGIN + actionPath,
          ...(opts.deploymentId ? { 'x-deployment-id': opts.deploymentId } : {})
        },
        body
      })
      const text = await res.text()
      const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
      lastStatus = res.status
      lastText = text
      if (res.status >= 200 && res.status < 300 && looksLikeSubscription(text)) {
        return { ok: true, text, status: res.status, authRejected: false, challenge: false, actionNotFound: false }
      }
      if (res.status === 401 || res.status === 403) {
        if (isHtmlResponse(contentType, text)) {
          challenge = true
          challengeStatus ||= res.status
        } else if (res.status === 401 || /Authentication required|hatchAdmissionInvalidated|signed[_ -]?out|unauthoriz/i.test(text)) {
          authRejected = true
          authStatus ||= res.status
        } else {
          challenge = true
          challengeStatus ||= res.status
        }
        continue
      }
      if (res.status === 404 || res.status === 400 || res.status === 409 || res.headers.get('x-nextjs-action-not-found') === '1') {
        actionNotFound = true
      }
    }
  }
  const status = authRejected ? authStatus : challenge ? challengeStatus : lastStatus
  return { ok: false, text: lastText, status, authRejected, challenge, actionNotFound }
}

function looksLikeSubscription(text: string): boolean {
  return /"subscription"\s*:/.test(text) || /"percentUsed"\s*:/.test(text)
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || /timed?\s*out|timeout/i.test(error.message)
}

function wrapQuotaError(error: unknown): MuseQuotaError {
  if (error instanceof MuseQuotaError) return error
  if (isTimeoutError(error)) return new MuseQuotaError('quota: request timed out', 'timeout')
  const detail = sanitizeMuseQuotaErrorText(error instanceof Error ? error.message : String(error))
  return new MuseQuotaError(`quota: ${detail || 'request failed'}`, 'http')
}

/**
 * Fetch current subscription / usage for the account whose cookies the fetchFn carries.
 */
export async function fetchSubscription(
  fetchFn: FetchFn,
  opts: {
    includeAgreement?: boolean
    rediscover?: boolean
    accountId?: string
    deployment?: string
    signal?: AbortSignal
    extraChunkUrls?: readonly string[]
  } = {}
): Promise<MuseQuotaSnapshot> {
  const includeAgreement = opts.includeAgreement === true
  const fetchedAt = Date.now()
  const baseCacheKey = opts.accountId === undefined
    ? fetchFn
    : JSON.stringify([opts.accountId, opts.deployment ?? ORIGIN])
  let cache = actionCache(baseCacheKey)
  const cached = cache.read()
  const tryIds = [cached ?? FALLBACK_ACTION_ID, FALLBACK_ACTION_ID].filter((id, idx, arr) => arr.indexOf(id) === idx)
  let lastStatus = 0
  let sawAuthRejected = false
  let sawChallenge = false
  let parseError: MuseQuotaError | undefined

  const tryAction = async (id: string, deploymentId?: string, allowEmptyArgsRetry = false): Promise<MuseQuotaSnapshot | undefined> => {
    opts.signal?.throwIfAborted()
    let attempt: ActionAttempt
    try {
      attempt = await postAction(fetchFn, id, includeAgreement, { allowEmptyArgsRetry, deploymentId })
    } catch (error) {
      opts.signal?.throwIfAborted()
      throw wrapQuotaError(error)
    }
    opts.signal?.throwIfAborted()
    lastStatus = attempt.status || lastStatus
    if (attempt.actionNotFound) cache.evict(id)
    if (attempt.authRejected) {
      sawAuthRejected = true
      throw new MuseQuotaError(`quota: not signed in (${attempt.status || 401})`, 'signed_out', attempt.status || 401)
    }
    if (attempt.challenge) sawChallenge = true
    if (!attempt.ok) return
    try {
      const parsed = parseSubscriptionActionBody(attempt.text)
      if (parsed.success && parsed.subscription) {
        cache.write(id)
        if (opts.accountId !== undefined && deploymentId) {
          actionCache(JSON.stringify([opts.accountId, deploymentId])).write(id)
        }
      }
      return { fetchedAt, stale: false, success: parsed.success, subscription: parsed.subscription }
    } catch (error) {
      if (!(error instanceof MuseQuotaError) || error.code !== 'parse') throw error
      parseError = error
    }
  }

  try {
    for (const id of tryIds) {
      const snapshot = await tryAction(id, opts.deployment)
      if (snapshot) return snapshot
    }
    let inlineSubscription: MuseSubscription | null = null
    let discoveredDeployment = opts.deployment
    if (opts.rediscover !== false) {
      const discovered = await discoverSubscriptionContext(fetchFn, { signal: opts.signal, extraChunkUrls: opts.extraChunkUrls })
      opts.signal?.throwIfAborted()
      inlineSubscription = discovered.inlineSubscription
      discoveredDeployment ??= discovered.deploymentId
      if (discoveredDeployment && opts.accountId !== undefined) {
        cache = actionCache(JSON.stringify([opts.accountId, discoveredDeployment]))
      }
      if (discovered.challenge) sawChallenge = true
      if (discovered.status) lastStatus ||= discovered.status
      if (discovered.authRejected && !discovered.authenticated) {
        if (!inlineSubscription) {
          const status = discovered.status === 403 ? 403 : 401
          throw new MuseQuotaError(`quota: not signed in (${status})`, 'signed_out', status)
        }
        sawAuthRejected = true
      }
      for (const candidate of discovered.candidates) {
        if (tryIds.includes(candidate)) continue
        const snapshot = await tryAction(candidate, discoveredDeployment, true)
        if (snapshot) return snapshot
      }
    }

    const viaRest = await tryRestSubscriptionEndpoints(fetchFn, fetchedAt, opts.signal)
    opts.signal?.throwIfAborted()
    if (viaRest.snapshot) return viaRest.snapshot
    if (viaRest.authRejected) {
      sawAuthRejected = true
      lastStatus = viaRest.status || lastStatus
    }
    if (inlineSubscription) {
      return { fetchedAt, stale: false, success: true, subscription: inlineSubscription }
    }
    if (sawAuthRejected) {
      const status = lastStatus === 401 || lastStatus === 403 ? lastStatus : 401
      throw new MuseQuotaError(`quota: not signed in (${status})`, 'signed_out', status)
    }
    if (parseError) throw parseError
    if (sawChallenge) {
      throw new MuseQuotaError(`quota: blocked by Muse security check (HTTP ${lastStatus || 403})`, 'challenge', lastStatus || 403)
    }
    throw new MuseQuotaError(
      `quota: fetchSubscriptionAction unavailable (HTTP ${lastStatus || 'n/a'})`,
      'action_not_found',
      lastStatus || undefined
    )
  } catch (error) {
    opts.signal?.throwIfAborted()
    throw wrapQuotaError(error)
  }
}

export const QUOTA_REQUEST_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS

/** @deprecated Prefer invite.ts; kept for quota poll compatibility. */
export { fetchInviteSummary } from './invite'
