import { describe, expect, it, vi } from 'vitest'
import {
  extractActionIdCandidatesFromSource,
  extractActionIdFromSource,
  extractSubscriptionFromHtml,
  fetchSubscription,
  parseSubscriptionActionBody,
  sanitizeMuseQuotaErrorText
} from './quota'

const subscription = '1:{"success":true,"subscription":{"tier":{"tierId":"free"},"usage":{"state":"ACTIVE"}}}'

function deployment(id: string, body = subscription) {
  const postIds: string[] = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const action = new Headers(init.headers).get('Next-Action') ?? ''
      postIds.push(action)
      return action === id ? new Response(body) : new Response('', { status: 404 })
    }
    if (url.endsWith('/settings')) return new Response(`createServerReference('${id}', 'fetchSubscriptionAction')`)
    return new Response('', { status: 404 })
  })
  return { fetch, postIds }
}

it('remembers validated quota IDs independently for accounts and deployments', async () => {
  const first = deployment('a'.repeat(40))
  const second = deployment('b'.repeat(40))
  const redeploy = deployment('c'.repeat(40))
  await fetchSubscription(first.fetch, { accountId: 'quota-a' })
  await fetchSubscription(second.fetch, { accountId: 'quota-b' })
  await fetchSubscription(redeploy.fetch, { accountId: 'quota-a', deployment: 'new' })
  first.postIds.length = 0
  second.postIds.length = 0
  redeploy.postIds.length = 0
  await fetchSubscription(first.fetch, { accountId: 'quota-a' })
  await fetchSubscription(second.fetch, { accountId: 'quota-b' })
  await fetchSubscription(redeploy.fetch, { accountId: 'quota-a', deployment: 'new' })
  expect(first.postIds).toEqual(['a'.repeat(40)])
  expect(second.postIds).toEqual(['b'.repeat(40)])
  expect(redeploy.postIds).toEqual(['c'.repeat(40)])
})

it('does not cache a discovered action that returns an invalid subscription payload', async () => {
  const invalid = deployment('d'.repeat(40), 'invalid "subscription":')
  await expect(fetchSubscription(invalid.fetch, { accountId: 'invalid' })).rejects.toMatchObject({ code: 'parse' })
  invalid.postIds.length = 0
  await expect(fetchSubscription(invalid.fetch, { accountId: 'invalid' })).rejects.toMatchObject({ code: 'parse' })
  expect(invalid.postIds[0]).not.toBe('d'.repeat(40))
})

it('discovers minified Turbopack Server Actions in nested lazy chunks and survives 403 on stale IDs', async () => {
  const liveId = 'e'.repeat(42)
  expect(
    extractActionIdFromSource(
      `(0,s.createServerReference)("${liveId}",s.callServer,void 0,s.findSourceMapURL,"fetchSubscriptionAction")`
    )
  ).toBe(liveId)

  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const action = new Headers(init.headers).get('Next-Action') ?? ''
      if (url.endsWith('/settings')) return new Response('{"error":"Forbidden"}', { status: 403 })
      if (action === liveId) return new Response(subscription)
      return new Response('{"error":"Forbidden"}', { status: 403 })
    }
    if (url === 'https://muse.ai/settings') return new Response('{"error":"Authentication required"}', { status: 401 })
    if (url === 'https://muse.ai/') {
      return new Response('<script src="/_next/static/immutable/chunks/app.1234.js"></script>')
    }
    if (url === 'https://muse.ai/_next/static/immutable/chunks/app.1234.js') {
      return new Response('const lazy = "static/immutable/chunks/settings.usage.9999.js";')
    }
    if (url === 'https://muse.ai/_next/static/immutable/chunks/settings.usage.9999.js') {
      return new Response(
        `var x=(0,e.createServerReference)("${liveId}",e.callServer,void 0,e.findSourceMapURL,"fetchSubscriptionAction");`
      )
    }
    return new Response('', { status: 404 })
  })

  const snap = await fetchSubscription(fetch, { accountId: 'turbopack-nested' })
  expect(snap.success).toBe(true)
  expect(snap.subscription?.tier.tierId).toBe('free')
})

