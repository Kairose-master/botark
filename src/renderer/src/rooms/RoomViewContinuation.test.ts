import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { translate } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot } from '@/types'
import type { CollabRoom, RoomMember } from './model'
import { flushRoomPersistence, stopRoom, submitBrief, useRooms } from './roomStore'
import { RoomView } from './RoomView'

vi.mock('@/components/chat/PromptSlashMenu', () => ({
  usePromptSlashMenu: () => ({
    handleKey: () => false,
    menu: null,
    button: null,
    textareaProps: {},
    sync: () => {}
  })
}))
vi.mock('@/components/chat/TranscriptSearchBar', () => ({
  TranscriptSearchBar: () => null,
  TranscriptSearchButton: () => null
}))
vi.mock('@/components/chat/MarkdownText', () => ({
  MarkdownText: () => null
}))
vi.mock('@/components/chat/MediaPreview', () => ({
  MediaPreview: () => null
}))
vi.mock('@/components/chat/NativeDocumentDialog', () => ({
  NativeDocumentDialog: () => null
}))
vi.mock('@/rooms/RoomGoalStrip', () => ({
  RoomGoalStrip: () => null
}))
vi.mock('@/rooms/WorkspaceTools', () => ({
  WorkspaceTools: () => null
}))
vi.mock('@/components/ui/GrokBotMark', () => ({
  GrokBotMark: () => null
}))
vi.mock('@/components/ui/Menu', () => ({
  Menu: () => null,
  MenuTrigger: () => null,
  MenuContent: () => null,
  MenuItem: () => null,
  MENU_SURFACE: ''
}))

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
    scrollHeight = 0
    scrollTop = 0
    clientHeight = 0
    disabled = false
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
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
    CustomEvent: class extends FakeEvent { detail: unknown; constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail } },
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1 },
    cancelAnimationFrame: () => {}
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    CustomEvent: win.CustomEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    CSS: { escape: (value: string) => value },
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function findByAttr(root: TestNode, name: string): TestNode | undefined {
  if (root.attributes?.[name] !== undefined) return root
  for (const child of root.childNodes) {
    const found = findByAttr(child, name)
    if (found) return found
  }
  return undefined
}

function findContinueButton(root: TestNode): TestNode | undefined {
  const walk = (node: TestNode): TestNode | undefined => {
    if (node.attributes?.['data-testid'] === 'room-continue-rounds') return node
    for (const child of node.childNodes) {
      const found = walk(child)
      if (found) return found
    }
    return undefined
  }
  return walk(root)
}

const members: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'dot', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

describe('RoomView round-limit continuation banner (#249)', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root | undefined
  let sent: OutgoingMessage[]

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ infoPanelOpen: false, selectedBotId: 'room-cont' })
    const room: CollabRoom = {
      id: 'room-cont',
      title: 'Continuation Room',
      members,
      mode: 'auto',
      limit: 2,
      brief: '',
      messages: []
    }
    useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
    useBotStore.setState({
      infoPanelOpen: false,
      selectedBotId: 'room-cont',
      bots: members.map((m) => ({
        id: m.botId, name: m.name, emoji: '', description: '', platformId: m.platform, groupId: 'g1',
        accountIds: [m.accountId], activeAccountId: m.accountId, memory: [], notes: '', createdAt: 1, unread: 0
      } as Bot)),
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'dot', displayName: 'Muse', handle: 'muse', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
      },
      typing: {},
      activity: {}
    })
    sent = []
    let emit!: (msg: IncomingMessage) => void
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        sent.push(msg)
        const n = sent.length
        const text = n >= 3
          ? '[FINAL]\nContinuation finished.'
          : `@${msg.accountId === 'acc_muse' ? 'Dot' : 'Muse'} keep going ${n}`
        emit({ id: `r_${n}`, conversationId: msg.conversationId, accountId: msg.accountId, text, createdAt: n })
        return { messageId: `rcpt_${n}`, acceptedAt: n, sessionId: 'sess-1' }
      }
    } as unknown as PlatformAdapter)
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount() })
      root = undefined
    }
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    stopRoom('room-cont')
    flushRoomPersistence()
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
  })

  it('shows the continuation action when the run hits the round cap and resumes to [FINAL] on click without React #185 loops', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomView, { id: 'room-cont' }))
    })
    expect(findContinueButton(container)).toBeUndefined()

    await act(async () => {
      await submitBrief('room-cont', '@Muse start a three-step exchange')
    })
    expect(sent).toHaveLength(2)
    const continueBtn = findContinueButton(container)
    expect(continueBtn).toBeDefined()
    expect(continueBtn!.textContent).toBe('Continue for 2 more rounds')
    expect(container.textContent).toContain('Round limit reached (2)')
    expect(container.textContent).not.toContain('Retry round')

    await act(async () => {
      continueBtn!.dispatchEvent(new Event('click'))
    })
    expect(sent).toHaveLength(3)
    expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
    expect(findContinueButton(container)).toBeUndefined()
    const loopErrors = errorSpy.mock.calls.filter((args) => /#185|Maximum update depth|getSnapshot should be cached/i.test(String(args[0])))
    expect(loopErrors).toEqual([])
  })

  it.each(['zh', 'en', 'ja', 'es', 'ko', 'ca'] as const)('renders localized continuation button in %s', async (locale: Locale) => {
    usePrefsStore.setState({ locale })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomView, { id: 'room-cont' }))
    })
    await act(async () => {
      await submitBrief('room-cont', '@Muse localize the pause')
    })
    const button = findContinueButton(container)
    expect(button).toBeDefined()
    expect(button!.textContent).toBe(translate(locale, 'Continue for {count} more rounds', { count: 2 }))
  })

  it('shows @speaker Replying… in the room header capsule instead of the member count while a member is speaking', async () => {
    useRooms.setState((s) => ({ speakers: { ...s.speakers, 'room-cont': 'Muse' } }))
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(RoomView, { id: 'room-cont' }))
    })
    const capsule = findByAttr(container, 'data-room-header-capsule')
    expect(capsule).toBeDefined()
    const status = findByAttr(capsule!, 'data-capsule-status')
    expect(status?.textContent).toBe('@Muse Replying…')
    expect(status?.textContent).not.toContain('Members')
  })

})
