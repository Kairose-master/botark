import { describe, expect, it } from 'vitest'
import { assertDialableAddress } from './endpoints'
import { dialWebSocketUrl, resolveDialTarget } from './dial'
import { discoverPeerSyncHosts } from './hosts'
import type { NetworkInterfaceInfo } from 'node:os'

describe('dial-time DNS and IP verification', () => {
  it('rejects loopback, metadata, public, mapped, and NAT64 addresses', () => {
    expect(() => assertDialableAddress('127.0.0.1')).toThrow(/loopback/i)
    expect(() => assertDialableAddress('0.0.0.0')).toThrow(/unspecified/i)
    expect(() => assertDialableAddress('169.254.169.254')).toThrow(/metadata/i)
    expect(() => assertDialableAddress('100.100.100.200')).toThrow(/metadata/i)
    expect(() => assertDialableAddress('8.8.8.8')).toThrow(/public/i)
    expect(() => assertDialableAddress('::ffff:10.0.0.1')).toThrow(/mapped/i)
    expect(() => assertDialableAddress('::ffff:a00:1')).toThrow(/mapped/i)
    expect(() => assertDialableAddress('64:ff9b::a00:1')).toThrow(/NAT64/i)
    expect(() => assertDialableAddress('64:ff9b:1::1')).toThrow(/NAT64/i)
    expect(() => assertDialableAddress('fd00:ec2::254')).toThrow(/metadata/i)
    expect(assertDialableAddress('10.1.2.3')).toBe('10.1.2.3')
    expect(assertDialableAddress('100.64.0.1')).toBe('100.64.0.1')
    expect(assertDialableAddress('127.0.0.1', { allowLoopback: true })).toBe('127.0.0.1')
  })

  it('rejects a hostname when any resolved address fails the allowlist and dials the verified IP', async () => {
    await expect(resolveDialTarget('evil.local:38471', {
      resolveHost: async () => ['10.1.2.3', '8.8.8.8']
    })).rejects.toThrow(/public/i)
    await expect(resolveDialTarget('rebind.local:38471', {
      resolveHost: async () => ['10.1.2.3', '169.254.169.254']
    })).rejects.toThrow(/metadata/i)
    await expect(resolveDialTarget('loop.local:38471', {
      resolveHost: async () => ['127.0.0.1']
    })).rejects.toThrow(/loopback/i)
    await expect(resolveDialTarget('meta.local:38471', {
      resolveHost: async () => ['100.100.100.200']
    })).rejects.toThrow(/metadata/i)
    await expect(resolveDialTarget('aws.local:38471', {
      resolveHost: async () => ['fd00:ec2::254']
    })).rejects.toThrow(/metadata/i)
    await expect(resolveDialTarget('mapped.local:38471', {
      resolveHost: async () => ['::ffff:10.1.2.3']
    })).rejects.toThrow(/mapped/i)
    const target = await resolveDialTarget('peer.local:38471', {
      resolveHost: async () => ['10.9.8.7']
    })
    expect(target.address).toBe('10.9.8.7')
    expect(target.url).toBe('ws://10.9.8.7:38471/peer-sync/v1')
    expect(target.url.includes('peer.local')).toBe(false)
    expect(target.url.includes('?')).toBe(false)
    expect(() => dialWebSocketUrl('10.0.0.1', 19472)).toThrow(/port/i)
  })

  it('does not advertise loopback or bind-all addresses', () => {
    const hosts = discoverPeerSyncHosts({
      lo0: [iface('127.0.0.1', true)],
      en0: [iface('10.0.0.8', false), iface('0.0.0.0', false)],
      utun: [iface('100.64.1.2', false), iface('169.254.1.1', false), iface('100.100.100.200', false)]
    })
    expect(hosts).toEqual(['10.0.0.8', '100.64.1.2'])
  })
})

function iface(address: string, internal: boolean): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: null }
}
