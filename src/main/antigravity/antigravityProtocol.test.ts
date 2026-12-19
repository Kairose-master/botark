import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_API_ORIGIN,
  ANTIGRAVITY_COOKIE_ORIGINS,
  ANTIGRAVITY_ORIGIN,
  antigravityAuthUserFromUrl,
  buildAntigravityAuthUserCandidates,
  buildSapisidAuthHeader,
  buildSendUserCascadeMessageReq,
  buildStartCascadeReq,
  CASCADE_RUN_STATUS,
  cleanAntigravityChromeUserAgent,
  CORTEX_STEP_STATUS,
  CORTEX_STEP_TYPE,
  extractTranscriptFromSteps,
  extractTurnProgress,
  findAntigravityTurn,
  isAllowedAntigravityUrl,
  JspbStreamBodyParser,
  MESSAGE_DELIVERY_STRATEGY,
  mergeAntigravityCookies,
  mergeTrajectorySteps,
  parseAgentStateUpdate,
  parseAvailableModels,
  parseConversationsList,
  parseJspbRpcError,
  parseUserProfile,
  type AntigravityParsedStep
} from './antigravityProtocol'
import { ANTIGRAVITY_AUTH_USER_HOST } from './antigravityClient'

const { fetchRpc, getUserAgent, setUserAgent, getCookies, savedAuthUsers } = vi.hoisted(() => ({
  fetchRpc: vi.fn<(_url: string, _opts: RequestInit) => Promise<Response>>(),
  getUserAgent: vi.fn(() => ''),
  setUserAgent: vi.fn(),
  getCookies: vi.fn(async (_filter: { url: string }) => [{ name: 'SAPISID', value: 'fixture-cookie' }]),
  savedAuthUsers: new Map<string, { name: string; value: string }>()
}))
vi.mock('electron', () => ({
  session: { fromPartition: (partition: string) => ({
    fetch: fetchRpc,
    getUserAgent, setUserAgent,
    cookies: {
      get: async (filter: { url: string }) => {
        if (new URL(filter.url).hostname !== ANTIGRAVITY_AUTH_USER_HOST) return getCookies(filter)
        const saved = savedAuthUsers.get(partition)
        return saved ? [saved] : []
      },
      set: async (details: { name: string; value: string }) => {
        savedAuthUsers.set(partition, { name: details.name, value: details.value })
      }
    }
  }) }
}))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: async () => undefined }))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))

