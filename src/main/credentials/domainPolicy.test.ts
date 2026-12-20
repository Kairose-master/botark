import { describe, expect, it } from 'vitest'
import {
  isDomainAllowed,
  isLoopbackHostname,
  normalizeDomain,
  parseCredentialTargetUrl,
  registrableDomain
} from './domainPolicy'

describe('credential domainPolicy', () => {
  it('normalizes domains, converts IDN to punycode, and strips trailing dots', () => {
    expect(normalizeDomain('  Login.Example.COM. ')).toBe('login.example.com')
    expect(normalizeDomain('bücher.example')).toBe('xn--bcher-kva.example')
    expect(normalizeDomain('localhost')).toBe('localhost')
    expect(normalizeDomain('127.0.0.1')).toBe('127.0.0.1')
  })

  it('rejects wildcards, bare TLDs, public suffixes, URLs, credentials, and malformed hosts', () => {
    for (const bad of [
      '',
      '*',
      '*.example.com',
      'example.*',
      'com',
      'co.uk',
      'github.io',
      'https://example.com',
      'example.com/login',
      'user@example.com',
      'example.com:443',
      'exa mple.com',
      '-bad.example.com',
      'bad-.example.com',
      'example..com'
    ]) {
      expect(() => normalizeDomain(bad), bad).toThrow()
    }
  })

  it('computes registrable domains (eTLD+1) including multi-part and multi-tenant suffixes', () => {
    expect(registrableDomain('example.com')).toBe('example.com')
    expect(registrableDomain('deep.login.example.com')).toBe('example.com')
    expect(registrableDomain('app.example.co.uk')).toBe('example.co.uk')
    expect(registrableDomain('login.example.com.cn')).toBe('example.com.cn')
    expect(registrableDomain('alice.github.io')).toBe('alice.github.io')
    expect(registrableDomain('bob.github.io')).toBe('bob.github.io')
    expect(registrableDomain('127.0.0.1')).toBeUndefined()
    expect(registrableDomain('localhost')).toBeUndefined()
    expect(registrableDomain('co.uk')).toBeUndefined()
  })

  it('enforces exact host matching without subdomain or suffix spoofing', () => {
    expect(isDomainAllowed('login.example.com', ['login.example.com'], 'exact')).toBe(true)
    expect(isDomainAllowed('LOGIN.EXAMPLE.COM.', ['login.example.com'], 'exact')).toBe(true)
    expect(isDomainAllowed('example.com', ['login.example.com'], 'exact')).toBe(false)
    expect(isDomainAllowed('sub.login.example.com', ['login.example.com'], 'exact')).toBe(false)
    expect(isDomainAllowed('login.example.com.evil.com', ['login.example.com'], 'exact')).toBe(false)
    expect(isDomainAllowed('evil-example.com', ['example.com'], 'exact')).toBe(false)
  })

  it('enforces eTLD+1 matching without cross-site or lookalike leakage', () => {
    expect(isDomainAllowed('example.com', ['example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('sso.example.com', ['example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('a.b.example.com', ['example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('example.com', ['login.example.com'], 'etld1')).toBe(true)
    expect(isDomainAllowed('example.com.evil.com', ['example.com'], 'etld1')).toBe(false)
    expect(isDomainAllowed('notexample.com', ['example.com'], 'etld1')).toBe(false)
    expect(isDomainAllowed('alice.co.uk', ['bob.co.uk'], 'etld1')).toBe(false)
    expect(isDomainAllowed('alice.github.io', ['bob.github.io'], 'etld1')).toBe(false)
    expect(isDomainAllowed('sub.alice.github.io', ['alice.github.io'], 'etld1')).toBe(true)
    expect(isDomainAllowed('127.0.0.1', ['0.0.1'], 'etld1')).toBe(false)
  })

  it('requires HTTPS except explicit loopback HTTP and strips query/fragment from origin', () => {
    expect(parseCredentialTargetUrl('https://login.example.com/auth?next=%2Fhome#top')).toMatchObject({
      origin: 'https://login.example.com',
      hostname: 'login.example.com',
      isLoopbackHttp: false
    })
    expect(parseCredentialTargetUrl('http://127.0.0.1:8765/login?token=secret')).toMatchObject({
      origin: 'http://127.0.0.1:8765',
      hostname: '127.0.0.1',
      isLoopbackHttp: true
    })
    expect(parseCredentialTargetUrl('http://[::1]:8080/login').isLoopbackHttp).toBe(true)
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('example.com')).toBe(false)

    for (const bad of [
      'http://login.example.com/login',
      'https://user:pass@login.example.com/',
      'javascript:alert(1)',
      'data:text/html,<input type=password>',
      'file:///etc/passwd',
      'about:blank',
      'not a url'
    ]) {
      expect(() => parseCredentialTargetUrl(bad), bad).toThrow()
    }
  })

  it('prevents cross-tenant eTLD+1 matching on shared cloud, hosting, and regional suffixes', () => {
    const tenantPairs: Array<[string, string]> = [
      ['alice.s3.us-east-1.amazonaws.com', 'bob.s3.us-east-1.amazonaws.com'],
      ['alice.s3.amazonaws.com', 'bob.s3.amazonaws.com'],
      ['foo.alice.compute.amazonaws.com', 'bar.bob.compute.amazonaws.com'],
      ['alice.us-east-1.elasticbeanstalk.com', 'bob.us-east-1.elasticbeanstalk.com'],
      ['alice.elasticbeanstalk.com', 'bob.elasticbeanstalk.com'],
      ['alice.blob.core.windows.net', 'bob.blob.core.windows.net'],
      ['alice.azurewebsites.net', 'bob.azurewebsites.net'],
      ['alice.r2.dev', 'bob.r2.dev'],
      ['alice.deno.dev', 'bob.deno.dev'],
      ['alice.tokyo.jp', 'bob.tokyo.jp'],
      ['alice.bj.cn', 'bob.bj.cn'],
      ['alice.co.uk', 'bob.co.uk'],
      ['alice.github.io', 'bob.github.io'],
      ['alice.pages.dev', 'bob.pages.dev'],
      ['alice.workers.dev', 'bob.workers.dev'],
      ['alice.vercel.app', 'bob.vercel.app'],
      ['alice.netlify.app', 'bob.netlify.app'],
      ['alice.herokuapp.com', 'bob.herokuapp.com'],
      ['alice.firebaseapp.com', 'bob.firebaseapp.com'],
      ['alice.web.app', 'bob.web.app']
    ]
    for (const [alice, bob] of tenantPairs) {
      expect(registrableDomain(alice), alice).toBe(alice)
      expect(registrableDomain(bob), bob).toBe(bob)
      expect(isDomainAllowed(alice, [bob], 'etld1'), `${alice} vs ${bob}`).toBe(false)
      expect(isDomainAllowed(`login.${alice}`, [alice], 'etld1'), `subdomain of ${alice}`).toBe(true)
    }
    expect(() => normalizeDomain('s3.us-east-1.amazonaws.com')).toThrow()
    expect(() => normalizeDomain('blob.core.windows.net')).toThrow()
    expect(() => normalizeDomain('tokyo.jp')).toThrow()
  })

  it('honors PSL wildcard and exception rules', () => {
    // *.ck wildcard: alice.ck is itself a public suffix; foo.alice.ck is the registrable tenant.
    expect(registrableDomain('alice.ck')).toBeUndefined()
    expect(registrableDomain('foo.alice.ck')).toBe('foo.alice.ck')
    expect(isDomainAllowed('foo.alice.ck', ['bar.bob.ck'], 'etld1')).toBe(false)
    // !www.ck exception: www.ck is registrable directly under .ck.
    expect(registrableDomain('www.ck')).toBe('www.ck')
    expect(registrableDomain('sub.www.ck')).toBe('www.ck')
    // *.kawasaki.jp wildcard with !city.kawasaki.jp exception.
    expect(registrableDomain('alice.kawasaki.jp')).toBeUndefined()
    expect(registrableDomain('www.alice.kawasaki.jp')).toBe('www.alice.kawasaki.jp')
    expect(isDomainAllowed('www.alice.kawasaki.jp', ['www.bob.kawasaki.jp'], 'etld1')).toBe(false)
    expect(registrableDomain('city.kawasaki.jp')).toBe('city.kawasaki.jp')
    expect(registrableDomain('www.city.kawasaki.jp')).toBe('city.kawasaki.jp')
  })

  it('fails closed to exact-host matching when the registrable domain cannot be confidently determined', () => {
    expect(registrableDomain('alice.unknowninternaltld')).toBeUndefined()
    expect(isDomainAllowed('alice.unknowninternaltld', ['alice.unknowninternaltld'], 'etld1')).toBe(true)
    expect(isDomainAllowed('sub.alice.unknowninternaltld', ['alice.unknowninternaltld'], 'etld1')).toBe(false)
    expect(isDomainAllowed('bob.unknowninternaltld', ['alice.unknowninternaltld'], 'etld1')).toBe(false)
  })

  it('canonicalizes uncompressed IPv6 domains to match WHATWG URL hostnames', () => {
    expect(normalizeDomain('[2001:0db8:0000:0000:0000:0000:0000:0001]')).toBe('2001:db8::1')
    expect(normalizeDomain('2001:0DB8:0:0::1')).toBe('2001:db8::1')
    expect(normalizeDomain('0:0:0:0:0:0:0:1')).toBe('::1')
    const parsed = parseCredentialTargetUrl('https://[2001:db8:0:0:0:0:0:1]:8443/login')
    expect(parsed.hostname).toBe('2001:db8::1')
    expect(isDomainAllowed(parsed.hostname, ['[2001:0db8:0000:0000:0000:0000:0000:0001]'], 'exact')).toBe(true)
    expect(isDomainAllowed(parsed.hostname, ['2001:db8::1'], 'etld1')).toBe(true)
    expect(isDomainAllowed('2001:db8::2', ['2001:db8::1'], 'etld1')).toBe(false)
  })
})
