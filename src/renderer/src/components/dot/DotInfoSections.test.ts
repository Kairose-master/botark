import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { DotAdapter } from '@adapters/dot/DotAdapter'
import { clickNode, findByAriaLabel, type TestNode } from '@/components/info/fakeDom'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { DotCredentialsAndQuotaSection, DotOrbitProfilesSection } from './DotInfoSections'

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
    value = ''
    checked = false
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
    type = 'button'

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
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
      if (name === 'disabled') this.disabled = true
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      if (this.disabled && event.type === 'click') return false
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

    click() {
      this.dispatchEvent(new FakeEvent('click'))
    }

    contains(other: FakeNode | null): boolean {
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }

    createElement(tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this)
    }

    createElementNS(_ns: string, tag: string): FakeNode {
      return new FakeNode(1, tag, this)
    }

    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this)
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
  Object.assign(doc, { documentElement: html, body, activeElement: body, visibilityState: 'visible', hasFocus: () => false })

  const storage = new Map<string, string>()
  const localStorage = {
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
    removeEventListener() {},
    dispatchEvent() { return true }
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLIFrameElement: win.HTMLIFrameElement,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

vi.mock('@/components/chat/NativeDocumentDialog', () => ({ NativeDocumentDialog: () => null }))

const STALE_LOGIN_ERROR =
  "Error invoking remote method 'bothub:dot:open-login': Error: ERR_FAILED (-2) loading 'https://chatgpt.com/dots'"

describe('Dot info sections stale login error recovery (#269)', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalAccounts = useBotStore.getState().accounts
  const originalBots = useBotStore.getState().bots
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      accounts: {
        acc_dot: {
          id: 'acc_dot',
          platformId: 'dot',
          status: 'error',
          statusDetail: STALE_LOGIN_ERROR,
          handle: 'dot@example.com',
          displayName: 'Dot'
        }
      },
      bots: [],
      selectedBotId: null
    })
    const dotAdapter = new DotAdapter()
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'dot' ? dotAdapter : undefined))
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    flushWorkspacePersistence()
    useBotStore.setState({ accounts: originalAccounts, bots: originalBots, selectedBotId: null })
    usePrefsStore.setState({ locale: originalLocale })
    vi.restoreAllMocks()
    delete (window as unknown as { electron?: unknown }).electron
  })

  it('clears a stale open-login error on the account card when quota refresh succeeds', async () => {
    Object.assign(window, {
      electron: {
        dot: {
          onEvent: () => () => undefined,
          authStatus: vi.fn(async () => ({ accountId: 'acc_dot', signedIn: true, handle: 'dot@example.com' })),
          rpc: vi.fn(async (req: { op: string }) => {
            if (req.op === 'rateLimits') {
              return { ok: true, data: { planType: 'pro', primary: { usedPercent: 12 } } }
            }
            return { ok: true, data: { items: [] } }
          })
        }
      }
    })

    await act(async () => {
      root.render(createElement(DotCredentialsAndQuotaSection, { accountId: 'acc_dot', botId: 'bot_dot' }))
      await Promise.resolve()
    })
    await clickNode(findByAriaLabel(container, 'Refresh')!)

    expect(container.textContent).toContain('12%')
    expect(useBotStore.getState().accounts['acc_dot']?.status).toBe('online')
    expect(useBotStore.getState().accounts['acc_dot']?.statusDetail).toBeUndefined()
  })

  it('clears a stale open-login error on the account card when Dot instance refresh succeeds', async () => {
    Object.assign(window, {
      electron: {
        dot: {
          onEvent: () => () => undefined,
          authStatus: vi.fn(async () => ({ accountId: 'acc_dot', signedIn: true, handle: 'dot@example.com' })),
          rpc: vi.fn(async (req: { op: string }) => {
            if (req.op === 'listDots') {
              return { ok: true, data: { items: [{ id: 'd1', displayName: 'My Dot', messagingRoomId: 'r1', activeRootThreadId: 't1' }] } }
            }
            return { ok: true, data: {} }
          })
        }
      }
    })

    await act(async () => {
      root.render(createElement(DotOrbitProfilesSection, { accountId: 'acc_dot', botId: 'bot_dot' }))
      await Promise.resolve()
    })
    await clickNode(findByAriaLabel(container, 'Refresh')!)

    expect(container.textContent).toContain('My Dot')
    expect(useBotStore.getState().accounts['acc_dot']?.status).toBe('online')
    expect(useBotStore.getState().accounts['acc_dot']?.statusDetail).toBeUndefined()
  })
})