describe('antigravityProtocol auth & URL helpers', () => {
  it('computes SAPISIDHASH, SAPISID1PHASH, and SAPISID3PHASH headers deterministically', () => {
    const header = buildSapisidAuthHeader(
      [
        { name: 'SAPISID', value: 'cookie-main' },
        { name: '__Secure-1PAPISID', value: 'cookie-1p' },
        { name: '__Secure-3PAPISID', value: 'cookie-3p' }
      ],
      ANTIGRAVITY_ORIGIN,
      1700000000
    )
    expect(header).toBeTruthy()
    const parts = header!.split(' ')
    expect(parts).toHaveLength(6)
    expect(parts[0]).toBe('SAPISIDHASH')
    expect(parts[2]).toBe('SAPISID1PHASH')
    expect(parts[4]).toBe('SAPISID3PHASH')
    expect(parts[1]).toMatch(/^1700000000_[0-9a-f]{40}$/)
    expect(parts[3]).toMatch(/^1700000000_[0-9a-f]{40}$/)
    expect(parts[5]).toMatch(/^1700000000_[0-9a-f]{40}$/)
  })

  it('returns null when no SAPISID cookies are present', () => {
    expect(buildSapisidAuthHeader([{ name: 'NID', value: 'abc' }])).toBeNull()
  })

  it('validates allowed Google/Antigravity URLs and rejects lookalikes', () => {
    expect(isAllowedAntigravityUrl('https://antigravity.google.com/')).toBe(true)
    expect(isAllowedAntigravityUrl('https://accounts.google.com/ServiceLogin')).toBe(true)
    expect(isAllowedAntigravityUrl('https://aicode.clients6.google.com/')).toBe(true)
    expect(isAllowedAntigravityUrl('about:blank')).toBe(true)
    expect(isAllowedAntigravityUrl('https://evilgoogle.com/')).toBe(false)
    expect(isAllowedAntigravityUrl('javascript:alert(1)')).toBe(false)
  })

  it('strips Electron and BotArk tokens from UA', () => {
    const cleaned = cleanAntigravityChromeUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) BotArk/0.9.0 Chrome/136.0.0.0 Electron/36.2.1 Safari/537.36'
    )
    expect(cleaned).not.toContain('Electron/')
    expect(cleaned).not.toContain('BotArk/')
    expect(cleaned).toContain('Chrome/136.0.0.0')
  })

  it.each([
    ['win32', 'Windows NT 10.0; Win64; x64'],
    ['darwin', 'Macintosh; Intel Mac OS X 10_15_7'],
    ['linux', 'X11; Linux x86_64']
  ] as const)('uses desktop Chrome on %s when Firefox compatibility is active', (platform, os) => {
    const ua = cleanAntigravityChromeUserAgent('Mozilla/5.0 Gecko/20100101 Firefox/140.0', '147.0.0.0', platform)
    expect(ua).toContain(`(${os})`)
    expect(ua).toContain('Chrome/147.0.0.0')
    expect(ua).not.toContain('Firefox')
  })

  it('reads numeric Google account indices only on Antigravity URLs', () => {
    expect(antigravityAuthUserFromUrl(`${ANTIGRAVITY_ORIGIN}/?authuser=2`)).toBe('2')
    expect(antigravityAuthUserFromUrl(`${ANTIGRAVITY_ORIGIN}/u/1/`)).toBe('1')
    expect(antigravityAuthUserFromUrl(`${ANTIGRAVITY_ORIGIN}/?authuser=test@example.com`)).toBeUndefined()
    expect(antigravityAuthUserFromUrl('https://example.com/?authuser=2')).toBeUndefined()
  })

  it('prioritizes RPC-origin cookies over stale host-only web cookies so SAPISIDHASH matches the wire Cookie header', () => {
    expect(ANTIGRAVITY_COOKIE_ORIGINS[ANTIGRAVITY_COOKIE_ORIGINS.length - 1]).toBe(ANTIGRAVITY_API_ORIGIN)
    const groups = ANTIGRAVITY_COOKIE_ORIGINS.map((origin) => {
      const shared = [{ name: 'SAPISID', value: 'fresh-domain-cookie' }, { name: 'SID', value: 'fresh-sid' }]
      if (origin === ANTIGRAVITY_ORIGIN) return [{ name: 'SAPISID', value: 'stale-host-cookie' }, ...shared]
      return shared
    })
    const merged = mergeAntigravityCookies(groups)
    const headerFromMerged = buildSapisidAuthHeader(merged, ANTIGRAVITY_ORIGIN, 1700000000)
    const headerFromApiJar = buildSapisidAuthHeader(groups[groups.length - 1]!, ANTIGRAVITY_ORIGIN, 1700000000)
    expect(headerFromMerged).toBe(headerFromApiJar)
  })

  it('orders authuser candidates with the preferred and saved indices first, then falls back on 401', () => {
    expect(buildAntigravityAuthUserCandidates('2', '1')).toEqual(['2', '1', '0', '3'])
    expect(buildAntigravityAuthUserCandidates(undefined, undefined)).toEqual(['0', '1', '2', '3'])
    expect(buildAntigravityAuthUserCandidates('invalid', '0')).toEqual(['0', '1', '2', '3'])
  })

  it('parses JSPB gRPC error envelopes and never mistakes them for a user profile', () => {
    const envelope = [
      16,
      'Request is missing required authentication credential.',
      [['type.googleapis.com/google.rpc.ErrorInfo', ['CREDENTIALS_MISSING', 'googleapis.com', [['service', 'aicode.googleapis.com']]]]]
    ]
    expect(parseJspbRpcError(envelope)).toEqual({
      grpcCode: 16,
      message: 'Request is missing required authentication credential.',
      errorReason: 'CREDENTIALS_MISSING'
    })
    expect(parseUserProfile(envelope)).toBeNull()
    expect(parseUserProfile(['not-an-email error message'])).toBeNull()
    expect(parseJspbRpcError(['alice@example.com', ['pro', 'Pro']])).toBeNull()
    expect(parseJspbRpcError([])).toBeNull()
  })
})

