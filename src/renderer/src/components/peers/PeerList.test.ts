import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerRoomView, PeerSyncStateView } from '@shared/peerSync'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { PeerList } from './PeerList'

const basePeerState: PeerSyncStateView = {
  running: true,
  disabledReason: null,
  port: 1,
  hosts: [],
  inviteToken: null,
  inviteExpiresAt: null,
  peers: [{
    peerId: 'peer-active',
    label: 'Ada',
    status: 'paired',
    sas: null,
    remoteAccepted: true,
    connected: true,
    endpoints: [],
    caps: ['dm.v1', 'room.v1']
  }],
  transcripts: {},
  rooms: [],
  roomTranscripts: {},
  localBots: [],
  pendingBots: [],
  botApprovals: [],
  relay: { enabled: false, url: null, status: 'off', error: null }
}
let peerState: PeerSyncStateView = basePeerState

const defaultGroupRoom: PeerRoomView = {
  roomId: 'room-default',
  title: '默认群组房间',
  epoch: 1,
  joinedEpoch: 1,
  role: 'admin',
  muted: false,
  archived: false,
  left: false,
  adminRevoked: false,
  conflict: null,
  members: [{ peerId: 'peer-active', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true }],
  bots: []
}

vi.mock('@/services/peerSyncBridge', () => ({
  usePeerSyncState: () => peerState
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

    preventDefault() {
      this.defaultPrevented = true
    }

    stopPropagation() {
      this.propagationStopped = true
    }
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
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign({}, {
      setProperty(this: Record<string, unknown>, name: string, value: string) {
        this[name] = value
      }
    })

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get className(): string {
      return this.attributes.class ?? ''
    }

    set className(value: string) {
      this.attributes.class = value
    }

    get children(): FakeNode[] {
      return this.childNodes.filter((child) => child.nodeType === 1)
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }

    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }

    appendChild(child: FakeNode): FakeNode {
      return this.insertBefore(child, null)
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

    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      return !event.defaultPrevented
    }

    contains(): boolean {
      return false
    }

    focus() {}
    blur() {}

    createElement(tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createElementNS(_ns: string, tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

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
  Object.assign(doc, { documentElement: html, body, activeElement: body })
  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  }
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  win.localStorage = localStorage
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    HTMLIFrameElement: win.HTMLIFrameElement,
    Element: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = { nodeType: number; nodeValue?: string; attributes?: Record<string, string>; childNodes: TestNode[] }

function classes(root: TestNode): string[] {
  const found: string[] = []
  const walk = (node: TestNode) => {
    if (node.nodeType === 1 && node.attributes?.class) found.push(node.attributes.class)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return found
}

function textContent(root: TestNode): string {
  if (root.nodeType === 3) return root.nodeValue ?? ''
  return root.childNodes.map(textContent).join('')
}

describe('PeerList active row', () => {
  const initial = {
    settingsOpen: useBotStore.getState().settingsOpen,
    canvasOpen: useBotStore.getState().canvasOpen,
    locale: usePrefsStore.getState().locale,
    peerState
  }
  let container: TestNode
  let root: Root

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    peerState = initial.peerState
    usePrefsStore.setState({ locale: initial.locale })
    useBotStore.setState({ settingsOpen: initial.settingsOpen, canvasOpen: initial.canvasOpen })
    usePeerSelection.getState().clear()
  })

  async function render(compact = false): Promise<void> {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root.render(createElement(PeerList, { compact }))
    })
  }

  it('highlights the selected peer only while the DM view is the active surface', async () => {
    usePeerSelection.getState().selectPeer('peer-active')
    useBotStore.setState({ settingsOpen: false, canvasOpen: false })
    await render()
    expect(classes(container).some((value) => value.includes('bg-active'))).toBe(true)

    await act(async () => {
      useBotStore.setState({ settingsOpen: true, canvasOpen: false })
    })
    expect(classes(container).some((value) => value.includes('bg-active'))).toBe(false)

    await act(async () => {
      useBotStore.setState({ settingsOpen: false, canvasOpen: true })
    })
    expect(classes(container).some((value) => value.includes('bg-active'))).toBe(false)

    await act(async () => {
      useBotStore.setState({ settingsOpen: false, canvasOpen: false })
      root.render(createElement(PeerList, { compact: true }))
    })
    expect(classes(container).some((value) => value.includes('bg-active'))).toBe(true)
  })

  it('keeps the section fixed and its lists height-bounded so sibling sidebar sections cannot overlap it', async () => {
    peerState = { ...basePeerState, rooms: [defaultGroupRoom] }
    await render()
    const found = classes(container)
    expect(found.some((value) => value.split(' ').includes('shrink-0'))).toBe(true)
    expect(found.filter((value) => value.split(' ').includes('max-h-48'))).toHaveLength(2)
    expect(found.filter((value) => value.split(' ').includes('overflow-y-auto'))).toHaveLength(2)
  })

  it('shows the group rooms empty state once when there are no rooms', async () => {
    peerState = { ...basePeerState, rooms: [] }
    await render()
    const text = textContent(container)
    expect(text.split('No group rooms yet')).toHaveLength(2)
    expect(text).not.toContain(defaultGroupRoom.title)
  })

  it('shows the default group room instead of the empty state', async () => {
    peerState = { ...basePeerState, rooms: [defaultGroupRoom] }
    await render()
    const text = textContent(container)
    expect(text).not.toContain('No group rooms yet')
    expect(text.split(defaultGroupRoom.title)).toHaveLength(2)
  })

  it('does not show the empty state when every room is archived', async () => {
    peerState = { ...basePeerState, rooms: [{ ...defaultGroupRoom, archived: true }] }
    await render()
    const text = textContent(container)
    expect(text).not.toContain('No group rooms yet')
    expect(text).toContain(defaultGroupRoom.title)
  })
})
