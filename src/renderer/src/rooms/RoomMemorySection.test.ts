import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { turnPrompt, type CollabRoom, type RoomMember } from './model'
import { advanceRoomMemory } from './roomMemory'
import { flushRoomPersistence, stopRoom, updateRoomConfig, updateRoomMemoryNotes, useRooms } from './roomStore'
import { RoomMemorySection } from './RoomMemorySection'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
    }
    preventDefault() { this.defaultPrevented = true }
    stopPropagation() { this.propagationStopped = true }
  }

  class FakeNode {
    nodeType: number
    nodeName: string
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    ownerDocument: FakeNode
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ''
    attributes: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    disabled = false
    type = 'text'
    maxLength = -1
    selectionStart = 0
    selectionEnd = 0
    private currentValue = ''
    private currentDefaultValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get defaultValue(): string { return this.currentDefaultValue }
    set defaultValue(next: string) {
      this.currentDefaultValue = String(next)
      if (this.tagName === 'TEXTAREA') this.currentValue = this.currentDefaultValue
    }

    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    appendChild(child: FakeNode): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      this.childNodes.push(child)
      child.parentNode = this
      return child
    }
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      const index = ref ? this.childNodes.indexOf(ref) : -1
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
      child.parentNode = this
      return child
    }
    removeChild(child: FakeNode): FakeNode {
      const index = this.childNodes.indexOf(child)
      if (index >= 0) this.childNodes.splice(index, 1)
      child.parentNode = null
      return child
    }
    setAttribute(name: string, value: unknown) { this.attributes[name] = String(value) }
    removeAttribute(name: string) { delete this.attributes[name] }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null }
    hasAttribute(name: string): boolean { return Object.hasOwn(this.attributes, name) }
    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }
    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }
    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cursor: FakeNode | null = this
      while (cursor) {
        path.push(cursor)
        cursor = cursor.parentNode
      }
      for (const node of path) {
        event.currentTarget = node
        for (const listener of [...(node.listeners[event.type] ?? [])]) listener.call(node, event)
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }
    contains(other: FakeNode | null): boolean {
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }
    focus() {}
    blur() {}
    select() {}
    querySelector(): FakeNode | null { return null }
    createElement(tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
  }

  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    localStorage,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && (
    node.attributes?.['aria-label'] === label || node.textContent.trim() === label || node.textContent.includes(label)
  ))
}

function findTextarea(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'TEXTAREA' && node.attributes?.['aria-label'] === label)
}

function findInput(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'INPUT' && node.attributes?.['aria-label'] === label)
}

async function fire(node: TestNode, type: string) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string) => unknown
    node.dispatchEvent(new EventCtor(type))
    await Promise.resolve()
  })
}

async function typeInto(node: TestNode & { selectionStart?: number; selectionEnd?: number }, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set
  setter?.call(node, text)
  node.selectionStart = text.length
  node.selectionEnd = text.length
  await fire(node, 'input')
}

const members: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

function seedRoom(): CollabRoom {
  const base: CollabRoom = {
    id: 'room-ui',
    title: 'UI Memory Room',
    members,
    mode: 'auto',
    limit: 12,
    brief: 'Review the design',
    messages: [
      { id: 'u1', author: 'User', text: 'Review the design' },
      { id: 'b1', author: 'Muse', authorBotId: 'muse', text: '[DECISION] Keep UI sections collapsible.\nSee `src/renderer/src/rooms/RoomMemorySection.tsx`.' }
    ]
  }
  const room = advanceRoomMemory(base, { now: 100 })
  useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  return room
}

