import { describe, expect, it } from 'vitest'
import { findPeerInvite, formatInviteCountdown, inviteSecondsLeft } from './peerInvite'

const NOW = 1_800_000_000_000
const invite = (exp: string | number) => `botark://peer-invite?v=1&pk=a&spk=b&nonce=c&iat=1&exp=${exp}`

describe('findPeerInvite', () => {
  it('accepts one unexpired invite and trims surrounding whitespace', () => {
    const token = invite(NOW + 1)
    expect(findPeerInvite(`\n ${token} \n`, NOW)).toBe(token)
  })

  it('ignores an expired invite and this desktop\'s own invite', () => {
    const token = invite(NOW + 1000)
    expect(findPeerInvite(invite(NOW), NOW)).toBeNull()
    expect(findPeerInvite(token, NOW, token)).toBeNull()
  })

  it('ignores anything that is not exactly one invite', () => {
    const token = invite(NOW + 1000)
    for (const text of [
      '',
      'hello',
      `see ${token}`,
      `${token} ${token}`,
      token.replace('peer-invite', 'pair'),
      token.replace('botark:', 'https:'),
      invite('soon'),
      `${token}&exp=${NOW + 2000}`,
      `${token}&label=${'x'.repeat(2048)}`
    ]) {
      expect(findPeerInvite(text, NOW), text.slice(0, 60)).toBeNull()
    }
  })
})

describe('invite countdown', () => {
  it('rounds up and never goes negative', () => {
    expect(inviteSecondsLeft(NOW + 600_000, NOW)).toBe(600)
    expect(inviteSecondsLeft(NOW + 1, NOW)).toBe(1)
    expect(inviteSecondsLeft(NOW, NOW)).toBe(0)
    expect(inviteSecondsLeft(NOW - 5000, NOW)).toBe(0)
  })

  it('formats minutes and padded seconds', () => {
    expect(formatInviteCountdown(600)).toBe('10:00')
    expect(formatInviteCountdown(65)).toBe('1:05')
    expect(formatInviteCountdown(0)).toBe('0:00')
  })
})
