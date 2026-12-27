import { describe, expect, it } from 'vitest'
import {
  RELEASE_NOTES_MAX_LENGTH,
  RELEASE_NOTES_RAW_MAX_LENGTH,
  UPDATE_PROMPT_SNOOZE_MS,
  UpdatePromptGate,
  compareSemver,
  isNewerSemver,
  isVersionSkipped,
  normalizeSemver,
  parseUpdatePromptPreferences,
  sanitizeReleaseNotes,
  type SanitizeStats,
  type UpdatePromptPreferences
} from './updatePrompt'

describe('semver comparison for update prompts', () => {
  it('normalizes v prefixes and strips build metadata', () => {
    expect(normalizeSemver('v1.2.3')).toBe('1.2.3')
    expect(normalizeSemver('  V0.27.0+build.9 ')).toBe('0.27.0')
    expect(normalizeSemver('v1.2.3-rc.1+sha.abc')).toBe('1.2.3-rc.1')
    expect(normalizeSemver('not-a-version')).toBeNull()
    expect(normalizeSemver('1.2')).toBeNull()
  })

  it('orders stable, prerelease, and v-prefixed versions per SemVer 2.0', () => {
    expect(compareSemver('1.3.0', '1.2.9')).toBe(1)
    expect(compareSemver('v1.2.0', '1.2.0')).toBe(0)
    expect(compareSemver('1.2.0+abc', '1.2.0+def')).toBe(0)
    expect(compareSemver('1.2.0-beta.1', '1.2.0')).toBe(-1)
    expect(compareSemver('1.2.0-beta.2', '1.2.0-beta.1')).toBe(1)
    expect(compareSemver('1.2.0-beta.10', '1.2.0-beta.9')).toBe(1)
    expect(compareSemver('1.2.0-alpha', '1.2.0-alpha.1')).toBe(-1)
    expect(compareSemver('1.2.0-1', '1.2.0-alpha')).toBe(-1)
    expect(compareSemver('1.2.1-beta.1', '1.2.0')).toBe(1)
    expect(compareSemver('garbage', '1.0.0')).toBeNull()
    expect(isNewerSemver('v0.28.0', '0.27.0')).toBe(true)
    expect(isNewerSemver('0.27.0-beta.1', '0.27.0')).toBe(false)
  })

  it('prompts for a newer version even when an older version was skipped', () => {
    expect(isVersionSkipped('1.3.0', '1.2.0')).toBe(false)
    expect(isVersionSkipped('v1.2.1', '1.2.0')).toBe(false)
    expect(isVersionSkipped('1.2.0', '1.2.0-beta.3')).toBe(false)
    expect(isVersionSkipped('1.2.0-rc.2', '1.2.0-rc.1')).toBe(false)
  })

  it('suppresses the exact skipped version and older versions, including v-prefixed tags', () => {
    expect(isVersionSkipped('1.2.0', '1.2.0')).toBe(true)
    expect(isVersionSkipped('v1.2.0', '1.2.0')).toBe(true)
    expect(isVersionSkipped('1.2.0+build.5', 'v1.2.0')).toBe(true)
    expect(isVersionSkipped('1.1.9', '1.2.0')).toBe(true)
    expect(isVersionSkipped('1.2.0-beta.1', '1.2.0')).toBe(true)
  })

  it('fails open when the stored skipped version is missing or corrupt', () => {
    expect(isVersionSkipped('1.2.0', undefined)).toBe(false)
    expect(isVersionSkipped('1.2.0', '')).toBe(false)
    expect(isVersionSkipped('1.2.0', 'latest')).toBe(false)
  })
})

