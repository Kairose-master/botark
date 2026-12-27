import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CREDENTIAL_PASSWORD_MASK,
  type CredentialApprovalDecisionView,
  type CredentialVaultBridge,
  type CredentialVaultStateView
} from '@shared/credentialVault'
import { DecisionInbox } from '@/components/workspace/DecisionInbox'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot } from '@/types'
import {
  createCredentialDecisionSource,
  credentialDecisionSourceName,
  mapCredentialApprovalToDecision
} from './credentialDecisionSource'
import { createDecisionSourceRegistry, toMobileSyncedDecision, type DecisionItem } from './decisionsModel'

const NOW = 1_800_000_060_000
const originalLocale = usePrefsStore.getState().locale
const originalBots = useBotStore.getState().bots

const BOT: Bot = {
  id: 'bot_research',
  name: 'Research Assistant',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc_1'],
  activeAccountId: 'acc_1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

function sampleCard(): CredentialApprovalDecisionView {
  return {
    id: 'credential:req_1',
    callerLabel: 'Room · Vendor Review',
    botId: 'bot_research',
    accountId: 'acc_1',
    roomId: 'room_1',
    entryId: 'local:entry_1',
    entryName: 'Acme Portal',
    username: 'alice@example.com',
    passwordMasked: CREDENTIAL_PASSWORD_MASK,
    targetOrigin: 'https://login.example.com',
    targetDomain: 'login.example.com',
    submit: false,
    createdAtMs: NOW - 5_000,
    expiresAtMs: NOW + 55_000,
    status: 'pending'
  }
}

function baseState(decisions: CredentialApprovalDecisionView[] = []): CredentialVaultStateView {
  return {
    lockState: 'unlocked',
    activeProvider: 'local',
    keychainAvailable: true,
    keychainUnlockEnabled: false,
    idleTimeoutMs: 900_000,
    localConfigured: true,
    localEntryCount: 1,
    bitwarden: { configured: false, serverUrl: 'https://vault.bitwarden.com', email: '' },
    kdbx: { configured: false, hasKeyFile: false, writesEnabled: false },
    entries: [],
    bitwardenEntryCount: 0,
    kdbxEntryCount: 0,
    decisions
  }
}

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
  useBotStore.setState({ bots: originalBots })
  vi.unstubAllGlobals()
})