describe('antigravityProtocol JSPB builders & parsers', () => {
  it('builds StartCascadeRequest and SendUserCascadeMessageRequest with exact field positions', () => {
    const start = buildStartCascadeReq({
      text: 'Hello Antigravity',
      modelEnum: 42,
      capsuleId: 'cap-1',
      clientMessageId: 'msg-1'
    })
    expect(start[1]).toBe('Hello Antigravity') // field 2: initialPrompt
    expect(start[4]).toEqual([['cap-1']]) // field 5: environment.capsule.capsuleId
    expect(start[5]).toEqual([42]) // field 6: configOverrides.model
    expect(start[6]).toEqual([['Hello Antigravity']]) // field 7: items
    expect(start[13]).toBe('msg-1') // field 14: clientMessageId

    const send = buildSendUserCascadeMessageReq({
      cascadeId: 'cas-99',
      text: 'Follow up',
      modelEnum: 7,
      clientMessageId: 'msg-2'
    })
    expect(JSON.parse(JSON.stringify(send))).toEqual([
      'cas-99',
      'Follow up',
      null,
      null,
      MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION,
      null,
      [7],
      null,
      null,
      null,
      null,
      null,
      'msg-2'
    ])
    expect(send[0]).toBe('cas-99') // field 1: cascadeId
    expect(send[1]).toBe('Follow up') // field 2: messageText
    expect(send[3]).toBeNull() // field 4: items omitted for plain text
    expect(send[4]).toBe(MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION) // field 5: deliveryStrategy
    expect(send[5]).toBeNull() // field 6: continueExecution omitted when text is present
    expect(send[6]).toEqual([7]) // field 7: configOverrides.model
    expect(send[12]).toBe('msg-2') // field 13: clientMessageId
  })

  it('builds SendUserCascadeMessageRequest payloads accepted by the first-party server contract', () => {
    const withModelAndText = buildSendUserCascadeMessageReq({
      cascadeId: 'cas-99',
      text: 'Follow up',
      modelEnum: 7,
      continueExecution: true,
      clientMessageId: 'msg-2'
    })
    expect(withModelAndText[3]).toBeNull()
    expect(withModelAndText[4]).toBe(MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION)
    expect(withModelAndText[5]).toBeNull()

    const queued = buildSendUserCascadeMessageReq({
      cascadeId: 'cas-99',
      text: 'Queue behind running turn',
      deliveryStrategy: MESSAGE_DELIVERY_STRATEGY.WHEN_IDLE
    })
    expect(JSON.parse(JSON.stringify(queued))).toEqual([
      'cas-99',
      'Queue behind running turn',
      null,
      null,
      MESSAGE_DELIVERY_STRATEGY.WHEN_IDLE
    ])

    const continueOnly = buildSendUserCascadeMessageReq({
      cascadeId: 'cas-99',
      text: '',
      modelEnum: 7,
      continueExecution: true,
      clientMessageId: 'msg-continue'
    })
    expect(continueOnly[0]).toBe('cas-99')
    expect(continueOnly[1]).toBeNull()
    expect(continueOnly[3]).toBeNull()
    expect(continueOnly[4]).toBeNull()
    expect(continueOnly[5]).toBe(true)
    expect(continueOnly[6]).toBeNull()
    expect(continueOnly[12]).toBe('msg-continue')

    const withScopeItems = buildSendUserCascadeMessageReq({
      cascadeId: 'cas-99',
      text: 'Check @file.ts',
      items: [['Check '], [null, ['file:///file.ts']]]
    })
    expect(withScopeItems[1]).toBe('Check @file.ts')
    expect(withScopeItems[3]).toEqual([['Check '], [null, ['file:///file.ts']]])
    expect(withScopeItems[4]).toBe(MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION)

    expect(() => buildSendUserCascadeMessageReq({ cascadeId: 'cas-99', text: '   ' })).toThrow(
      'message_text or items'
    )
    expect(() => buildSendUserCascadeMessageReq({
      cascadeId: 'cas-99',
      text: 'hi',
      deliveryStrategy: MESSAGE_DELIVERY_STRATEGY.UNSPECIFIED
    })).toThrow('delivery strategy')
  })

  it('parses UserProfile, Models, and ConversationsList', () => {
    const profile = parseUserProfile(['alice@example.com', ['pro', 'Google AI Pro']])
    expect(profile).toEqual({
      email: 'alice@example.com',
      planId: 'pro',
      planDisplayName: 'Google AI Pro'
    })

    const models = parseAvailableModels([
      [
        [101, 'Gemini 3.5 Pro', 'Best for coding', true, [0.85, [1795000000, 0]], 'gemini-3.5-pro'],
        [102, 'Gemini 3.5 Flash', 'Fast', false, null, 'gemini-3.5-flash']
      ]
    ])
    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      modelEnum: 101,
      modelId: 'gemini-3.5-pro',
      displayName: 'Gemini 3.5 Pro',
      isDefault: true,
      remainingFraction: 0.85
    })

    const list = parseConversationsList([
      [
        [
          'Build mobile sync',
          12,
          [1795000100, 0],
          'conv-abc',
          CASCADE_RUN_STATUS.IDLE,
          null,
          [1795000000, 0]
        ]
      ],
      'next-tok'
    ])
    expect(list.nextPageToken).toBe('next-tok')
    expect(list.conversations[0]).toMatchObject({
      conversationId: 'conv-abc',
      title: 'Build mobile sync',
      stepCount: 12,
      statusLabel: 'idle'
    })
  })

  it('requires a recognizable user profile when the email is absent', () => {
    expect(parseUserProfile([null, ['pro', 'Google AI Pro']])).toEqual({
      email: undefined,
      planId: 'pro',
      planDisplayName: 'Google AI Pro'
    })
    expect(parseUserProfile(['', []])).toBeNull()
    expect(parseUserProfile([0, 'OK'])).toBeNull()
    expect(parseUserProfile({})).toBeNull()
  })

  it('merges trajectory steps and extracts transcript & live turn progress', () => {
    const userStep: unknown[] = []
    userStep[0] = CORTEX_STEP_TYPE.USER_INPUT
    userStep[3] = CORTEX_STEP_STATUS.DONE
    userStep[18] = ['Write tests', 'Write tests'] // field 19: UserInput

    const toolStep: unknown[] = []
    toolStep[0] = CORTEX_STEP_TYPE.RUN_COMMAND
    toolStep[3] = CORTEX_STEP_STATUS.DONE
    const toolMeta: unknown[] = []
    toolMeta[29] = 'Run vitest' // field 30: toolSummary
    toolStep[4] = toolMeta

    const replyStep: unknown[] = []
    replyStep[0] = CORTEX_STEP_TYPE.PLANNER_RESPONSE
    replyStep[3] = CORTEX_STEP_STATUS.DONE
    replyStep[19] = ['All tests passed!', null, 'Checking assertions'] // field 20: PlannerResponse

    const rawUpdate: unknown[] = []
    rawUpdate[0] = 'conv-1'
    rawUpdate[1] = 'traj-1'
    rawUpdate[2] = CASCADE_RUN_STATUS.IDLE
    rawUpdate[6] = [[[0, 1, 2], [userStep, toolStep, replyStep], 3]]
    rawUpdate[17] = true

    const parsed = parseAgentStateUpdate(rawUpdate, 'res-1')
    expect(parsed).toBeTruthy()
    const map = new Map()
    mergeTrajectorySteps(map, parsed!)

    const transcript = extractTranscriptFromSteps(map, 'conv-1')
    expect(transcript).toHaveLength(2)
    expect(transcript[0]).toMatchObject({ role: 'user', text: 'Write tests' })
    expect(transcript[1]).toMatchObject({ role: 'assistant', text: 'All tests passed!' })
    expect(transcript[1].tools?.[0]?.name).toBe('Run vitest')

    const progress = extractTurnProgress(map, 0)
    expect(progress.text).toBe('All tests passed!')
    expect(progress.tools).toHaveLength(1)
  })

  it('extracts a reply only between its matching user step and the next user step', () => {
    const step = (index: number, type: number, data: Partial<AntigravityParsedStep>): AntigravityParsedStep => ({
      index, type, status: CORTEX_STEP_STATUS.DONE, createdAtMs: 0, ...data
    })
    const steps = new Map([
      step(1, CORTEX_STEP_TYPE.USER_INPUT, { userText: 'same prompt', clientMessageId: 'old' }),
      step(2, CORTEX_STEP_TYPE.PLANNER_RESPONSE, { assistantText: 'old response' }),
      step(5, CORTEX_STEP_TYPE.USER_INPUT, { userText: 'same prompt', clientMessageId: 'current' }),
      step(6, CORTEX_STEP_TYPE.PLANNER_RESPONSE, { assistantText: 'current response' }),
      step(9, CORTEX_STEP_TYPE.USER_INPUT, { clientMessageId: 'later' }),
      step(10, CORTEX_STEP_TYPE.PLANNER_RESPONSE, { assistantText: 'later response' })
    ].map((value) => [value.index, value]))
    expect(findAntigravityTurn(steps, 'unknown')).toBeUndefined()
    const turn = findAntigravityTurn(steps, 'current')!
    expect(turn).toEqual({ userStepIndex: 5, nextUserStepIndex: 9 })
    expect(extractTurnProgress(steps, turn.userStepIndex, turn.nextUserStepIndex).text).toBe('current response')
  })
})