it('extracts subscription JSON directly from escaped Next.js RSC flight HTML when actions fail', async () => {
  const escaped = JSON.stringify({
    subscription: {
      tier: { tierId: 'hatch_free', name: 'Muse Free', tierCode: 'HATCH_FREE', isPaid: false, rank: 0 },
      usage: { state: 'METERED', percentUsed: 12, resetsAt: 1794231590, quotaStatus: 'SUFFICIENT' }
    }
  }).replace(/"/g, '\\"')
  const html = `<script>self.__next_f.push([1,"5:${escaped}"])</script>`
  const extracted = extractSubscriptionFromHtml(html)
  expect(extracted?.tier.name).toBe('Muse Free')
  expect(extracted?.usage.percentUsed).toBe(12)

  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response('', { status: 404 })
    if (url === 'https://muse.ai/') return new Response(html)
    return new Response('', { status: 404 })
  })
  const snap = await fetchSubscription(fetch, { accountId: 'inline-rsc' })
  expect(snap.success).toBe(true)
  expect(snap.subscription?.usage.percentUsed).toBe(12)
})

describe('Muse quota Server Action regression coverage', () => {
  it('skips misleading loose hex hashes and validates every discovered candidate with deployment headers', async () => {
    const gitSha = 'f5259d7238fb17fb6f7ed85abb70152fe781e20c'
    const wrongAction = '1'.repeat(42)
    const liveId = '7f00aa11bb22cc33dd44ee55ff6600112233aabbcc'
    const chunk = [
      `const meta="${gitSha}"; /* "fetchSubscriptionAction" */`,
      `(0,e.createServerReference)("${wrongAction}",e.callServer,void 0,e.findSourceMapURL,"fetchUsageAction");`,
      `(0,e.createServerReference)("${liveId}",e.callServer,void 0,e.findSourceMapURL,"fetchSubscriptionAction");`
    ].join('\n')
    expect(extractActionIdCandidatesFromSource(chunk)).toEqual([wrongAction, liveId, gitSha])

    const postHeaders: Array<Record<string, string>> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const h = new Headers(init.headers)
        const id = h.get('Next-Action') ?? ''
        postHeaders.push(Object.fromEntries(h.entries()))
        if (id === liveId) {
          expect(h.get('x-deployment-id')).toBe('dpl_Test123')
          return new Response(subscription, { headers: { 'content-type': 'text/x-component' } })
        }
        return new Response('', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } })
      }
      if (url === 'https://muse.ai/settings') return new Response('', { status: 404 })
      if (url === 'https://muse.ai/') {
        return new Response(
          '<html data-dpl-id="dpl_Test123"><script src="/_next/static/immutable/chunks/settings.js"></script></html>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } }
        )
      }
      if (url.startsWith('https://muse.ai/_next/static/immutable/chunks/settings.js')) {
        return new Response(chunk)
      }
      return new Response('', { status: 404 })
    })

    const snap = await fetchSubscription(fetch, { accountId: 'deploy-rotate' })
    expect(snap.success).toBe(true)
    expect(snap.subscription?.tier.tierId).toBe('free')
    expect(postHeaders.some((h) => h['next-action'] === wrongAction)).toBe(true)
    expect(postHeaders.some((h) => h['next-action'] === liveId && h['x-deployment-id'] === 'dpl_Test123')).toBe(true)
  })

  it('does not let a 404 on /settings mask a 401 auth rejection on /', async () => {
    const chunkFetches: string[] = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (url === 'https://muse.ai/') {
          return new Response('{"error":"Authentication required"}', {
            status: 401,
            headers: { 'content-type': 'application/json' }
          })
        }
        return new Response('Not Found', { status: 404 })
      }
      if (url.includes('/_next/')) chunkFetches.push(url)
      return new Response('{"error":"Authentication required"}', { status: 401, headers: { 'content-type': 'application/json' } })
    })

    await expect(fetchSubscription(fetch, { accountId: 'auth-vs-404' })).rejects.toMatchObject({
      code: 'signed_out',
      status: 401
    })
    expect(chunkFetches).toEqual([])
  })

  it('detects the logged-out landing page without crawling public marketing chunks', async () => {
    const scripts = Array.from({ length: 60 }, (_, i) => `<script src="/_next/static/immutable/chunks/landing-${i}.js"></script>`).join('')
    const landingHtml = `<!DOCTYPE html><html><body><div aria-label="Muse landing page"></div>${scripts}</body></html>`
    let chunkRequests = 0
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (url === 'https://muse.ai/') {
          return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/html' } })
        }
        return new Response('', { status: 404 })
      }
      if (url.includes('/_next/')) {
        chunkRequests++
        return new Response('')
      }
      if (url === 'https://muse.ai/settings' || url === 'https://muse.ai/aymh') {
        return new Response('{"error":"Authentication required"}', { status: 401, headers: { 'content-type': 'application/json' } })
      }
      return new Response(landingHtml, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'x-matched-path': '/oidc/logged-out' }
      })
    })

    await expect(fetchSubscription(fetch, { accountId: 'logged-out-landing' })).rejects.toMatchObject({ code: 'signed_out' })
    expect(chunkRequests).toBe(0)
  })

  it('parses hexadecimal RSC row ids and multi-chunk escaped self.__next_f payloads', () => {
    const hexBody = '0:{"a":"$@a","q":"","i":false}\na:{"success":true,"subscription":{"tier":{"tierId":"hatch_pro","name":"Muse Pro"},"usage":{"state":"METERED","percentUsed":42}}}'
    expect(parseSubscriptionActionBody(hexBody).subscription?.usage.percentUsed).toBe(42)

    const halfA = JSON.stringify('0:{"a":"$@1"}\n1:{"subscription":{"tier":{"tierId":"hatch_free","name":"Muse ')
    const halfB = JSON.stringify('Free"},"usage":{"state":"METERED","percentUsed":17}}}')
    const html = `<script>self.__next_f.push([1,${halfA}])</script><script>self.__next_f.push([1,${halfB}])</script>`
    const sub = extractSubscriptionFromHtml(html)
    expect(sub?.tier.name).toBe('Muse Free')
    expect(sub?.usage.percentUsed).toBe(17)
  })

  it('discovers lazy Settings chunks observed from the account web session', async () => {
    const lazyId = '9'.repeat(42)
    const lazyUrl = 'https://muse.ai/_next/static/immutable/chunks/lazy-settings-usage.js'
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const id = new Headers(init.headers).get('Next-Action')
        return id === lazyId ? new Response(subscription) : new Response('', { status: 404 })
      }
      if (url === 'https://muse.ai/') {
        return new Response('<html><script src="/_next/static/immutable/chunks/chat.js"></script></html>', {
          headers: { 'content-type': 'text/html' }
        })
      }
      if (url === lazyUrl) {
        return new Response(`(0,s.createServerReference)("${lazyId}",s.callServer,void 0,s.findSourceMapURL,"fetchSubscriptionAction")`)
      }
      if (url.endsWith('/settings') || url.endsWith('/aymh') || url.endsWith('/chat')) return new Response('', { status: 404 })
      return new Response('const noop = 1')
    })

    const snap = await fetchSubscription(fetch, { accountId: 'lazy-observed', extraChunkUrls: [lazyUrl] })
    expect(snap.success).toBe(true)
    expect(fetch.mock.calls.some(([url]) => url === lazyUrl)).toBe(true)
  })

  it('evicts a cached action ID when a redeploy retires it and rediscovers the new one', async () => {
    const oldId = 'a'.repeat(42)
    const newId = 'b'.repeat(42)
    let currentId = oldId
    const attemptedIds: string[] = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const id = new Headers(init.headers).get('Next-Action') ?? ''
        attemptedIds.push(id)
        return id === currentId
          ? new Response(subscription)
          : new Response('', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } })
      }
      if (url === 'https://muse.ai/') {
        return new Response(`(0,e.createServerReference)("${currentId}",e.callServer,void 0,e.findSourceMapURL,"fetchSubscriptionAction")`, {
          headers: { 'content-type': 'text/html' }
        })
      }
      return new Response('', { status: 404 })
    })

    await fetchSubscription(fetch, { accountId: 'redeploy-evict' })
    attemptedIds.length = 0
    await fetchSubscription(fetch, { accountId: 'redeploy-evict' })
    expect(attemptedIds).toEqual([oldId])

    attemptedIds.length = 0
    currentId = newId
    const snap = await fetchSubscription(fetch, { accountId: 'redeploy-evict' })
    expect(snap.success).toBe(true)
    expect(attemptedIds[0]).toBe(oldId)
    expect(attemptedIds).toContain(newId)

    attemptedIds.length = 0
    await fetchSubscription(fetch, { accountId: 'redeploy-evict' })
    expect(attemptedIds).toEqual([newId])
  })

  it('classifies edge 403 challenges separately from signed-out JSON responses and redacts secrets', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response('{"error":"Forbidden"}', { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return new Response('<html>challenge</html>', { status: 403, headers: { 'content-type': 'text/html' } })
    })
    await expect(fetchSubscription(fetch, { accountId: 'edge-challenge', rediscover: false })).rejects.toMatchObject({
      code: 'challenge',
      status: 403
    })

    const dirty = 'hatch_sess=super-secret-cookie; Bearer abc.def.ghi eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const clean = sanitizeMuseQuotaErrorText(dirty)
    expect(clean).not.toContain('super-secret-cookie')
    expect(clean).not.toContain('abc.def.ghi')
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })
})
