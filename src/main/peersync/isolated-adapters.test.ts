import { describe, expect, it } from 'vitest'
import { PLATFORMS } from '../../adapters/platforms'
import {
  assertIsolatedAdapter,
  createIsolatedModel,
  isolatedAdapterReason,
  listIsolatedAdapterSupport,
  listIsolatedBotCatalog
} from './isolated-adapters'

const EXCLUDED = PLATFORMS.map((platform) => platform.id).filter((id) => id !== 'gemini')

describe('PeerSync isolated adapters', () => {
  it('opts in only Gemini and rejects every other adapter with a reason', () => {
    const support = listIsolatedAdapterSupport()
    expect(support.map((item) => item.platformId).sort()).toEqual([...PLATFORMS.map((item) => item.id)].sort())
    expect(support.find((item) => item.platformId === 'gemini')).toMatchObject({ supported: true, reason: null })
    for (const platformId of EXCLUDED) {
      const reason = isolatedAdapterReason(platformId)
      expect(reason, platformId).toEqual(expect.any(String))
      expect(reason!.length).toBeGreaterThan(10)
      expect(() => assertIsolatedAdapter(platformId)).toThrow(reason!)
      expect(() => createIsolatedModel(platformId, 'acct-1')).toThrow(/tools|session|thread|agent|history|feed|conversation|CLI|poll/i)
    }
    expect(() => createIsolatedModel('not-a-platform', 'acct-1')).toThrow(/not registered/)
  })

  it('never falls back from an unsupported adapter onto Gemini', () => {
    expect(() => createIsolatedModel('hermes', 'acct-1')).toThrow(/Hermes/)
    expect(() => createIsolatedModel('gemini-web', 'acct-1')).toThrow(/Gemini Web/)
    expect(isolatedAdapterReason('gemini')).toBeNull()
  })

  it('lists Gemini accounts for attach and keeps unsupported adapters visible', async () => {
    const catalog = await listIsolatedBotCatalog(async () => ['gemini-a'])
    expect(catalog.supported).toEqual([{
      platformId: 'gemini',
      name: expect.any(String),
      accounts: [{ id: 'gemini-a', label: 'gemini-a' }]
    }])
    expect(catalog.unsupported.map((item) => item.platformId).sort()).toEqual([...EXCLUDED].sort())
    expect(catalog.unsupported.every((item) => item.reason.length > 0)).toBe(true)
  })
})