describe('JspbStreamBodyParser', () => {
  it('parses chunked StreamBody messages and trailing RpcStatus incrementally', () => {
    const parser = new JspbStreamBodyParser()
    const e1 = parser.push('[[[["conv-1","msg [with] brackets"],"tok1"],')
    expect(e1).toHaveLength(1)
    expect(e1[0]).toEqual({ kind: 'message', payload: [['conv-1', 'msg [with] brackets'], 'tok1'] })

    const e2 = parser.push('[["conv-1","done"],"tok2"]],[0,"OK"]]')
    expect(e2).toHaveLength(2)
    expect(e2[0]).toEqual({ kind: 'message', payload: [['conv-1', 'done'], 'tok2'] })
    expect(e2[1]).toEqual({ kind: 'status', code: 0, message: 'OK' })
    expect(() => parser.finish()).not.toThrow()
  })

  it('preserves a terminal gRPC error after a message in the same chunk', () => {
    const parser = new JspbStreamBodyParser()
    expect(parser.push('[[["last update"]],[7,"Permission denied"]]')).toEqual([
      { kind: 'message', payload: ['last update'] },
      { kind: 'status', code: 7, message: 'Permission denied' }
    ])
    parser.finish()
  })

  it('rejects truncated and oversized unfinished frames', () => {
    const truncated = new JspbStreamBodyParser()
    truncated.push('[[["abc')
    expect(() => truncated.finish()).toThrow('Truncated')

    const missingWrapper = new JspbStreamBodyParser()
    missingWrapper.push('[[["abc"]],[0,"OK"]')
    expect(() => missingWrapper.finish()).toThrow('Truncated')

    const oversized = new JspbStreamBodyParser(16)
    oversized.push('[[["partial')
    expect(() => oversized.push(' frame spilling over the limit')).toThrow('size limit')
  })
})