describe('RoomMemorySection inspector UI', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root | undefined

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    seedRoom()
  })

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount() })
      root = undefined
    }
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
  })

  it('displays extracted room memory, saves pinned notes into prompts, and rebuilds on reset', async () => {
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
    })

    expect(container.textContent).toContain('Room memory')
    expect(container.textContent).toContain('2 turns folded · 1 decisions · 1 artifacts')
    expect(container.textContent).toContain('Keep UI sections collapsible.')
    expect(container.textContent).toContain('src/renderer/src/rooms/RoomMemorySection.tsx')

    await typeInto(findTextarea(container, 'Pinned memory notes')!, 'Always preserve mobile sync')
    await fire(findButton(container, 'Save notes')!, 'click')

    const updated = useRooms.getState().rooms[0]!
    expect(updated.memory?.notes).toBe('Always preserve mobile sync')
    expect(turnPrompt(updated, members[1]!)).toContain('Always preserve mobile sync')
    expect(turnPrompt(updated, { ...members[0]!, sessionId: 's1', cursor: 2 })).toContain('Always preserve mobile sync')

    await act(async () => {
      root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
    })
    await fire(findButton(container, 'Reset memory')!, 'click')
    const reset = useRooms.getState().rooms[0]!
    expect(reset.memory?.notes).toBeUndefined()
    expect(reset.memory?.decisions.map((d) => d.text)).toContain('Keep UI sections collapsible.')
  })

  it.each([
    ['zh', '房间记忆', '固定记忆备注', '重建记忆'],
    ['en', 'Room memory', 'Pinned memory notes', 'Reset memory'],
    ['ja', 'ルームメモリ', '固定メモ', 'メモリを再構築'],
    ['es', 'Memoria de la sala', 'Notas fijadas de memoria', 'Restablecer memoria'],
    ['ko', '룸 메모리', '고정된 메모리 노트', '메모리 재구성'],
    ['ca', 'Memòria de la sala', 'Notes fixades de memòria', 'Restableix la memòria']
  ] as const)('renders localized room memory controls in %s', async (locale: Locale, title, notesLabel, resetLabel) => {
    usePrefsStore.setState({ locale })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
    })
    expect(container.textContent).toContain(title)
    expect(findTextarea(container, notesLabel)).toBeDefined()
    expect(findButton(container, resetLabel)).toBeDefined()
  })

  it('switches per-room prompt budget presets and commits clamped custom overrides', async () => {
    root = createRoot(container as unknown as Element)
    const renderCurrent = async () => {
      await act(async () => {
        root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
      })
    }
    await renderCurrent()
    expect(container.textContent).toContain('Prompt budget')
    expect(container.textContent).toContain('12000 total · 2200 memory · 8 recent')

    await fire(findButton(container, 'Compact')!, 'click')
    await renderCurrent()
    expect(useRooms.getState().rooms[0]?.promptBudget).toEqual({ preset: 'compact' })
    expect(container.textContent).toContain('6000 total · 1200 memory · 6 recent')

    await fire(findButton(container, 'Large')!, 'click')
    await renderCurrent()
    expect(useRooms.getState().rooms[0]?.promptBudget).toEqual({ preset: 'large' })
    expect(container.textContent).toContain('48000 total · 8000 memory · 16 recent')

    await fire(findButton(container, 'Custom')!, 'click')
    await renderCurrent()
    const totalInput = findInput(container, 'Total prompt chars')!
    expect(totalInput).toBeDefined()
    await fire(totalInput, 'focusin')
    await typeInto(totalInput, '999999')
    await fire(totalInput, 'focusout')
    await renderCurrent()
    expect(useRooms.getState().rooms[0]?.promptBudget).toMatchObject({ preset: 'custom', maxChars: 64_000 })

    const windowInput = findInput(container, 'Recent window')!
    await fire(windowInput, 'focusin')
    await typeInto(windowInput, '12')
    await fire(windowInput, 'focusout')
    await renderCurrent()
    expect(useRooms.getState().rooms[0]?.promptBudget).toMatchObject({ preset: 'custom', maxChars: 64_000, recentWindow: 12 })

    await fire(findButton(container, 'Default')!, 'click')
    await renderCurrent()
    expect(useRooms.getState().rooms[0]?.promptBudget).toBeUndefined()
  })

  it.each([
    ['zh', '提示词预算', '紧凑', '大容量', '继续 {count} 轮'],
    ['en', 'Prompt budget', 'Compact', 'Large', 'Continue for {count} more rounds'],
    ['ja', 'プロンプト予算', 'コンパクト', '大容量', 'あと {count} ラウンド続ける'],
    ['es', 'Presupuesto de prompt', 'Compacto', 'Amplio', 'Continuar {count} rondas más'],
    ['ko', '프롬프트 예산', '컴팩트', '대용량', '{count}라운드 더 이어가기'],
    ['ca', 'Pressupost de prompt', 'Compacte', 'Ampli', 'Continua {count} rondes més']
  ] as const)('renders localized prompt budget and continuation copy in %s', async (locale, budgetLabel, compactLabel, largeLabel, continueTemplate) => {
    usePrefsStore.setState({ locale })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
    })
    expect(container.textContent).toContain(budgetLabel)
    expect(findButton(container, compactLabel)).toBeDefined()
    expect(findButton(container, largeLabel)).toBeDefined()
    const { translate } = await import('@/lib/i18n')
    const rendered = translate(locale, 'Continue for {count} more rounds', { count: 6 })
    expect(rendered).toBe(continueTemplate.replace('{count}', '6'))
  })

  it('displays the effective 40% memory injection cap and preserves persisted maxMessageChars overrides', async () => {
    updateRoomConfig('room-ui', {
      promptBudget: { preset: 'custom', maxChars: 1_200, memoryMaxChars: 24_000, recentWindow: 8, maxMessageChars: 2_400 }
    })
    root = createRoot(container as unknown as Element)
    const renderCurrent = async () => {
      await act(async () => {
        root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
      })
    }
    await renderCurrent()
    // 40% of 1,200 total = 480 effective injected memory chars, never 24,000.
    expect(container.textContent).toContain('1200 total · 480 memory · 8 recent')
    expect(container.textContent).not.toContain('24000 memory')

    const windowInput = findInput(container, 'Recent window')!
    await fire(windowInput, 'focusin')
    await typeInto(windowInput, '10')
    await fire(windowInput, 'focusout')
    await renderCurrent()
    expect(useRooms.getState().rooms[0]?.promptBudget).toMatchObject({
      preset: 'custom',
      maxChars: 1_200,
      recentWindow: 10,
      maxMessageChars: 2_400
    })
  })

  it('keeps the stored memory usage meter within the 32,000-char cap when notes and archive are present', async () => {
    const manyDecisions = Array.from({ length: 220 }, (_, i) => ({
      id: `hd_${i}`,
      author: 'User',
      text: `[DECISION] Human rule ${i}: preserve deterministic ordering and backward compatibility across shard flushes ${'x'.repeat(80)}.\nSee \`src/rooms/rule-${i}.ts\`.`
    }))
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => advanceRoomMemory({ ...r, messages: [...r.messages, ...manyDecisions] }))
    }))
    updateRoomMemoryNotes('room-ui', 'Pinned constraint: keep all six locales localized. '.repeat(20))

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomMemorySection, { room: useRooms.getState().rooms[0]! }))
    })
    expect(useRooms.getState().rooms[0]?.memory?.archive?.length).toBeGreaterThan(0)
    expect(useRooms.getState().rooms[0]?.memory?.notes?.length).toBeGreaterThan(0)
    const match = /(\d[\d,]*)\s*\/\s*32,?000 chars/.exec(container.textContent)
    expect(match).not.toBeNull()
    const used = Number(match![1]!.replace(/,/g, ''))
    expect(used).toBeGreaterThan(0)
    expect(used).toBeLessThanOrEqual(32_000)
  })

  it('avoids React #185 update loops across rapid transient and turn-settle store updates', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let renders = 0
    function InspectorHarness() {
      const room = useRooms((s) => s.rooms.find((r) => r.id === 'room-ui'))
      renders++
      return room ? createElement(RoomMemorySection, { room }) : null
    }

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(InspectorHarness))
    })
    const initialRenders = renders

    await act(async () => {
      for (let i = 0; i < 100; i++) {
        useRooms.setState((s) => ({
          speakers: { ...s.speakers, 'room-ui': i % 2 === 0 ? 'Muse' : 'Dot' },
          turnProgress: { ...s.turnProgress, 'room-ui': { turn: i + 1, limit: 100 } }
        }))
      }
    })
    // Transient speaker/progress updates keep room object identity stable.
    expect(renders).toBe(initialRenders)

    await act(async () => {
      for (let i = 0; i < 40; i++) {
        useRooms.setState((s) => ({
          rooms: s.rooms.map((r) => advanceRoomMemory({
            ...r,
            messages: [...r.messages, { id: `burst_${i}`, author: 'Muse', authorBotId: 'muse', text: `[DECISION] Step ${i} confirmed` }]
          }))
        }))
      }
    })
    expect(renders).toBeLessThanOrEqual(initialRenders + 5)
    expect(useRooms.getState().rooms[0]?.memory?.foldedCount).toBe(42)
    const loopErrors = errorSpy.mock.calls.filter((args) => /#185|Maximum update depth|getSnapshot should be cached/i.test(String(args[0])))
    expect(loopErrors).toEqual([])
  })
})
