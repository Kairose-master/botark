import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerRoomView as PeerRoom, PeerSyncStateView } from '@shared/peerSync'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { usePromptStore } from '@/store/promptStore'
import { PeerRoomView } from './PeerRoomView'

vi.mock('@/services/peerSyncBridge', () => ({
  usePeerSyncState: vi.fn()
}))
vi.mock('@/components/chat/TranscriptExportMenu', () => ({ TranscriptExportMenu: () => null }))
vi.mock('@/components/ui/GrokBotMark', () => ({ GrokBotMark: () => null }))
vi.mock('@/components/ui/Menu', () => ({
  Menu: () => null,
  MenuTrigger: () => null,
  MenuContent: () => null,
  MenuItem: () => null,
  MENU_SURFACE: ''
}))

const sendRoom = vi.hoisted(() => vi.fn(async () => undefined))

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    key: string
    keyCode: number
    isComposing: boolean
    shiftKey: boolean

    constructor(type: string, init: { bubbles?: boolean; key?: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
      this.shiftKey = init.shiftKey ?? false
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
    type = 'text'
    selectionStart = 0
    selectionEnd = 0
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
    }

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
    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
    }
    blur() {}
    select() {}
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }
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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined, visibilityState: 'visible' })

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
    CompositionEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    CustomEvent: class extends FakeEvent { detail: unknown; constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail } },
    localStorage,
    electron: { peerSync: { sendRoom } },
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
  value: string
  selectionStart: number
  selectionEnd: number
  focus: () => void
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['aria-label'] === label)
}

function findByRole(root: TestNode, role: string): TestNode[] {
  return allNodes(root).filter((node) => node.attributes?.role === role)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(field: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set
  setter?.call(field, text)
  field.selectionStart = text.length
  field.selectionEnd = text.length
  await fire(field, 'input')
}

const room: PeerRoom = {
  roomId: 'room-demo',
  title: 'Demo Room',
  epoch: 1,
  joinedEpoch: 1,
  role: 'admin',
  muted: false,
  archived: false,
  left: false,
  adminRevoked: false,
  conflict: null,
  members: [
    { peerId: 'p1', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true },
    { peerId: 'p2', role: 'member', joinedEpoch: 1, label: 'Lin', linked: true }
  ],
  bots: []
}

const state = {
  peerId: 'p1',
  running: true,
  disabledReason: null,
  port: 1,
  hosts: [],
  inviteToken: null,
  inviteExpiresAt: null,
  peers: [],
  transcripts: {},
  rooms: [room],
  roomTranscripts: { 'room-demo': [] },
  localBots: [],
  pendingBots: [],
  botApprovals: [],
  relay: { enabled: false, url: null, status: 'off', error: null }
} as unknown as PeerSyncStateView

describe('PeerSync room composer "/" prompt menu', () => {
  const initialLocale = usePrefsStore.getState().locale
  const initialPrompts = usePromptStore.getInitialState()
  let container: TestNode
  let root: Root | undefined

  beforeEach(() => {
    sendRoom.mockClear()
    vi.mocked(usePeerSyncState).mockReturnValue(state)
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ selectedBotId: null, infoPanelOpen: false })
    usePromptStore.setState(
      {
        ...initialPrompts,
        templates: [
          {
            id: 'tpl-standup',
            title: 'Standup update',
            description: 'Share a short status update',
            trigger: 'standup',
            body: 'Yesterday: done. Today: {{cursor}}',
            pinned: false,
            usageCount: 0,
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: 'tpl-topic',
            title: 'Discuss topic',
            description: 'Ask the room about a topic',
            trigger: 'topic',
            body: 'Please discuss {{topic}} in {{room}}.',
            pinned: false,
            usageCount: 0,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      },
      true
    )
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    usePromptStore.setState(initialPrompts, true)
    usePrefsStore.setState({ locale: initialLocale })
  })

  async function renderComposer() {
    await act(async () => {
      root!.render(createElement(PeerRoomView, { roomId: 'room-demo' }))
    })
    const textarea = findByLabel(container, 'Message Demo Room')!
    await act(async () => textarea.focus())
    return textarea
  }

  it('opens on "/" and Enter inserts the template instead of sending', async () => {
    const textarea = await renderComposer()

    await typeInto(textarea, '/')
    expect(findByLabel(container, 'Prompt templates')).toBeDefined()
    await typeInto(textarea, '/stand')
    const options = findByRole(container, 'option')
    expect(options[0]?.textContent).toContain('/standup')

    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(textarea.value).toBe('Yesterday: done. Today: ')
    expect(textarea.selectionStart).toBe(textarea.value.length)
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
    expect(sendRoom).not.toHaveBeenCalled()
  })

  it('fills {{variables}} through the shared inline form', async () => {
    const textarea = await renderComposer()

    await typeInto(textarea, '/topic')
    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(findByLabel(container, 'Fill in template variables')).toBeDefined()
    await typeInto(findByLabel(container, 'Value for topic')!, 'release notes')
    await typeInto(findByLabel(container, 'Value for room')!, 'this room')
    await fire(findByLabel(container, 'Fill in template variables')!, 'submit')

    expect(textarea.value).toBe('Please discuss release notes in this room.')
    expect(sendRoom).not.toHaveBeenCalled()
  })

  it('keeps Enter-to-send and Shift+Enter when the menu is closed', async () => {
    const textarea = await renderComposer()

    await typeInto(textarea, 'hello room')
    expect(findByLabel(container, 'Prompt templates')).toBeUndefined()
    await fire(textarea, 'keydown', { key: 'Enter', shiftKey: true })
    expect(sendRoom).not.toHaveBeenCalled()

    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(sendRoom).toHaveBeenCalledWith('room-demo', 'hello room')
  })
})