describe('Antigravity session probing', () => {
  afterEach(() => {
    fetchRpc.mockReset()
    getUserAgent.mockReset()
    setUserAgent.mockReset()
    getCookies.mockReset()
    savedAuthUsers.clear()
  })

  it.each(ANTIGRAVITY_COOKIE_ORIGINS)('reads auth cookies scoped to %s without changing the session User-Agent', async (origin) => {
    const { probeAntigravitySession } = await import('./antigravityClient')
    getUserAgent.mockReturnValue('Mozilla/5.0 Gecko/20100101 Firefox/140.0')
    getCookies.mockImplementation(async (filter) =>
      filter.url === origin ? [{ name: 'SAPISID', value: 'origin-only-cookie' }] : []
    )
    fetchRpc.mockResolvedValueOnce(Response.json(['test@example.com']))

    await expect(probeAntigravitySession('scoped-cookies')).resolves.toMatchObject({ signedIn: true })

    const headers = new Headers(fetchRpc.mock.lastCall?.[1].headers)
    expect(headers.get('Authorization')).toMatch(/^SAPISIDHASH /)
    expect(headers.get('User-Agent')).toContain('Chrome/')
    expect(headers.get('User-Agent')).not.toContain('Firefox/')
    expect(setUserAgent).not.toHaveBeenCalled()
    expect(fetchRpc.mock.lastCall?.[1]).toMatchObject({ credentials: 'include', redirect: 'error' })
  })

  it('tries the second account after an unauthorized first account and uses the verified index for subsequent RPCs', async () => {
    const { callAntigravityRpc, probeAntigravitySession } = await import('./antigravityClient')
    fetchRpc
      .mockResolvedValueOnce(Response.json([16, 'Unauthenticated'], { status: 401 }))
      .mockResolvedValueOnce(Response.json([null, ['pro', 'Google AI Pro']]))
      .mockResolvedValueOnce(Response.json([]))

    await expect(probeAntigravitySession('multi-account')).resolves.toMatchObject({
      signedIn: true, profile: { planId: 'pro' }
    })
    await callAntigravityRpc('multi-account', 'ListAvailableModels')
    expect(fetchRpc.mock.calls.map(([, request]) => new Headers(request.headers).get('X-Goog-AuthUser'))).toEqual(['0', '1', '1'])
  })

  it('preserves an explicitly selected account when it authenticates but has no Antigravity profile yet', async () => {
    const { probeAntigravitySession } = await import('./antigravityClient')
    fetchRpc.mockResolvedValueOnce(Response.json([]))

    await expect(probeAntigravitySession('explicit-account', '3')).resolves.toMatchObject({
      signedIn: false, reason: 'unauthorized', message: expect.stringContaining('未返回可验证的用户资料')
    })
    expect(fetchRpc).toHaveBeenCalledOnce()
    expect(new Headers(fetchRpc.mock.lastCall?.[1].headers).get('X-Goog-AuthUser')).toBe('3')
  })

  it('falls back past a stale preferred/saved authuser index when Google returns HTTP 401 for that index', async () => {
    const { getAntigravityAuthUser, probeAntigravitySession } = await import('./antigravityClient')
    savedAuthUsers.set('stale-index', { name: 'botark-antigravity-authuser', value: '0' })
    fetchRpc.mockImplementation(async (_url, request) => {
      const index = new Headers(request.headers).get('X-Goog-AuthUser')
      if (index !== '2') return Response.json([16, 'Unauthenticated'], { status: 401 })
      return Response.json(['second@example.com', ['pro', 'Google AI Pro']])
    })

    await expect(probeAntigravitySession('stale-index', '0')).resolves.toMatchObject({
      signedIn: true, profile: { email: 'second@example.com' }
    })
    expect(fetchRpc.mock.calls.map(([, request]) => new Headers(request.headers).get('X-Goog-AuthUser'))).toEqual(['0', '1', '2'])
    await expect(getAntigravityAuthUser('stale-index')).resolves.toBe('2')
  })

  it('treats an HTTP 200 JSPB error envelope as unauthorized instead of signing in with the error text as the email', async () => {
    const { probeAntigravitySession } = await import('./antigravityClient')
    fetchRpc.mockImplementation(async () => Response.json([
      16,
      'Request is missing required authentication credential.',
      [['type.googleapis.com/google.rpc.ErrorInfo', ['CREDENTIALS_MISSING', 'googleapis.com', []]]]
    ]))

    const probe = await probeAntigravitySession('http-200-error')
    expect(probe.signedIn).toBe(false)
    if (!probe.signedIn) expect(probe.message).toContain('HTTP 401')
  })

  it('explains when only document.cookie was pasted (signing cookie present, SID missing)', async () => {
    const { probeAntigravitySession } = await import('./antigravityClient')
    getCookies.mockImplementation(async (filter) =>
      filter.url === ANTIGRAVITY_API_ORIGIN ? [{ name: 'SAPISID', value: 'only-sapisid' }] : []
    )
    fetchRpc.mockImplementation(async () => Response.json([16, 'Unauthenticated'], { status: 401 }))

    const probe = await probeAntigravitySession('missing-sid')
    expect(probe.signedIn).toBe(false)
    if (!probe.signedIn) expect(probe.message).toContain('SID')
  })
})

