import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateDispatchToken, hashDispatchToken } from './dispatchServer'

const mocks = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userDataDir }
}))

import { loadDispatchMcpConfig, sanitizeDispatchTargets, saveDispatchMcpConfig } from './dispatchStore'

describe('dispatchStore', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'botark-dispatch-store-'))
    mocks.userDataDir = dir
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('defaults to an empty allowlist with safe category policies (send=ask, manage/file/credentials/payment=deny)', () => {
    const cfg = loadDispatchMcpConfig()
    expect(cfg.allowedTargets).toEqual([])
    expect(cfg.tokens).toEqual([])
    expect(cfg.categoryPolicies).toEqual({
      read: 'allow',
      send: 'ask',
      manage: 'deny',
      tools: 'ask',
      file: 'deny',
      credentials: 'deny',
      payment: 'deny'
    })
  })

  it('migrates legacy single-token config and confirmEachTask into a default token entry and category policy', async () => {
    const { writeFile } = await import('node:fs/promises')
    const legacyHash = hashDispatchToken('legacy-single-token-123456')
    await writeFile(
      join(dir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        tokenSha256: legacyHash,
        tokenCreatedAtMs: 999,
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
        confirmEachTask: false
      }),
      'utf8'
    )
    const cfg = loadDispatchMcpConfig()
    expect(cfg.categoryPolicies.send).toBe('allow')
    expect(cfg.tokens).toEqual([
      {
        id: 'default',
        label: 'Default',
        kind: 'default',
        tokenSha256: legacyHash,
        createdAtMs: 999,
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
      }
    ])
  })

  it('persists multiple named scoped tokens as SHA-256 hashes only and preserves revocation state', async () => {
    const rawToken = generateDispatchToken()
    saveDispatchMcpConfig({
      allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
      categoryPolicies: {
        read: 'allow',
        send: 'ask',
        manage: 'deny',
        tools: 'ask',
        file: 'deny',
        credentials: 'allow',
        payment: 'ask'
      },
      tokens: [
        {
          id: 'tok_named_1',
          label: 'Claude Desktop',
          kind: 'named',
          tokenSha256: hashDispatchToken(rawToken),
          createdAtMs: 1000,
          allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
          revokedAtMs: 2000
        }
      ]
    })
    const raw = await readFile(join(dir, 'botark-dispatch-mcp.json'), 'utf8')
    expect(raw).not.toContain(rawToken)
    const loaded = loadDispatchMcpConfig()
    expect(loaded.tokens).toHaveLength(1)
    expect(loaded.tokens[0]).toMatchObject({
      id: 'tok_named_1',
      label: 'Claude Desktop',
      revokedAtMs: 2000,
      allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
    })
    // Hard-denied categories are always forced back to deny on load.
    expect(loaded.categoryPolicies.credentials).toBe('deny')
    expect(loaded.categoryPolicies.payment).toBe('deny')
  })

  it('persists only the token hash, allowlist, and category policies with 0600 permissions', async () => {
    const { stat } = await import('node:fs/promises')
    const token = generateDispatchToken()
    saveDispatchMcpConfig({
      tokenSha256: hashDispatchToken(token),
      tokenCreatedAtMs: 12345,
      allowedTargets: [
        { accountId: ' acc-1 ', agentId: ' agent-1 ' },
        { accountId: 'acc-1', agentId: 'agent-1' }
      ],
      confirmEachTask: true
    })

    const filePath = join(dir, 'botark-dispatch-mcp.json')
    const raw = await readFile(filePath, 'utf8')
    expect(raw).not.toContain(token)
    if (process.platform !== 'win32') expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    const parsed = JSON.parse(raw)
    expect(parsed).toEqual({
      tokens: [
        {
          id: 'default',
          label: 'Default',
          kind: 'default',
          tokenSha256: hashDispatchToken(token),
          createdAtMs: 12345,
          allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
        }
      ],
      allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
      categoryPolicies: {
        read: 'allow',
        send: 'ask',
        manage: 'deny',
        tools: 'ask',
        file: 'deny',
        credentials: 'deny',
        payment: 'deny'
      },
      tunnelMode: 'quick',
      namedTunnel: { publicUrl: '', persistent: true },
      cloudflareAccess: { enabled: false, teamDomain: '', audience: '' },
      tailscale: { serveHttps: false, httpsPort: 443 }
    })
    expect(loadDispatchMcpConfig()).toEqual(parsed)
  })

  it('persists tailscale tunnel mode and sanitizes invalid tailscale serve options', () => {
    saveDispatchMcpConfig({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 8443 }
    })
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 8443 }
    })

    saveDispatchMcpConfig({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 99_999 }
    })
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 443 }
    })
  })

  it('drops malformed allowlist entries', () => {
    expect(
      sanitizeDispatchTargets([
        null,
        { accountId: '', agentId: 'a' },
        { accountId: 'acc', agentId: 12 },
        { accountId: 'acc:bad', agentId: 'a' },
        { accountId: 'acc', agentId: 'ok' }
      ])
    ).toEqual([{ accountId: 'acc', agentId: 'ok' }])
  })
})
