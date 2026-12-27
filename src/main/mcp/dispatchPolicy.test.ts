import { describe, expect, it } from 'vitest'
import {
  classifyDispatchToolCategory,
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  effectiveDispatchTargets,
  isHardDeniedDispatchCategory,
  resolveDispatchCategoryPolicy,
  sanitizeDispatchCategoryPolicies
} from './dispatchPolicy'

describe('dispatch category policy engine', () => {
  it('uses safe defaults: read=allow, send/tools=ask, manage/file/credentials/payment=deny', () => {
    expect(DEFAULT_DISPATCH_CATEGORY_POLICIES).toEqual({
      read: 'allow',
      send: 'ask',
      manage: 'deny',
      tools: 'ask',
      file: 'deny',
      credentials: 'deny',
      payment: 'deny'
    })
    expect(sanitizeDispatchCategoryPolicies(undefined)).toEqual(DEFAULT_DISPATCH_CATEGORY_POLICIES)
  })

  it('migrates legacy confirmEachTask into the send policy when no explicit policy exists', () => {
    expect(sanitizeDispatchCategoryPolicies(undefined, true).send).toBe('ask')
    expect(sanitizeDispatchCategoryPolicies(undefined, false).send).toBe('allow')
    expect(sanitizeDispatchCategoryPolicies({ send: 'deny' }, false).send).toBe('deny')
    expect(sanitizeDispatchCategoryPolicies({ send: 'allow' }, true).send).toBe('allow')
  })

  it('hard-denies credentials and payment regardless of stored or requested values', () => {
    expect(isHardDeniedDispatchCategory('credentials')).toBe(true)
    expect(isHardDeniedDispatchCategory('payment')).toBe(true)
    expect(isHardDeniedDispatchCategory('read')).toBe(false)

    const tampered = sanitizeDispatchCategoryPolicies({
      read: 'invalid',
      send: 'allow',
      manage: 'ask',
      file: 'allow',
      credentials: 'allow',
      payment: 'ask'
    })
    expect(tampered).toEqual({
      read: 'allow',
      send: 'allow',
      manage: 'ask',
      tools: 'ask',
      file: 'allow',
      credentials: 'deny',
      payment: 'deny'
    })
    expect(resolveDispatchCategoryPolicy(tampered, 'credentials')).toBe('deny')
    expect(resolveDispatchCategoryPolicy(tampered, 'payment')).toBe('deny')
  })

  it('falls back to deny for unknown policy values on non-read categories', () => {
    const sanitized = sanitizeDispatchCategoryPolicies({ send: 'bogus', manage: 123, file: null })
    expect(sanitized.send).toBe('ask')
    expect(sanitized.manage).toBe('deny')
    expect(sanitized.file).toBe('deny')
  })

  it('classifies built-in and future tools into safe categories', () => {
    expect(classifyDispatchToolCategory('list_agents')).toBe('read')
    expect(classifyDispatchToolCategory('get_task_result')).toBe('read')
    expect(classifyDispatchToolCategory('get_status')).toBe('read')
    expect(classifyDispatchToolCategory('list_rooms')).toBe('read')
    expect(classifyDispatchToolCategory('list_mini_apps')).toBe('read')
    expect(classifyDispatchToolCategory('submit_mini_app')).toBe('tools')
    expect(classifyDispatchToolCategory('call_mini_app')).toBe('tools')
    expect(classifyDispatchToolCategory('delegate_task')).toBe('send')
    expect(classifyDispatchToolCategory('send_message')).toBe('send')
    expect(classifyDispatchToolCategory('create_bot')).toBe('manage')
    expect(classifyDispatchToolCategory('update_settings')).toBe('manage')
    expect(classifyDispatchToolCategory('read_file')).toBe('file')
    expect(classifyDispatchToolCategory('delete_file')).toBe('file')
    expect(classifyDispatchToolCategory('get_credentials')).toBe('credentials')
    expect(classifyDispatchToolCategory('submit_passkey')).toBe('credentials')
    expect(classifyDispatchToolCategory('vault_autofill')).toBe('credentials')
    expect(classifyDispatchToolCategory('vault_list_entries')).toBe('credentials')
    expect(classifyDispatchToolCategory('vault_store_credential')).toBe('credentials')
    expect(resolveDispatchCategoryPolicy(DEFAULT_DISPATCH_CATEGORY_POLICIES, classifyDispatchToolCategory('vault_autofill'))).toBe('deny')
    expect(resolveDispatchCategoryPolicy(DEFAULT_DISPATCH_CATEGORY_POLICIES, classifyDispatchToolCategory('vault_list_entries'))).toBe('deny')
    expect(resolveDispatchCategoryPolicy(DEFAULT_DISPATCH_CATEGORY_POLICIES, classifyDispatchToolCategory('vault_store_credential'))).toBe('deny')
    expect(classifyDispatchToolCategory('pay_invoice')).toBe('payment')
    expect(classifyDispatchToolCategory('checkout')).toBe('payment')
    expect(classifyDispatchToolCategory('totally_unknown_mutation')).toBe('manage')
  })

  it('intersects global allowlist and per-token scope so neither can widen the other', () => {
    const globalTargets = [
      { accountId: 'acc-1', agentId: 'agent-a' },
      { accountId: 'acc-1', agentId: 'agent-b' }
    ]
    const tokenScope = [
      { accountId: 'acc-1', agentId: 'agent-b' },
      { accountId: 'acc-2', agentId: 'agent-c' }
    ]
    expect(effectiveDispatchTargets(globalTargets, tokenScope)).toEqual([{ accountId: 'acc-1', agentId: 'agent-b' }])
    expect(effectiveDispatchTargets([], tokenScope)).toEqual([])
    expect(effectiveDispatchTargets(globalTargets, [])).toEqual([])
  })
})