describe('JspbStreamBodyParser', () => {
  it('parses identical events at every single-character split boundary, including escaped quotes and trailing backslashes', () => {
    const msg1 = { text: 'Hello "world" \\ path \\" end', nested: [[1, 2], { a: ']}' }], unicode: '你好 🚀' }
    const msg2 = [1, 'step', { raw: 'x\\' }]
    const wire = `  [\n [${JSON.stringify(msg1)},${JSON.stringify(msg2)}] , [0, "OK"] ] `
    const expected = [
      { kind: 'message', payload: msg1 },
      { kind: 'message', payload: msg2 },
      { kind: 'status', code: 0, message: 'OK' }
    ]
    for (let split = 1; split < wire.length; split++) {
      const parser = new JspbStreamBodyParser()
      const events = [...parser.push(wire.slice(0, split)), ...parser.push(wire.slice(split))]
      parser.finish()
      expect(events).toEqual(expected)
    }
  })

  it('rejects truncated, unbalanced, invalid wrapper, and oversized frames', () => {
    const truncated = new JspbStreamBodyParser()
    truncated.push('[[{"a":"abc\\')
    expect(() => truncated.finish()).toThrow('Truncated')

    const unbalanced = new JspbStreamBodyParser()
    expect(() => unbalanced.push('[[{"a":1]]')).toThrow('Unbalanced')

    const badWrapper = new JspbStreamBodyParser()
    expect(() => badWrapper.push('{"a":1}')).toThrow('Invalid Antigravity stream wrapper')

    const oversized = new JspbStreamBodyParser(16)
    expect(() => oversized.push('[[{"a":"' + 'x'.repeat(32) + '"}],[0,""]]')).toThrow('exceeds its size limit')
  })
})

