export interface KdbxXmlElement {
  name: string
  attributes: Record<string, string>
  children: KdbxXmlElement[]
  text: string
}

const MAX_XML_DEPTH = 64
const MAX_XML_NODES = 200_000
const NAME_CHAR = /[A-Za-z0-9_.:-]/

/**
 * XML 1.0 (Fifth Edition) `Char` production:
 * `#x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]`.
 * Excludes C0 controls other than TAB/LF/CR, `#xFFFE`/`#xFFFF`, and lone surrogates,
 * all of which strict parsers (Qt QXmlStreamReader, .NET XmlReader, libxml2) reject.
 */
export function isXml10CodePoint(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  )
}

/** Returns the first XML 1.0 illegal code point in `text` (iterating by code point), or undefined. */
export function findIllegalXml10CodePoint(text: string): number | undefined {
  for (const ch of text) {
    const code = ch.codePointAt(0)!
    if (!isXml10CodePoint(code)) return code
  }
  return undefined
}

export function isXml10String(text: string): boolean {
  return findIllegalXml10CodePoint(text) === undefined
}

function decodeEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);|&[^;\s<>&]{0,32};?/g, (match, entity: string | undefined) => {
    if (entity === undefined) throw new Error(`Unrecognized XML entity: ${match}`)
    if (entity === 'amp') return '&'
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    const code = entity.startsWith('#x') || entity.startsWith('#X')
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10)
    if (!Number.isInteger(code) || !isXml10CodePoint(code)) {
      throw new Error('Invalid XML character reference.')
    }
    return String.fromCodePoint(code)
  })
}

/**
 * Strict, non-validating XML subset parser sufficient for KeePass `.kdbx` documents and
 * `.keyx`/`.key` key files. Rejects DOCTYPE / ENTITY declarations outright (no XXE or
 * entity expansion) and enforces depth/node bounds.
 */
export function parseKdbxXml(
  input: string,
  onElementClosed?: (element: KdbxXmlElement) => void
): KdbxXmlElement {
  let pos = 0
  let nodeCount = 0
  const len = input.length
  if (input.charCodeAt(0) === 0xfeff) pos = 1

  function fail(message: string): never {
    throw new Error(`Malformed KeePass XML: ${message}`)
  }

  const illegal = findIllegalXml10CodePoint(input)
  if (illegal !== undefined) {
    fail(`illegal XML 1.0 character U+${illegal.toString(16).toUpperCase().padStart(4, '0')}`)
  }

  const stack: Array<{ element: KdbxXmlElement; textParts: string[] }> = []
  let root: KdbxXmlElement | undefined

  while (pos < len) {
    const lt = input.indexOf('<', pos)
    if (lt === -1) {
      const trailing = input.slice(pos)
      if (stack.length > 0) {
        if (trailing) stack[stack.length - 1]!.textParts.push(decodeEntities(trailing))
      } else if (trailing.trim()) {
        fail('text outside root element')
      }
      break
    }
    if (lt > pos) {
      const textChunk = input.slice(pos, lt)
      if (stack.length > 0) {
        stack[stack.length - 1]!.textParts.push(decodeEntities(textChunk))
      } else if (textChunk.trim()) {
        fail('text outside root element')
      }
    }
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4)
      if (end === -1) fail('unterminated comment')
      pos = end + 3
      continue
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9)
      if (end === -1 || stack.length === 0) fail('invalid CDATA')
      stack[stack.length - 1]!.textParts.push(input.slice(lt + 9, end))
      pos = end + 3
      continue
    }
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2)
      if (end === -1) fail('unterminated processing instruction')
      pos = end + 2
      continue
    }
    if (input.startsWith('<!', lt)) {
      fail('DOCTYPE and ENTITY declarations are forbidden')
    }
    if (input.startsWith('</', lt)) {
      const end = input.indexOf('>', lt + 2)
      if (end === -1) fail('unterminated closing tag')
      const closeName = input.slice(lt + 2, end).trim()
      const top = stack.pop()
      if (!top || top.element.name !== closeName) fail('mismatched closing tag')
      top.element.text = top.textParts.join('')
      onElementClosed?.(top.element)
      pos = end + 1
      continue
    }

    // Opening or self-closing tag.
    let cursor = lt + 1
    if (cursor >= len || !/[A-Za-z_]/.test(input[cursor]!)) fail('invalid tag name')
    const nameStart = cursor
    while (cursor < len && NAME_CHAR.test(input[cursor]!)) cursor++
    const tagName = input.slice(nameStart, cursor)
    const attributes: Record<string, string> = {}
    let selfClosing = false
    for (;;) {
      while (cursor < len && /\s/.test(input[cursor]!)) cursor++
      if (cursor >= len) fail('unterminated opening tag')
      if (input.startsWith('/>', cursor)) {
        selfClosing = true
        cursor += 2
        break
      }
      if (input[cursor] === '>') {
        cursor += 1
        break
      }
      const attrStart = cursor
      while (cursor < len && NAME_CHAR.test(input[cursor]!)) cursor++
      const attrName = input.slice(attrStart, cursor)
      if (!attrName) fail('invalid attribute name')
      while (cursor < len && /\s/.test(input[cursor]!)) cursor++
      if (input[cursor] !== '=') fail('missing attribute =')
      cursor += 1
      while (cursor < len && /\s/.test(input[cursor]!)) cursor++
      const quote = input[cursor]
      if (quote !== '"' && quote !== "'") fail('attribute value must be quoted')
      const attrEnd = input.indexOf(quote, cursor + 1)
      if (attrEnd === -1) fail('unterminated attribute value')
      attributes[attrName] = decodeEntities(input.slice(cursor + 1, attrEnd))
      cursor = attrEnd + 1
    }

    nodeCount += 1
    if (nodeCount > MAX_XML_NODES) fail('too many XML nodes')
    const element: KdbxXmlElement = { name: tagName, attributes, children: [], text: '' }
    if (stack.length > 0) {
      stack[stack.length - 1]!.element.children.push(element)
    } else {
      if (root) fail('multiple root elements')
      root = element
    }
    if (selfClosing) {
      onElementClosed?.(element)
    } else {
      if (stack.length >= MAX_XML_DEPTH) fail('XML nesting too deep')
      stack.push({ element, textParts: [] })
    }
    pos = cursor
  }

  if (stack.length > 0) fail('unclosed element')
  if (!root) fail('missing root element')
  return root
}

