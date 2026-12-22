import { describe, expect, it } from 'vitest'
import { resizeComposerTextarea } from './composerAutosize'

describe('resizeComposerTextarea', () => {
  it('grows with content up to the max height and flags multiline input', () => {
    const style: Record<string, string> = {}
    const textarea = { style, scrollHeight: 24 } as unknown as Pick<HTMLTextAreaElement, 'style' | 'scrollHeight'>
    expect(resizeComposerTextarea(textarea, 200)).toBe(false)
    expect(style.height).toBe('24px')

    ;(textarea as { scrollHeight: number }).scrollHeight = 120
    expect(resizeComposerTextarea(textarea, 200)).toBe(true)
    expect(style.height).toBe('120px')

    ;(textarea as { scrollHeight: number }).scrollHeight = 320
    expect(resizeComposerTextarea(textarea, 200)).toBe(true)
    expect(style.height).toBe('200px')
    expect(resizeComposerTextarea(null, 200)).toBe(false)
  })
})
