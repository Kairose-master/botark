import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import katex from 'katex'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownText, renderKatexHtml, renderMarkdownBlocks } from './MarkdownText'

afterEach(() => {
  vi.restoreAllMocks()
})

function renderMd(text: string): string {
  return renderToStaticMarkup(createElement(MarkdownText, { text }))
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

describe('MarkdownText KaTeX rendering (#166)', () => {
  it('renders the reported arithmetic/geometric sequence inline and display LaTeX formulas', () => {
    const text = [
      '**等差数列**（公差 $d$）',
      '通项：$a_n = a_1 + (n-1)d$',
      '求和：$S_n = \\dfrac{n(a_1 + a_n)}{2} = na_1 + \\dfrac{n(n-1)}{2}d$',
      '**等比数列**（公比 $q$）',
      '通项：$a_n = a_1 q^{\\,n-1}$',
      '求和：$q = 1$ 时 $S_n = na_1$；$q \\neq 1$ 时',
      '$$S_n = \\frac{a_1(1 - q^n)}{1 - q} = \\frac{a_1 - a_n q}{1 - q}$$'
    ].join('\n')
    const html = renderMd(text)
    expect(html).toContain('class="katex"')
    expect(html).toContain('katex-display')
    expect(countOccurrences(html, 'class="katex"')).toBeGreaterThanOrEqual(8)
    expect(html).not.toContain('$d$')
    expect(html).not.toContain('$$S_n')
    expect(html).not.toContain('\\frac{a_1')
  })

  it('supports \\(...\\) inline and \\[...\\] / multi-line $$...$$ display blocks', () => {
    const html = renderMd([
      'Inline \\(e^{i\\pi} + 1 = 0\\) formula.',
      '',
      '\\[',
      '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
      '\\]',
      '',
      '$$',
      'a_n = a_1 + (n - 1)d',
      '',
      'S_n = \\frac{n(a_1 + a_n)}{2}',
      '$$'
    ].join('\n'))
    expect(countOccurrences(html, 'class="katex"')).toBe(3)
    expect(countOccurrences(html, 'katex-display')).toBe(2)
  })

  it('never renders math inside fenced code blocks or inline code spans', () => {
    const html = renderMd([
      'Use `$d$`, `\\(x\\)`, and `$$y$$` literally.',
      '',
      '```latex',
      '$a_n = a_1 + (n-1)d$',
      '',
      '$$S_n = \\frac{a_1}{1-q}$$',
      '```',
      '',
      'Real formula: $x^2 + y^2 = z^2$.'
    ].join('\n'))
    expect(countOccurrences(html, 'class="katex"')).toBe(1)
    expect(html).toContain('>$d$</code>')
    expect(html).toContain('>$$y$$</code>')
    expect(html).toContain('$a_n = a_1 + (n-1)d$')
  })

  it('leaves currency pairs and escaped dollars as plain text while rendering real math', () => {
    const html = renderMd('价格从 $5 到 $10，或者 $5 and $10 USD；转义 \\$100 与公式 $x+1$。')
    expect(countOccurrences(html, 'class="katex"')).toBe(1)
    expect(html).toContain('$5 到 $10')
    expect(html).toContain('$5 and $10')
    expect(html).toContain('$100')
  })

  it('handles streaming partial formulas gracefully and matches cold parse at every prefix', () => {
    const doc = [
      '# 数列公式',
      '',
      '已完成段落：$a_1 = 2$。',
      '',
      '$$',
      'S_n = \\frac{a_1(1 - q^n)}{1 - q}',
      '',
      'q \\neq 1',
      '$$',
      '',
      '结尾行内公式 \\(a_n = a_1 q^{n-1}\\) 与 `$raw$`。'
    ].join('\n')
    let sawPartialDisplay = false
    for (let end = 1; end <= doc.length; end++) {
      const prefix = doc.slice(0, end)
      const streamed = renderToStaticMarkup(
        createElement('div', null, renderMarkdownBlocks(prefix, { locale: 'zh' }))
      )
      const cold = renderToStaticMarkup(
        createElement('div', null, renderMarkdownBlocks(prefix, { locale: 'zh', onFileLinkClick: () => {} }))
      )
      expect(streamed).toBe(cold)
      if (prefix.includes('$$') && !prefix.includes('1 - q}') && !prefix.includes('katex-display')) {
        sawPartialDisplay = true
      }
    }
    expect(sawPartialDisplay).toBe(true)
    const full = renderMd(doc)
    expect(countOccurrences(full, 'class="katex"')).toBe(3)
    expect(countOccurrences(full, 'katex-display')).toBe(1)
    expect(full).toContain('>$raw$</code>')
  })

  it('renders inline math inside headings, tables, lists, and blockquotes', () => {
    const html = renderMd([
      '## 公差 $d$',
      '',
      '| 名称 | 公式 |',
      '| --- | --- |',
      '| 通项 | $a_n = a_1 + (n-1)d$ |',
      '',
      '- 首项 $a_1$',
      '',
      '> 公比 $q \\neq 1$'
    ].join('\n'))
    expect(countOccurrences(html, 'class="katex"')).toBe(4)
  })

  it('falls back to raw source if KaTeX throws and does not throw on invalid TeX commands', () => {
    const invalid = renderKatexHtml('\\notARealCommand{x}', false)
    expect(invalid).toContain('\\notARealCommand')
    expect(invalid).toContain('#cc0000')
    vi.spyOn(katex, 'renderToString').mockImplementation(() => {
      throw new Error('boom')
    })
    const html = renderMd('公式 $a_1 + a_2$ 保留源码')
    expect(html).toContain('$a_1 + a_2$')
    expect(html).not.toContain('class="katex"')
  })
})
