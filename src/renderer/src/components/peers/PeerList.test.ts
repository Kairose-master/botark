import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerSyncStateView } from '@shared/peerSync'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { PeerList } from './PeerList'

const peerState: PeerSyncStateView = {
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
  botApprovals: []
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
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    HTMLIFrameElement: win.HTMLIFrameElement,
    Element: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

function classes(root: { childNodes: Array<{ nodeType: number; attributes: Record<string, string>; childNodes: never[] }> }): string[] {
  const found: string[] = []
  const walk = (node: { nodeType: number; attributes: Record<string, string>; childNodes: typeof root.childNodes }) => {
    if (node.nodeType === 1 && node.attributes.class) found.push(node.attributes.class)
    for (const child of node.childNodes) walk(child)
  }
  walk(root as never)
  return found
}

describe('PeerList active row', () => {
  const initial = {
    settingsOpen: useBotStore.getState().settingsOpen,
    canvasOpen: useBotStore.getState().canvasOpen
  }
  let container: { childNodes: Array<{ nodeType: number; attributes: Record<string, string>; childNodes: never[] }> }
  let root: Root

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    useBotStore.setState(initial)
    usePeerSelection.getState().clear()
  })

  async function render(compact = false): Promise<void> {
    container = document.createElement('div') as unknown as typeof container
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
})
