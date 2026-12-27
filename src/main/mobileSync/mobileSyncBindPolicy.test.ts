import type { NetworkInterfaceInfo } from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  defaultBindModeForHost,
  discoverReachableHosts,
  discoverTailscaleHosts,
  hasTailscaleInterface,
  isLoopbackOrTailscaleAddress,
  isPeerAllowedForBindMode,
  isTailscaleAddress,
  type NetworkInterfaceMap
} from './mobileSyncBindPolicy'

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  }
}

function v6(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/64`,
    scopeid: 0
  }
}

describe('isLoopbackOrTailscaleAddress (fail-closed classifier)', () => {
  it.each([
    '127.0.0.1',
    '127.0.0.0',
    '127.255.255.254',
    '::1',
    '0:0:0:0:0:0:0:1',
    '[::1]',
    '::1%lo0',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '::ffff:7f00:1',
    '[::ffff:127.0.0.1]',
    '100.64.0.0',
    '100.64.0.5',
    '100.100.50.25',
    '100.127.255.255',
    '::ffff:100.64.0.5',
    '::ffff:100.127.255.255',
    '0:0:0:0:0:ffff:100.64.0.5',
    'fd7a:115c:a1e0::1',
    'fd7a:115c:a1e0:ab12::99',
    'FD7A:115C:A1E0::1',
    '[fd7a:115c:a1e0::1]',
    'fd7a:115c:a1e0::1%utun3'
  ])('allows %s', (address) => {
    expect(isLoopbackOrTailscaleAddress(address)).toBe(true)
  })

  it.each([
    // Just outside 100.64.0.0/10
    '100.63.255.255',
    '100.128.0.0',
    '100.0.0.1',
    '100.255.255.255',
    '::ffff:100.63.255.255',
    '::ffff:100.128.0.0',
    // RFC1918 LAN / public
    '192.168.1.5',
    '10.0.0.5',
    '172.16.0.5',
    '172.20.10.2',
    '8.8.8.8',
    '169.254.1.1',
    '::ffff:192.168.1.5',
    '::ffff:8.8.8.8',
    '2001:4860:4860::8888',
    '2408:8409:1860:31ec::1',
    // Link-local with and without zone IDs
    'fe80::1%en0',
    'fe80::1',
    '[fe80::1%en0]',
    // Unspecified
    '::',
    '0.0.0.0',
    '::ffff:0.0.0.0',
    '[::]',
    // Other ULA / near-miss Tailscale IPv6 prefixes
    'fd7a:115c:a1e1::1',
    'fd7b:115c:a1e0::1',
    'fd00::1',
    'fc00::1',
    // Deprecated IPv4-compatible & NAT64 forms
    '::100.64.0.5',
    '::127.0.0.1',
    '64:ff9b::100.64.0.5',
    // Malformed / legacy IPv4 literals
    '100.64.0.256',
    '0100.64.0.1',
    '100.064.0.1',
    '100.64.0.01',
    '100.64.1',
    '100.64.0.1.5',
    '127.1',
    '0x7f.0.0.1',
    '0x64.0.0.1',
    '2130706433',
    '-1.0.0.1',
    '+100.64.0.1',
    '100.64.0.1/10',
    '::ffff:100.64.0.256',
    '::ffff:0100.64.0.1',
    // Hostnames, whitespace, brackets, zones, garbage
    'localhost',
    'my-mac.tail1234.ts.net',
    '',
    '   ',
    ' 100.64.0.1',
    '100.64.0.1 ',
    '[::1',
    '::1]',
    '::1%',
    '::1%a%b',
    '100.64.0.1%en0%bad',
    'not-an-ip',
    '1::2::3',
    ':::1'
  ])('rejects %j', (address) => {
    expect(isLoopbackOrTailscaleAddress(address)).toBe(false)
  })

  it('rejects null and undefined', () => {
    expect(isLoopbackOrTailscaleAddress(undefined)).toBe(false)
    expect(isLoopbackOrTailscaleAddress(null)).toBe(false)
  })

  it('classifies Tailscale-only addresses separately from loopback', () => {
    expect(isTailscaleAddress('100.64.0.1')).toBe(true)
    expect(isTailscaleAddress('fd7a:115c:a1e0::1')).toBe(true)
    expect(isTailscaleAddress('127.0.0.1')).toBe(false)
    expect(isTailscaleAddress('::1')).toBe(false)
    expect(isTailscaleAddress('192.168.1.5')).toBe(false)
  })
})

describe('isPeerAllowedForBindMode', () => {
  it("allows any peer in 'all' mode (legacy behavior)", () => {
    expect(isPeerAllowedForBindMode('192.168.1.5', 'all')).toBe(true)
    expect(isPeerAllowedForBindMode(undefined, 'all')).toBe(true)
  })

  it("fails closed in 'tailscale-localhost' mode", () => {
    expect(isPeerAllowedForBindMode('::ffff:127.0.0.1', 'tailscale-localhost')).toBe(true)
    expect(isPeerAllowedForBindMode('::ffff:100.64.0.9', 'tailscale-localhost')).toBe(true)
    expect(isPeerAllowedForBindMode('::ffff:192.168.1.5', 'tailscale-localhost')).toBe(false)
    expect(isPeerAllowedForBindMode('fe80::1%en0', 'tailscale-localhost')).toBe(false)
    expect(isPeerAllowedForBindMode(undefined, 'tailscale-localhost')).toBe(false)
  })
})

describe('host discovery per bind mode', () => {
  const withTailscale: NetworkInterfaceMap = {
    lo0: [v4('127.0.0.1', true), v6('::1', true)],
    en0: [v4('192.168.1.24'), v6('fe80::1%en0'), v6('2408:8409:1860:31ec::1')],
    en1: [v4('10.0.0.5')],
    utun3: [v4('100.101.102.103'), v6('fd7a:115c:a1e0::ab12%utun3')],
    utun4: [v4('169.254.10.1'), v4('100.128.0.7'), v6('fd00::1')]
  }
  const lanOnly: NetworkInterfaceMap = {
    lo0: [v4('127.0.0.1', true)],
    en0: [v4('192.168.1.24'), v6('fe80::1%en0')]
  }

  it("discovers Tailscale IPv4 and bracketed Tailscale IPv6 ULA hosts only", () => {
    expect(discoverTailscaleHosts(withTailscale)).toEqual([
      '100.101.102.103',
      '[fd7a:115c:a1e0::ab12]'
    ])
    expect(hasTailscaleInterface(withTailscale)).toBe(true)
    expect(hasTailscaleInterface(lanOnly)).toBe(false)
    expect(hasTailscaleInterface({ en0: [v4('100.63.0.1'), v4('100.128.0.1')] })).toBe(false)
  })

  it("advertises LAN + Tailscale in 'all' mode", () => {
    expect(discoverReachableHosts('all', withTailscale)).toEqual([
      '192.168.1.24',
      '10.0.0.5',
      '100.101.102.103',
      '100.128.0.7'
    ])
    expect(discoverReachableHosts('all', { lo0: [v4('127.0.0.1', true)] })).toEqual(['127.0.0.1'])
  })

  it("advertises only Tailscale hosts in 'tailscale-localhost' mode, never LAN", () => {
    expect(discoverReachableHosts('tailscale-localhost', withTailscale)).toEqual([
      '100.101.102.103',
      '[fd7a:115c:a1e0::ab12]'
    ])
  })

  it("falls back to loopback (never LAN) when Tailscale is down in 'tailscale-localhost' mode", () => {
    expect(discoverReachableHosts('tailscale-localhost', lanOnly)).toEqual(['127.0.0.1'])
  })

  it('chooses the first-run default from Tailscale presence', () => {
    expect(defaultBindModeForHost(withTailscale)).toBe('tailscale-localhost')
    expect(defaultBindModeForHost(lanOnly)).toBe('all')
  })
})