export function firstChild(parent: KdbxXmlElement, name: string): KdbxXmlElement | undefined {
  return parent.children.find((child) => child.name === name)
}

function escapeXmlText(text: string): string {
  const illegal = findIllegalXml10CodePoint(text)
  if (illegal !== undefined) {
    throw new Error(`Illegal XML 1.0 character U+${illegal.toString(16).toUpperCase().padStart(4, '0')} in text`)
  }
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#xD;')
}

function escapeXmlAttribute(text: string): string {
  const illegal = findIllegalXml10CodePoint(text)
  if (illegal !== undefined) {
    throw new Error(`Illegal XML 1.0 character U+${illegal.toString(16).toUpperCase().padStart(4, '0')} in attribute`)
  }
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#xD;')
    .replace(/\n/g, '&#xA;')
    .replace(/\t/g, '&#x9;')
}

/**
 * Serializes a parsed KeePass XML tree back to markup, preserving element order, every
 * attribute, and leaf text verbatim (including `\r`, `\n`, `\t` via character references so
 * XML normalization cannot alter values). Container whitespace is dropped; leaf text is kept
 * even when blank. `resolveText` overrides text for specific elements (used to re-encrypt
 * `<Value Protected="True">` in exact document order).
 */
export function serializeKdbxXml(
  root: KdbxXmlElement,
  resolveText?: (element: KdbxXmlElement) => string | undefined
): string {
  const parts: string[] = []
  const visit = (el: KdbxXmlElement): void => {
    parts.push('<', el.name)
    for (const [attrName, attrValue] of Object.entries(el.attributes)) {
      parts.push(' ', attrName, '="', escapeXmlAttribute(attrValue), '"')
    }
    parts.push('>')
    const override = resolveText?.(el)
    if (override !== undefined) {
      parts.push(escapeXmlText(override))
    } else if (el.children.length === 0) {
      parts.push(escapeXmlText(el.text))
    } else if (el.text.trim()) {
      parts.push(escapeXmlText(el.text))
    }
    for (const child of el.children) visit(child)
    parts.push('</', el.name, '>')
  }
  visit(root)
  return parts.join('')
}

/** Deep-clones an element, optionally skipping a direct child tag (e.g. `<History>` when snapshotting). */
export function cloneKdbxXmlElement(
  source: KdbxXmlElement,
  skipChildName?: string,
  onClone?: (original: KdbxXmlElement, copy: KdbxXmlElement) => void
): KdbxXmlElement {
  const copy: KdbxXmlElement = {
    name: source.name,
    attributes: { ...source.attributes },
    children: [],
    text: source.text
  }
  onClone?.(source, copy)
  for (const child of source.children) {
    if (skipChildName && child.name === skipChildName) continue
    copy.children.push(cloneKdbxXmlElement(child, undefined, onClone))
  }
  return copy
}
