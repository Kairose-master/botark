import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

let releaseDelegated: (() => void) | undefined
let delegatedSignal: AbortSignal | undefined
let lastSentTaskText = ''

vi.mock('@main/grok/grokRpc', () => ({
  runGrokRpc: vi.fn(async (req: { op: string; method?: string; text?: string }, signal?: AbortSignal) => {
    if (req.op === 'listAgents') {
      return {
        ok: true,
        data: {
          agents: [
            { agentId: 'agent-research', name: 'Research Bot' },
            { agentId: 'agent-private', name: 'Private Bot' }
          ]
        }
      }
    }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_e2e' } }
    if (req.op === 'sendUserMessage') {
      lastSentTaskText = req.text ?? ''
      return { ok: true }
    }
    if (req.op === 'watchUntilReply') {
      if (lastSentTaskText === 'runaway') {
        delegatedSignal = signal
        return new Promise((_resolve, reject) => {
          releaseDelegated = () => reject(new DOMException('Aborted', 'AbortError'))
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
      return { ok: true, data: { messages: [{ text: 'reply:ok' }] } }
    }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { getActiveRunsRegistry, resetDispatchRuntimeForTests } from '@main/mcp/dispatchRuntimeBridge'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_RUN_EVENT_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse,
  type DispatchRunLifecycleEvent
} from '@shared/dispatchMcp'
import type { CollabRoom } from '@/rooms/model'
import { projectRoomMessagesPage, projectRoomSnapshots } from '@/services/dispatchRuntimeBridge'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-phase3-caller', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

const RESEARCH_MEMBER = {
  botId: 'bot-research',
  accountId: 'acc-1',
  platform: 'grok' as const,
  name: 'Research Bot',
  agentId: 'agent-research',
  sessionId: 'sess-internal',
  cursor: 9
}

const PRIVATE_MEMBER = {
  botId: 'bot-private',
  accountId: 'acc-1',
  platform: 'grok' as const,
  name: 'Private Bot',
  agentId: 'agent-private',
  cursor: 3
}

function buildRooms(): CollabRoom[] {
  return [
    {
      id: 'room-solo',
      title: 'Solo Research',
      mode: 'auto',
      limit: 6,
      brief: 'brief',
      createdAt: 1_700_000_000_000,
      branchOrigin: { parentRoomId: 'parent-room', parentMessageId: 'pm-1', branchedAtMessageCount: 1, branchedAt: 1 },
      slackChannel: 'C0TOPSECRET',
      members: [RESEARCH_MEMBER],
      messages: [
        { id: 'p-1', author: 'User', text: 'Draft the launch brief', createdAt: 1_700_000_000_001 },
        { id: 'p-2', author: 'Research Bot', authorBotId: 'bot-research', text: '[TOOL]{"name":"read_file","args":{}}', localOnly: true, createdAt: 1_700_000_000_002 },
        { id: 'p-3', author: 'Tool', text: 'PRIVATE FILE BODY', createdAt: 1_700_000_000_003 },
        { id: 'p-4', author: 'Research Bot', authorBotId: 'bot-research', text: '[TOOL]{"name":"request_secret","args":{}}', localOnly: true, createdAt: 1_700_000_000_004 },
        { id: 'p-5', author: 'BotArk', notice: true, text: 'Internal notice', createdAt: 1_700_000_000_005 },
        { id: 'p-6', author: 'Research Bot', authorBotId: 'bot-research', text: 'Image data:image/png;base64,iVBORw0KGgo= and api_key=sk-live-1234567890abcd', createdAt: 1_700_000_000_006 },
        { id: 'p-7', author: 'Research Bot', authorBotId: 'bot-research', text: 'Final brief ready.', createdAt: 1_700_000_000_007 }
      ]
    },
    {
      id: 'room-mixed',
      title: 'Mixed Room',
      mode: 'manual',
      limit: 6,
      brief: '',
      members: [RESEARCH_MEMBER, PRIVATE_MEMBER],
      messages: [{ id: 'x-1', author: 'User', text: 'Secret mixed-room brief', createdAt: 1_700_000_000_010 }]
    }
  ]
}

describe('E2E: Dispatch MCP Phase 3 rooms, live runs & stop_run (#219)', () => {
  const clients: Client[] = []
  let rooms: CollabRoom[] = []
  let runningRooms = new Set<string>()
  let stoppedRuns: DispatchRendererRuntimeRequest[] = []
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let originalSend: ((channel: string, ...args: unknown[]) => void) | undefined

  function pushRunEvent(event: DispatchRunLifecycleEvent): void {
    electronHarness.ipcListeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.(
      { sender: win.webContents, senderFrame: win.webContents.mainFrame },
      event
    )
  }

  beforeEach(() => {
    electronHarness.reset()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    releaseDelegated = undefined
    delegatedSignal = undefined
    lastSentTaskText = ''
    rooms = buildRooms()
    runningRooms = new Set(['room-solo', 'room-mixed'])
    stoppedRuns = []
    win = electronHarness.ensurePrimaryWindow()

    // Simulate the renderer bridge: answer main -> renderer runtime requests using the real projections.
    originalSend = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel: string, ...args: unknown[]) => {
      originalSend?.(channel, ...args)
      if (channel !== DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL) return
      const [requestId, request] = args as [string, DispatchRendererRuntimeRequest]
      let response: DispatchRendererRuntimeResponse
      if (request.op === 'list_rooms') {
        response = {
          op: 'list_rooms',
          ok: true,
          rooms: projectRoomSnapshots(rooms, { 'acc-1': { id: 'acc-1', platformId: 'grok', displayName: 'Grok', handle: 'grok', status: 'online' } })
        }
      } else if (request.op === 'get_room_messages') {
        response = {
          op: 'get_room_messages',
          ok: true,
          page: projectRoomMessagesPage(rooms, request.roomId, request.before ? { before: request.before } : {})
        }
      } else {
        stoppedRuns.push(request)
        const wasRunning = request.kind === 'room' && Boolean(request.roomId && runningRooms.delete(request.roomId))
        response = { op: 'stop_run', ok: true, stopped: wasRunning }
      }
      queueMicrotask(() => {
        electronHarness.ipcListeners.get(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL)?.(
          { sender: win.webContents, senderFrame: win.webContents.mainFrame },
          requestId,
          response
        )
      })
    }

    setDispatchTunnelEnabled(false)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(async () => {
    if (originalSend) win.webContents.send = originalSend
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    setDispatchApprovalTimeoutMs(60_000)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('enforces scope isolation, redaction, live runs visibility, stop_run approval, and audit logging end to end', async () => {
    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-research' },
        { accountId: 'acc-1', agentId: 'agent-private' }
      ]
    })
    const issued = await ipc({
      op: 'issueToken',
      label: 'Research Only',
      targets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
    })
    const narrowTokenId = issued.issuedToken!.id
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const fullClient = await connectMcp(mcpUrl, started.token!)
    const narrowClient = await connectMcp(mcpUrl, issued.issuedToken!.token)
    clients.push(fullClient, narrowClient)

    // 1. list_rooms: narrow token cannot see the mixed-member room; no internal ids leak.
    const narrowRooms = parseResult(await narrowClient.callTool({ name: 'list_rooms', arguments: {} }))
    expect((narrowRooms['rooms'] as Array<{ roomId: string }>).map((r) => r.roomId)).toEqual(['room-solo'])
    expect(JSON.stringify(narrowRooms)).not.toContain('parent-room')
    expect(JSON.stringify(narrowRooms)).not.toContain('C0TOPSECRET')
    expect(JSON.stringify(narrowRooms)).not.toContain('sess-internal')
    expect(JSON.stringify(narrowRooms)).not.toContain('agent-research')

    const fullRooms = parseResult(await fullClient.callTool({ name: 'list_rooms', arguments: {} }))
    expect((fullRooms['rooms'] as Array<{ roomId: string }>).map((r) => r.roomId)).toEqual(['room-solo', 'room-mixed'])

    // 2. get_room_messages: exclusions, redaction, pagination, and scope denial.
    const page = parseResult(await narrowClient.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-solo', limit: 10 } }))
    const pageMessages = page['messages'] as Array<{ id: string; text: string }>
    expect(pageMessages.map((m) => m.id)).toEqual(['p-1', 'p-6', 'p-7'])
    expect(pageMessages[1]!.text).toBe('Image [inline file] and api_key=[REDACTED]')
    expect(JSON.stringify(page)).not.toContain('PRIVATE FILE BODY')
    expect(JSON.stringify(page)).not.toContain('request_secret')
    expect(page['has_more']).toBe(false)

    const paged = parseResult(await narrowClient.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-solo', limit: 1, before: 'p-7' } }))
    expect((paged['messages'] as Array<{ id: string }>).map((m) => m.id)).toEqual(['p-6'])
    expect(paged['has_more']).toBe(true)
    expect(paged['next_before']).toBe('p-6')

    const deniedRoom = await narrowClient.callTool({ name: 'get_room_messages', arguments: { room_id: 'room-mixed' } })
    expect(deniedRoom.isError).toBe(true)
    expect(parseResult(deniedRoom)['error']).toBe('room_not_found')

    // 3. Renderer pushes live runs; list_active_runs filters strictly by scope.
    pushRunEvent({
      op: 'upsert',
      run: { runId: 'room:room-solo', kind: 'room', botId: 'bot-research', botName: 'Research Bot', platformId: 'grok', accountId: 'acc-1', agentId: 'agent-research', roomId: 'room-solo', phase: 'streaming' }
    })
    pushRunEvent({
      op: 'upsert',
      run: { runId: 'room:room-mixed', kind: 'room', botId: 'bot-research', botName: 'Research Bot', platformId: 'grok', accountId: 'acc-1', agentId: 'agent-research', roomId: 'room-mixed', phase: 'streaming' }
    })

    const narrowRuns = parseResult(await narrowClient.callTool({ name: 'list_active_runs', arguments: {} }))
    expect((narrowRuns['runs'] as Array<{ runId: string }>).map((r) => r.runId)).toEqual(['room:room-solo'])
    const fullRuns = parseResult(await fullClient.callTool({ name: 'list_active_runs', arguments: {} }))
    expect((fullRuns['runs'] as Array<{ runId: string }>).map((r) => r.runId).sort()).toEqual(['room:room-mixed', 'room:room-solo'])

    // 4. stop_run keeps manage=deny by default and opens zero Decision Inbox cards.
    const denyDefault = await narrowClient.callTool({ name: 'stop_run', arguments: { run_id: 'room:room-solo' } })
    expect(denyDefault.isError).toBe(true)
    expect(parseResult(denyDefault)['error']).toBe('policy_denied')
    expect((await ipc({ op: 'listPendingDecisions' })).decisions ?? []).toHaveLength(0)

    // 5. With manage=ask, out-of-scope runs are rejected pre-flight without a card.
    await ipc({ op: 'setCategoryPolicy', category: 'manage', policy: 'ask' })
    const outOfScopeStop = await narrowClient.callTool({ name: 'stop_run', arguments: { run_id: 'room:room-mixed' } })
    expect(outOfScopeStop.isError).toBe(true)
    expect(parseResult(outOfScopeStop)['error']).toBe('run_not_found')
    expect((await ipc({ op: 'listPendingDecisions' })).decisions ?? []).toHaveLength(0)
    expect(stoppedRuns).toHaveLength(0)

    // 6. In-scope stop opens a Decision Inbox card; approving aborts the room run via the renderer.
    const stopPending = narrowClient.callTool({ name: 'stop_run', arguments: { run_id: 'room:room-solo' } })
    let cardId = ''
    await vi.waitFor(async () => {
      const cards = (await ipc({ op: 'listPendingDecisions' })).decisions ?? []
      expect(cards).toHaveLength(1)
      cardId = cards[0]!.id
    })
    await ipc({ op: 'decideApproval', decisionId: cardId, optionId: 'allow_once' })
    const stopResult = parseResult(await stopPending)
    expect(stopResult).toMatchObject({ ok: true, run_id: 'room:room-solo', stopped: true })
    expect(stoppedRuns).toHaveLength(1)
    expect(stoppedRuns[0]).toMatchObject({ op: 'stop_run', runId: 'room:room-solo', kind: 'room', roomId: 'room-solo' })
    expect(getActiveRunsRegistry().get('room:room-solo')).toBeUndefined()

    // 7. A delegated task appears in list_active_runs and stop_run aborts it locally.
    await ipc({ op: 'setCategoryPolicy', category: 'manage', policy: 'allow' })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const delegated = narrowClient.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'runaway' }
    })
    let delegatedRunId = ''
    await vi.waitFor(async () => {
      const runs = parseResult(await narrowClient.callTool({ name: 'list_active_runs', arguments: {} }))['runs'] as Array<{ runId: string }>
      const match = runs.find((r) => r.runId.startsWith('dispatch:'))
      expect(match).toBeDefined()
      delegatedRunId = match!.runId
    })
    const stopDelegated = parseResult(await narrowClient.callTool({ name: 'stop_run', arguments: { run_id: delegatedRunId } }))
    expect(stopDelegated).toMatchObject({ ok: true, stopped: true })
    expect(delegatedSignal?.aborted).toBe(true)
    expect(parseResult(await delegated)['status']).toBe('failed')
    await vi.waitFor(() => expect(getActiveRunsRegistry().size).toBe(1)) // only room:room-mixed remains
    releaseDelegated?.()

    // 8. Audit log records redacted metadata with no message bodies and 0600 permissions.
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    for (const tool of ['list_rooms', 'get_room_messages', 'list_active_runs', 'stop_run']) {
      expect(audit.some((entry) => entry.tool === tool)).toBe(true)
    }
    const auditJson = JSON.stringify(audit)
    expect(auditJson).not.toContain('Draft the launch brief')
    expect(auditJson).not.toContain('Final brief ready')
    expect(auditJson).not.toContain('sk-live-1234567890abcd')
    const auditPath = join(electronHarness.userDataDir, 'botark-dispatch-audit.json')
    if (process.platform !== 'win32') expect((await stat(auditPath)).mode & 0o777).toBe(0o600)
    expect(await readFile(auditPath, 'utf8')).not.toContain('Final brief ready')

    // 9. Revoking the narrow token immediately blocks new calls.
    await ipc({ op: 'revokeToken', tokenId: narrowTokenId })
    await expect(narrowClient.callTool({ name: 'list_rooms', arguments: {} })).rejects.toThrow(/token_revoked|401/)
  })
})