describe('sanitizeReleaseNotes', () => {
  it('strips script/style/iframe blocks including their contents', () => {
    const { text } = sanitizeReleaseNotes(
      '## Fixes\n<script>alert("xss")</script><style>body{display:none}</style><iframe src="https://evil.test">x</iframe>\n- Fixed crash'
    )
    expect(text).not.toContain('alert')
    expect(text).not.toContain('display:none')
    expect(text).not.toContain('evil.test')
    expect(text).not.toMatch(/<script|<style|<iframe/i)
    expect(text).toContain('## Fixes')
    expect(text).toContain('- Fixed crash')
  })

  it('removes img onerror payloads, raw HTML tags, comments, and dangling tags', () => {
    const { text } = sanitizeReleaseNotes(
      '<!-- secret --><p>Hello <b>world</b></p><img src=x onerror=alert(1)><svg onload=alert(2)></svg><a href="javascript:alert(3)">click</a><div class="unclosed'
    )
    expect(text).not.toContain('onerror')
    expect(text).not.toContain('onload')
    expect(text).not.toContain('javascript:')
    expect(text).not.toContain('secret')
    expect(text).not.toMatch(/<[^>]*>/)
    expect(text).toContain('Hello world')
    expect(text).toContain('click')
  })

  it('strips unclosed raw-text blocks to the end of input', () => {
    const { text } = sanitizeReleaseNotes('Safe line\n<script>fetch("https://evil.test")')
    expect(text).toBe('Safe line')
  })

  it('removes control and bidi override characters while keeping newlines, tabs, and ZWJ emoji', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
    const { text } = sanitizeReleaseNotes(
      `\uFEFFLine 1\u0000\u0007\u001b[31m\u202Eevil\u202C\u2066iso\u2069\u200Fmark\u200Bzw\n\tIndented ${family}\u007F\u0085`
    )
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/)
    expect(text).toContain('Line 1')
    expect(text).toContain('evil')
    expect(text).toContain('\n\tIndented')
    expect(text).toContain(family)
  })

  it('keeps markdown/http links as plain text, drops unsafe link schemes, and strips markdown images', () => {
    const { text } = sanitizeReleaseNotes(
      'See [PR #42](https://github.com/qybaihe/botark/pull/42) and [bad](javascript:alert(1)) and [file](file:///etc/passwd)\n![tracker](https://evil.test/pixel.png)\n<https://botark.space>'
    )
    expect(text).toContain('See PR #42 (https://github.com/qybaihe/botark/pull/42)')
    expect(text).toContain('bad')
    expect(text).not.toContain('javascript:')
    expect(text).not.toContain('file:///')
    expect(text).toContain('tracker')
    expect(text).not.toContain('pixel.png')
    expect(text).not.toContain('![')
    expect(text).toContain('https://botark.space')
  })

  it('keeps HTML and Markdown release notes readable as plain text', () => {
    const html = sanitizeReleaseNotes('<h2>v1.1.0</h2><ul><li>Faster sync &amp; search</li><li>Fixed Array&lt;string&gt; parse</li></ul>').text
    expect(html).toContain('v1.1.0')
    expect(html).toContain('- Faster sync & search')
    expect(html).toContain('- Fixed Array<string> parse')
    const md = sanitizeReleaseNotes('# Changelog\r\n\r\n\r\n\r\n- One  \r\n- Two\r\n').text
    expect(md).toBe('# Changelog\n\n- One\n- Two')
  })

  it('caps length at 8,000 characters by default without splitting surrogate pairs', () => {
    const long = sanitizeReleaseNotes('a'.repeat(RELEASE_NOTES_MAX_LENGTH + 500))
    expect(long.truncated).toBe(true)
    expect(long.text.length).toBe(RELEASE_NOTES_MAX_LENGTH)

    const emoji = sanitizeReleaseNotes('x'.repeat(9) + '🎉' + 'y'.repeat(10), 10)
    expect(emoji.truncated).toBe(true)
    expect(emoji.text).toBe('x'.repeat(9))
    expect(emoji.text).not.toContain('\uD83C')

    const short = sanitizeReleaseNotes('short notes')
    expect(short).toEqual({ text: 'short notes', truncated: false })
  })

  it('strips lone UTF-16 surrogates and entity-encoded bidi controls while keeping valid pairs', () => {
    const { text } = sanitizeReleaseNotes('A\uD800B\uDC00C\uD83C\uDF89D&#x202E;E&#0;F')
    expect(text).toBe('ABC\uD83C\uDF89DEF')
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) expect(text.charCodeAt(++i)).toBeGreaterThanOrEqual(0xdc00)
      else expect(c >= 0xdc00 && c <= 0xdfff).toBe(false)
    }
  })

  it('hard-caps raw input before scanning and marks the result truncated', () => {
    const raw = 'a'.repeat(RELEASE_NOTES_RAW_MAX_LENGTH + 1)
    const stats: SanitizeStats = { steps: 0 }
    const out = sanitizeReleaseNotes(raw, RELEASE_NOTES_MAX_LENGTH, stats)
    expect(out.truncated).toBe(true)
    expect(out.text.length).toBe(RELEASE_NOTES_MAX_LENGTH)
    expect(stats.steps).toBeLessThanOrEqual(RELEASE_NOTES_RAW_MAX_LENGTH * MAX_STEPS_PER_CHAR)
  })

  // Deterministic structural proof of linear scanning (step counter, no wall-clock timing):
  // three forward passes (<= 1 step/char each) plus entity lookahead bounded at 12 chars per '&'.
  const MAX_STEPS_PER_CHAR = 6
  it.each([
    ['![ x 50k', '!['.repeat(50_000)],
    ['[ x 100k', '['.repeat(100_000)],
    ['[ x 100k + ](url)', '['.repeat(100_000) + '](https://example.test)'],
    ['<a x 34k', '<a '.repeat(34_000)],
    ['<!-- x 25k', '<!--'.repeat(25_000)],
    ['<script x 13k', '<script '.repeat(13_000)],
    ['<https: x 15k', '<https:'.repeat(15_000)],
    ['&aaaa x 20k', '&aaaa'.repeat(20_000)],
    ['![]( x 25k', '![]('.repeat(25_000)]
  ])('scans adversarial payload %s in linear steps without backtracking', (_label, payload) => {
    expect(payload.length).toBeGreaterThanOrEqual(100_000)
    const stats: SanitizeStats = { steps: 0 }
    const out = sanitizeReleaseNotes(payload, RELEASE_NOTES_MAX_LENGTH, stats)
    expect(stats.steps).toBeGreaterThan(0)
    expect(stats.steps).toBeLessThanOrEqual(RELEASE_NOTES_RAW_MAX_LENGTH * MAX_STEPS_PER_CHAR)
    expect(out.text.length).toBeLessThanOrEqual(RELEASE_NOTES_MAX_LENGTH)
    // Doubling an uncapped input at most doubles the steps (+ small constant): quadratic scanning would ~4x.
    const unit = payload.slice(0, 4)
    const small: SanitizeStats = { steps: 0 }
    const large: SanitizeStats = { steps: 0 }
    sanitizeReleaseNotes(unit.repeat(2_000), RELEASE_NOTES_MAX_LENGTH, small)
    sanitizeReleaseNotes(unit.repeat(4_000), RELEASE_NOTES_MAX_LENGTH, large)
    expect(large.steps).toBeLessThanOrEqual(small.steps * 2 + unit.length * 8)
  })

  it('handles electron-updater note arrays and non-string payloads safely', () => {
    const multi = sanitizeReleaseNotes([
      { version: '1.2.0', note: '<p>New</p>' },
      { version: '1.1.0', note: 'Old' }
    ])
    expect(multi.text).toBe('## 1.2.0\nNew\n\n## 1.1.0\nOld')
    expect(sanitizeReleaseNotes(null)).toEqual({ text: '', truncated: false })
    expect(sanitizeReleaseNotes({ evil: true })).toEqual({ text: '', truncated: false })
  })
})

