import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { ZH } from './i18n.zh'

export const MOBILE_SYNC_BIND_MODE_STRINGS = [
  'Network access',
  'Choose which networks can connect to the Mobile Sync bridge on this computer.',
  'Security tip: switch to Tailscale and localhost only',
  'All networks is kept after the upgrade so your already-paired LAN devices stay connected. If this computer uses Tailscale, switching to Tailscale and localhost only is safer.',
  'No Tailscale interface detected yet. Install and start Tailscale to switch.',
  'Switch to Tailscale only',
  'Not now',
  'Tailscale and localhost only (recommended)',
  'Accept connections only from this computer and your Tailscale devices, and advertise only those addresses in the pairing code. Tailscale traffic is encrypted end to end with WireGuard.',
  'All networks (LAN, hotspot, Tailscale)',
  'Accept connections from any network interface. Plain LAN traffic is not encrypted in transit and relies on the pairing token plus your trust in the local network.',
  'No Tailscale interface detected — only this computer can connect. Start Tailscale, or switch to All networks to pair over plain LAN.',
  'Network access updated. Devices on disallowed networks were disconnected.',
  'Tailscale / localhost address'
] as const

const HAN_RE = /\p{Script=Han}/u
const HANGUL_RE = /\p{Script=Hangul}/u
const KANA_RE = /[\u3040-\u30ff]/

describe('Mobile Sync bind mode copy', () => {
  it('has a translation in every non-English locale', () => {
    for (const dictionary of [ZH, JA, ES, KO, CA]) {
      for (const key of MOBILE_SYNC_BIND_MODE_STRINGS) {
        expect(dictionary[key], key).toEqual(expect.any(String))
        expect(dictionary[key]?.trim().length, key).toBeGreaterThan(0)
      }
    }
  })

  it('matches the English copy rendered by MobileSyncSettingsPanel', () => {
    const panel = readFileSync(
      resolve(__dirname, '../components/mobile-sync/MobileSyncSettingsPanel.tsx'),
      'utf8'
    )
    for (const key of MOBILE_SYNC_BIND_MODE_STRINGS) {
      expect(panel.includes(JSON.stringify(key)), `panel missing ${key}`).toBe(true)
    }
  })

  it('uses native scripts in Korean and Japanese without untranslated English sentences', () => {
    for (const key of MOBILE_SYNC_BIND_MODE_STRINGS) {
      expect(HANGUL_RE.test(KO[key]!), `KO missing Hangul for ${key}`).toBe(true)
      expect(HAN_RE.test(KO[key]!), `KO contains Han for ${key}`).toBe(false)
      expect(KANA_RE.test(KO[key]!), `KO contains kana for ${key}`).toBe(false)
      expect(KANA_RE.test(JA[key]!), `JA missing kana for ${key}`).toBe(true)
      expect(JA[key]).not.toBe(key)
      expect(KO[key]).not.toBe(key)
      expect(ES[key]).not.toBe(key)
      expect(CA[key]).not.toBe(key)
    }
  })
})