describe('credentialDecisionSource', () => {
  it('maps credential autofill cards with bot name, domain, username, and masked password only', () => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ bots: [BOT] })
    const item = mapCredentialApprovalToDecision(sampleCard(), NOW)
    expect(item).toMatchObject({
      id: 'credential:req_1',
      source: 'internal',
      botId: 'bot_research',
      roomId: 'room_1',
      accountId: 'acc_1',
      platformId: 'hermes',
      status: 'pending'
    })
    expect(item.title).toContain('Research Assistant')
    expect(item.title).toContain('Acme Portal')
    expect(item.title).toContain('login.example.com')
    expect(item.detail).toContain('alice@example.com')
    expect(item.detail).toContain(CREDENTIAL_PASSWORD_MASK)
    expect(item.detail).not.toContain('any-plaintext-secret')
    expect(item.options.map((o) => o.id)).toEqual(['allow_once', 'deny'])
    expect(credentialDecisionSourceName(item)).toContain('Room · Vendor Review')
  })

  it('localizes credential approval cards across all six locales in DecisionInbox', () => {
    useBotStore.setState({ bots: [BOT] })
    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    usePrefsStore.setState({ locale: 'en' })
    const english = mapCredentialApprovalToDecision(sampleCard(), NOW).title
    for (const locale of locales) {
      usePrefsStore.setState({ locale })
      const item = mapCredentialApprovalToDecision(sampleCard(), NOW)
      expect(item.title).toContain('Research Assistant')
      expect(item.title).toContain('Acme Portal')
      if (locale !== 'en') expect(item.title, locale).not.toBe(english)
      const html = renderToStaticMarkup(
        createElement(DecisionInbox, {
          items: [item],
          onDecide: async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'allow_once' }),
          sourceName: (row) => credentialDecisionSourceName(row),
          now: NOW
        })
      )
      expect(html).toContain('Research Assistant')
      expect(html).toContain('data-decision-option="allow_once"')
      expect(html).toContain('data-decision-option="deny"')
    }
  })

  it('lists and decides credential approvals via the credentialVault bridge', async () => {
    const request = vi.fn<CredentialVaultBridge['request']>(async (req) => {
      if (req.op === 'listPendingDecisions') return baseState([sampleCard()])
      if (req.op === 'decideApproval') {
        return { ...baseState(), decisionResult: { ok: true, optionId: req.optionId } }
      }
      return baseState()
    })
    vi.stubGlobal('window', { electron: { credentialVault: { request } } })

    const registry = createDecisionSourceRegistry([createCredentialDecisionSource()])
    const items = await registry.list()
    expect(items).toHaveLength(1)
    const outcome = await registry.decide(items[0] as DecisionItem, 'allow_once', NOW)
    expect(outcome).toEqual({ ok: true, status: 'resolved', optionId: 'allow_once' })
    expect(request).toHaveBeenCalledWith({ op: 'decideApproval', decisionId: 'credential:req_1', optionId: 'allow_once' })
  })

  it('maps KeePass write cards (create & overwrite) with masked metadata only and keeps secrets/paths out of desktop and mobile snapshots', () => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ bots: [BOT] })
    const canary = 'CANARY-WRITE-SECRET-DO-NOT-LEAK'
    const createCard: CredentialApprovalDecisionView = {
      ...sampleCard(),
      id: 'credential:kdbx_write_1',
      kind: 'kdbx_write',
      entryId: '',
      entryName: 'New SaaS Login',
      username: 'agent@saas.example',
      targetOrigin: 'https://saas.example.com',
      targetDomain: 'saas.example.com',
      kdbxWrite: {
        mode: 'create',
        databaseFileName: 'Team.kdbx',
        groupPath: 'Root/Accounts',
        url: 'https://saas.example.com/login',
        changedFields: ['Title', 'UserName', 'Password', 'URL'],
        passwordChanged: true
      }
    }
    const item = mapCredentialApprovalToDecision(createCard, NOW)
    expect(item.title).toContain('Research Assistant')
    expect(item.title).toContain('New SaaS Login')
    expect(item.title).toContain('Team.kdbx')
    expect(item.detail).toContain('Root/Accounts')
    expect(item.detail).toContain('Create new entry')
    expect(item.detail).toContain('agent@saas.example')
    expect(item.detail).toContain('https://saas.example.com/login')
    expect(item.detail).toContain(CREDENTIAL_PASSWORD_MASK)
    expect(item.detail).not.toContain(canary)
    expect(item.options.map((o) => o.id)).toEqual(['allow_once', 'deny'])

    const mobile = toMobileSyncedDecision(item)
    const mobileJson = JSON.stringify(mobile)
    expect(mobileJson).toContain('Team.kdbx')
    expect(mobileJson).toContain('Root/Accounts')
    expect(mobileJson).toContain(CREDENTIAL_PASSWORD_MASK)
    expect(mobileJson).not.toContain(canary)
    expect(mobileJson).not.toContain('/Users/')

    const updateItem = mapCredentialApprovalToDecision(
      {
        ...createCard,
        id: 'credential:kdbx_write_2',
        entryId: 'kdbx:1111',
        kdbxWrite: { ...createCard.kdbxWrite!, mode: 'update', changedFields: ['Password'] }
      },
      NOW
    )
    expect(updateItem.title).toContain('overwrite')
    expect(updateItem.detail).toContain('Overwrite existing entry')

    // Metadata-only update (password unchanged): no masked password row or password copy.
    const metaOnly = mapCredentialApprovalToDecision(
      {
        ...createCard,
        id: 'credential:kdbx_write_3',
        entryId: 'kdbx:1111',
        kdbxWrite: { ...createCard.kdbxWrite!, mode: 'update', changedFields: ['UserName', 'URL'], passwordChanged: false }
      },
      NOW
    )
    expect(metaOnly.detail).not.toContain(CREDENTIAL_PASSWORD_MASK)
    expect(metaOnly.detail).not.toContain('Password is written directly')
    expect(metaOnly.detail).toContain('Overwrite existing entry')

    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    const englishTitle = item.title
    const englishDetail = item.detail
    for (const locale of locales) {
      usePrefsStore.setState({ locale })
      const localized = mapCredentialApprovalToDecision(createCard, NOW)
      if (locale !== 'en') {
        expect(localized.title, locale).not.toBe(englishTitle)
        expect(localized.detail, locale).not.toBe(englishDetail)
      }
      expect(localized.title).toContain('Team.kdbx')
      const html = renderToStaticMarkup(
        createElement(DecisionInbox, {
          items: [localized],
          onDecide: async () => ({ ok: true as const, status: 'resolved' as const, optionId: 'allow_once' }),
          sourceName: (row) => credentialDecisionSourceName(row),
          now: NOW
        })
      )
      expect(html).toContain('Team.kdbx')
      expect(html).not.toContain(canary)
      expect(html).toContain('data-decision-option="allow_once"')
      expect(html).toContain('data-decision-option="deny"')
    }
  })
})