describe('Antigravity turn streaming', () => {
  afterEach(() => {
    fetchRpc.mockReset()
    vi.unstubAllGlobals()
  })

  it.each([7, 0])('verifies the trailing gRPC status (%s) and releases the stream reader', async (status) => {
    const { sendAndStreamAntigravityMessage } = await import('./antigravityClient')
    const messageId = 'client-message-id'
    const input: unknown[] = [CORTEX_STEP_TYPE.USER_INPUT]
    const userInput: unknown[] = ['Same prompt']
    userInput[18] = messageId
    input[18] = userInput
    const reply: unknown[] = [CORTEX_STEP_TYPE.PLANNER_RESPONSE]
    reply[19] = ['Partial reply']
    const update: unknown[] = ['cascade', 'trajectory', CASCADE_RUN_STATUS.IDLE]
    update[6] = [[[0, 1], [input, reply], 2]]

    const cancelReader = vi.fn()
    const releaseReader = vi.fn()
    const frames = [
      new TextEncoder().encode(JSON.stringify([[[update]], [status, status ? 'Permission denied' : 'OK']]))
    ]
    fetchRpc.mockResolvedValueOnce(Response.json(['cascade']))
    fetchRpc.mockResolvedValueOnce({
      ok: true,
      headers: new Headers(),
      body: { getReader: () => ({
        read: async () => {
          const value = frames.shift()
          return { done: !value, value }
        },
        cancel: async () => { cancelReader() },
        releaseLock: releaseReader
      }) }
    } as unknown as Response)
    const events = vi.fn<(_event: import('./antigravityProtocol').AntigravityTurnEvent) => void>()
    expect(await sendAndStreamAntigravityMessage({
      accountId: 'account', conversationId: 'bot', clientMessageId: messageId, text: 'Same prompt', onEvent: events
    })).toEqual({ cascadeId: 'cascade', messageId })
    await vi.waitFor(() => expect(events.mock.lastCall?.[0]).toMatchObject(status ? {
      type: 'stream', messageId, done: true, text: '', error: { status: 403, message: 'Permission denied' }
    } : { type: 'stream', messageId, done: true, text: 'Partial reply' }))
    expect(events.mock.calls.every(([event]) => event.messageId === messageId)).toBe(true)
    expect(cancelReader).toHaveBeenCalledOnce()
    expect(releaseReader).toHaveBeenCalledOnce()
    expect(fetchRpc).toHaveBeenCalledTimes(2)
  })

  it('sends turn-2+ follow-ups accepted by the SendUserCascadeMessage server contract (#167)', async () => {
    const { sendAndStreamAntigravityMessage, setAntigravityAccountPrefs } = await import('./antigravityClient')
    const accountId = 'turn2-contract-account'
    setAntigravityAccountPrefs(accountId, { modelEnum: 7 })

    const validateFollowUp = (body: unknown): string | null => {
      const req = Array.isArray(body) ? body : null
      if (!req || typeof req[0] !== 'string' || !req[0]) return 'cascade_id is required'
      const messageText = req[1]
      const items = req[3]
      const deliveryStrategy = req[4]
      const continueExecution = req[5]
      const configOverrides = req[6]
      const clientMessageId = req[12]
      const hasText = typeof messageText === 'string' && messageText.trim().length > 0
      const hasItems = Array.isArray(items) && items.length > 0
      if (continueExecution === true) {
        return hasText || hasItems ? 'continue_execution cannot accompany message_text or items' : null
      }
      if (!hasText && !hasItems) return 'message_text or items is required'
      if (deliveryStrategy !== 1 && deliveryStrategy !== 2) return 'delivery_strategy must be set'
      if (
        hasText &&
        hasItems &&
        items.length === 1 &&
        Array.isArray(items[0]) &&
        items[0].length === 1 &&
        items[0][0] === messageText
      ) {
        return 'plain message_text must not be duplicated into items'
      }
      if (
        configOverrides != null &&
        (!Array.isArray(configOverrides) || typeof configOverrides[0] !== 'number' || configOverrides[0] <= 0)
      ) {
        return 'config_overrides.model must be a positive enum'
      }
      if (clientMessageId != null && typeof clientMessageId !== 'string') return 'client_message_id must be a string'
      return null
    }

    expect(validateFollowUp([
      'cas-1', 'Follow up', null, [['Follow up']], null, true, [7], null, null, null, null, null, 'msg-2'
    ])).toBeTruthy()

    const sentBodies: Array<{ method: string; body: unknown[] }> = []
    fetchRpc.mockImplementation(async (url, init) => {
      const method = url.split('/').pop()!
      const body = JSON.parse(String(init.body)) as unknown[]
      if (method === 'StartCascade') {
        sentBodies.push({ method, body })
        return Response.json(['cas-1'])
      }
      if (method === 'SendUserCascadeMessage') {
        sentBodies.push({ method, body })
        const violation = validateFollowUp(body)
        if (violation) {
          return Response.json([3, 'Request contains an invalid argument.'], { status: 400 })
        }
        return Response.json(['cas-1'])
      }
      if (method === 'StreamAgentStateUpdates') {
        const latest = sentBodies[sentBodies.length - 1]!
        const isStart = latest.method === 'StartCascade'
        const prompt = String(latest.body[1])
        const clientMessageId = String(isStart ? latest.body[13] : latest.body[12])
        const baseIndex = sentBodies.length === 1 ? 0 : (sentBodies.length - 1) * 2
        const input: unknown[] = [CORTEX_STEP_TYPE.USER_INPUT]
        const userInput: unknown[] = [null, prompt]
        userInput[18] = clientMessageId
        input[18] = userInput
        const reply: unknown[] = [CORTEX_STEP_TYPE.PLANNER_RESPONSE]
        reply[19] = [`Reply to: ${prompt}`]
        const update: unknown[] = ['cas-1', 'traj-1', CASCADE_RUN_STATUS.IDLE]
        update[6] = [[[baseIndex, baseIndex + 1], [input, reply], baseIndex + 2]]
        const wire = new TextEncoder().encode(JSON.stringify([[[update]], [0, 'OK']]))
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(wire)
            controller.close()
          }
        }), { status: 200 })
      }
      throw new Error(`Unexpected RPC ${method}`)
    })

    let cascadeId: string | undefined
    for (const [index, prompt] of ['Turn 1', 'Second turn', 'Third turn'].entries()) {
      const messageId = `msg-${index + 1}`
      const events = vi.fn<(_event: import('./antigravityProtocol').AntigravityTurnEvent) => void>()
      const ack = await sendAndStreamAntigravityMessage({
        accountId,
        conversationId: 'bot-1to1',
        sessionId: cascadeId,
        clientMessageId: messageId,
        text: prompt,
        onEvent: events
      })
      cascadeId = ack.cascadeId
      expect(cascadeId).toBe('cas-1')
      await vi.waitFor(() => {
        expect(events.mock.lastCall?.[0]).toMatchObject({
          type: 'stream',
          messageId,
          sessionId: 'cas-1',
          done: true,
          text: `Reply to: ${prompt}`
        })
      })
    }

    expect(sentBodies.map((entry) => entry.method)).toEqual([
      'StartCascade',
      'SendUserCascadeMessage',
      'SendUserCascadeMessage'
    ])
    for (const followUp of sentBodies.slice(1)) {
      expect(validateFollowUp(followUp.body)).toBeNull()
    }
    setAntigravityAccountPrefs(accountId, { modelEnum: undefined })
  })

  it('does not retry SendUserCascadeMessage when the server rejects it with gRPC 3', async () => {
    const { sendAndStreamAntigravityMessage } = await import('./antigravityClient')
    fetchRpc.mockResolvedValue(Response.json([3, 'Request contains an invalid argument.'], { status: 400 }))
    const events = vi.fn<(_event: import('./antigravityProtocol').AntigravityTurnEvent) => void>()

    await expect(sendAndStreamAntigravityMessage({
      accountId: 'grpc3-account',
      conversationId: 'bot-1to1',
      sessionId: 'cas-1',
      clientMessageId: 'msg-2',
      text: 'Follow up',
      onEvent: events
    })).rejects.toMatchObject({
      name: 'AntigravityRpcError',
      status: 400,
      grpcCode: 3,
      message: 'Request contains an invalid argument.'
    })
    expect(fetchRpc).toHaveBeenCalledOnce()
    expect(events.mock.lastCall?.[0]).toMatchObject({ type: 'activity', activityCode: 'idle', busy: false })
  })
})