describe('UpdatePromptGate', () => {
  function createGate(initial: UpdatePromptPreferences = {}, startNow = 1_000_000) {
    let stored: UpdatePromptPreferences = { ...initial }
    let clock = startNow
    const saves: UpdatePromptPreferences[] = []
    const gate = new UpdatePromptGate({
      load: () => stored,
      save: (prefs) => {
        stored = { ...prefs }
        saves.push({ ...prefs })
      },
      now: () => clock
    })
    return {
      gate,
      saves,
      get stored() {
        return stored
      },
      advance(ms: number) {
        clock += ms
      }
    }
  }

  it('auto-pops at most once per version per session, and evaluate alone has no side effects', () => {
    const { gate } = createGate()
    expect(gate.evaluate('1.2.0', { manual: false })).toEqual({ show: true, reason: 'new-version', wasSkipped: false })
    expect(gate.evaluate('1.2.0', { manual: false }).show).toBe(true)
    gate.markPrompted('1.2.0')
    expect(gate.evaluate('1.2.0', { manual: false })).toEqual({ show: false, reason: 'already-prompted', wasSkipped: false })
    expect(gate.evaluate('v1.2.0', { manual: false }).reason).toBe('already-prompted')
    // A newer release discovered later in the same session still prompts once.
    expect(gate.evaluate('1.3.0', { manual: false }).show).toBe(true)
  })

  it('"Remind me later" snoozes that version until the snooze expires, without hiding newer versions', () => {
    const ctx = createGate()
    ctx.gate.remindLater('v1.2.0')
    expect(ctx.stored).toEqual({ snoozedVersion: '1.2.0', snoozedUntil: 1_000_000 + UPDATE_PROMPT_SNOOZE_MS })
    expect(ctx.gate.evaluate('1.2.0', { manual: false }).reason).toBe('already-prompted')

    // Simulate a fresh session (new gate instance) reading the persisted snooze.
    const nextSession = new UpdatePromptGate({ load: () => ctx.stored, save: () => undefined, now: () => 1_000_001 })
    expect(nextSession.evaluate('1.2.0', { manual: false })).toEqual({ show: false, reason: 'snoozed', wasSkipped: false })
    expect(nextSession.evaluate('1.3.0', { manual: false }).show).toBe(true)

    const afterSnooze = new UpdatePromptGate({
      load: () => ctx.stored,
      save: () => undefined,
      now: () => 1_000_000 + UPDATE_PROMPT_SNOOZE_MS
    })
    expect(afterSnooze.evaluate('1.2.0', { manual: false }).show).toBe(true)
  })

  it('"Skip this version" persists the normalized version, suppresses it and older, and prompts for newer', () => {
    const ctx = createGate({ snoozedVersion: '1.2.0', snoozedUntil: 9_999_999 })
    ctx.gate.skipVersion('v1.2.0')
    expect(ctx.stored).toEqual({ skippedVersion: '1.2.0' })

    const nextSession = new UpdatePromptGate({ load: () => ctx.stored, save: () => undefined })
    expect(nextSession.evaluate('1.2.0', { manual: false })).toEqual({ show: false, reason: 'skipped', wasSkipped: true })
    expect(nextSession.evaluate('1.1.0', { manual: false }).reason).toBe('skipped')
    expect(nextSession.evaluate('1.2.1', { manual: false })).toEqual({ show: true, reason: 'new-version', wasSkipped: false })
  })

  it('manual checks always show the popup, flag previously skipped versions, and "Remind me later" unskips', () => {
    const ctx = createGate({ skippedVersion: '1.2.0' })
    ctx.gate.markPrompted('1.2.0')
    expect(ctx.gate.evaluate('1.2.0', { manual: true })).toEqual({ show: true, reason: 'manual-check', wasSkipped: true })
    expect(ctx.gate.evaluate('1.3.0', { manual: true })).toEqual({ show: true, reason: 'manual-check', wasSkipped: false })

    ctx.gate.remindLater('1.2.0')
    expect(ctx.stored.skippedVersion).toBeUndefined()
    expect(ctx.stored.snoozedVersion).toBe('1.2.0')
  })

  it('clearSkip removes the skip only for the matching version, and corrupt storage falls back safely', () => {
    const ctx = createGate({ skippedVersion: '1.2.0' })
    ctx.gate.clearSkip('1.3.0')
    expect(ctx.stored.skippedVersion).toBe('1.2.0')
    ctx.gate.clearSkip('v1.2.0')
    expect(ctx.stored.skippedVersion).toBeUndefined()

    const broken = new UpdatePromptGate({
      load: () => {
        throw new Error('disk error')
      },
      save: () => {
        throw new Error('disk full')
      }
    })
    expect(broken.evaluate('2.0.0', { manual: false }).show).toBe(true)
    expect(() => broken.skipVersion('2.0.0')).not.toThrow()
  })
})

describe('parseUpdatePromptPreferences', () => {
  it('accepts valid payloads, ignores unknown keys, and normalizes versions', () => {
    expect(parseUpdatePromptPreferences({ skippedVersion: 'v1.2.0', extra: true })).toEqual({ skippedVersion: '1.2.0' })
    expect(parseUpdatePromptPreferences({ snoozedVersion: '1.2.0', snoozedUntil: 123 })).toEqual({
      snoozedVersion: '1.2.0',
      snoozedUntil: 123
    })
    expect(parseUpdatePromptPreferences({})).toEqual({})
  })

  it('rejects corrupt shapes and unknown value types', () => {
    for (const bad of [
      null,
      [],
      'x',
      { skippedVersion: 123 },
      { skippedVersion: 'not-semver' },
      { snoozedUntil: 'soon' },
      { snoozedUntil: -1 },
      { snoozedUntil: Number.NaN },
      { snoozedVersion: '1.2.0' },
      { snoozedUntil: 123 }
    ]) {
      expect(parseUpdatePromptPreferences(bad)).toBeNull()
    }
  })
})
