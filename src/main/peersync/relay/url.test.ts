import { describe, expect, it } from 'vitest'
import { formatRelayHostHeader, normalizeRelayUrl, resolveRelayUrl } from './url'

describe('relay URL hygiene', () => {
  it('requires wss for remote hosts and allows ws only on private hosts', () => {
    expect(normalizeRelayUrl('wss://relay.example:38472/peer-sync-relay/v1').href).toBe('wss://relay.example:38472/peer-sync-relay/v1')
    expect(normalizeRelayUrl('ws://127.0.0.1:38472/peer-sync-relay/v1').host).toBe('127.0.0.1')
    expect(normalizeRelayUrl('ws://192.168.1.9:38472/peer-sync-relay/v1').host).toBe('192.168.1.9')
    expect(normalizeRelayUrl('ws://100.64.1.2:38472/peer-sync-relay/v1').host).toBe('100.64.1.2')
    expect(() => normalizeRelayUrl('ws://relay.example:38472/peer-sync-relay/v1')).toThrow(/ws:|LAN|Tailscale/i)
    expect(() => normalizeRelayUrl('ws://8.8.8.8:38472/peer-sync-relay/v1')).toThrow(/ws:/i)
  })

  it('rejects credentials, fragments, queries, and oversized URLs', () => {
    expect(() => normalizeRelayUrl('wss://user:pass@relay.example/peer-sync-relay/v1')).toThrow(/credentials|invalid/i)
    expect(() => normalizeRelayUrl('wss://relay.example/peer-sync-relay/v1#frag')).toThrow(/fragment|invalid/i)
    expect(() => normalizeRelayUrl('wss://relay.example/peer-sync-relay/v1?x=1')).toThrow(/query|invalid/i)
    expect(() => normalizeRelayUrl(`wss://relay.example/${'a'.repeat(400)}`)).toThrow(/too long|path/i)
    expect(() => normalizeRelayUrl('https://relay.example/peer-sync-relay/v1')).toThrow(/wss|ws/i)
  })

  it('rejects a hostname when any answer is metadata or a public ws target', async () => {
    await expect(resolveRelayUrl('ws://relay.local:38472/peer-sync-relay/v1', {
      resolveHost: async () => ['192.168.1.9', '8.8.8.8']
    })).rejects.toThrow(/ws:|LAN|Tailscale/i)
    await expect(resolveRelayUrl('wss://relay.example:38472/peer-sync-relay/v1', {
      resolveHost: async () => ['1.2.3.4', '169.254.169.254']
    })).rejects.toThrow(/metadata/i)
  })

  it('formats Host headers for default ports, non-default ports, and IPv6 literals', () => {
    expect(formatRelayHostHeader('relay.example', 443, 'wss:')).toBe('relay.example')
    expect(formatRelayHostHeader('10.0.0.8', 38472, 'ws:')).toBe('10.0.0.8:38472')
    expect(formatRelayHostHeader('::1', 8443, 'wss:')).toBe('[::1]:8443')
    expect(formatRelayHostHeader('[::1]', 443, 'wss:')).toBe('[::1]')
  })
})
