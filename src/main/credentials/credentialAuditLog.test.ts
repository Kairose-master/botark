import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialAuditLog } from './credentialAuditLog'

describe('CredentialAuditLog', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-cred-audit-'))
    filePath = join(dir, 'audit.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('persists bounded, redacted 0600 audit entries with origin-only URLs', () => {
    const log = new CredentialAuditLog({ filePath, maxEntries: 3, now: () => 1_700_000_000_000 })
    for (let i = 0; i < 5; i++) {
      log.record({
        action: 'autofill',
        provider: 'local',
        entryId: `entry-${i}`,
        entryName: `Portal password=SuperSecret123! ${i}`,
        botId: 'bot-1',
        accountId: 'acc-1',
        targetOrigin: `https://login.example.com/auth?token=SuperSecret123!#frag`,
        decision: 'approved'
      })
    }
    const entries = log.list(10)
    expect(entries).toHaveLength(3)
    expect(entries[0]!.entryId).toBe('entry-4')
    expect(entries[0]!.targetOrigin).toBe('https://login.example.com')
    const serialized = JSON.stringify(entries)
    expect(serialized).not.toContain('SuperSecret123!')
    expect(serialized).not.toContain('#frag')

    const rawDisk = readFileSync(filePath, 'utf8')
    expect(rawDisk).not.toContain('SuperSecret123!')
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    log.clear()
    expect(log.list()).toEqual([])
  })
})
