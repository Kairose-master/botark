import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applySidebarVisibilityRequest,
  defaultSidebarVisibility,
  type SidebarVisibilityPreferences,
  type SidebarVisibilityRequest
} from '@shared/sidebarVisibility'
import { allNodes, clickNode, findByAriaLabel, type TestNode } from '@/components/info/fakeDom'
import { usePrefsStore } from '@/store/prefsStore'
import { resetSidebarVisibilityStoreForTests, useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'
import { SidebarSettingsCard } from './SidebarSettingsCard'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    target: unknown = null
    currentTarget: unknown = null
    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
    }
    preventDefault() {
      this.defaultPrevented = true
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

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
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
      }
      return !event.defaultPrevented
    }
    click() {
      if (!this.disabled) this.dispatchEvent(new FakeEvent('click'))
    }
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
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  }
  Object.assign(doc, { defaultView: win })
  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(String(key), String(value))
    },
    removeItem: (key: string) => {
      storage.delete(key)
    },
    clear: () => {
      storage.clear()
    }
  }
  win.localStorage = localStorage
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

describe('SidebarSettingsCard', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root
  let remote: SidebarVisibilityPreferences
  let failNext = false

  const switchOf = (label: string) => findByAriaLabel(container, label)!
  const isOn = (label: string) => switchOf(label)?.attributes['aria-checked'] === 'true'

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    remote = defaultSidebarVisibility()
    failNext = false
    resetSidebarVisibilityStoreForTests(remote)
    Object.assign(window, {
      electron: {
        sidebarVisibility: {
          request: async (req: SidebarVisibilityRequest) => {
            if (failNext) {
              failNext = false
              throw new Error('disk full')
            }
            remote = applySidebarVisibilityRequest(remote, req)
            return remote
          },
          onChanged: () => () => {}
        }
      }
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    Reflect.deleteProperty(window, 'electron')
    resetSidebarVisibilityStoreForTests()
    usePrefsStore.setState({ locale: originalLocale })
  })

  async function renderCard() {
    await act(async () => {
      root.render(createElement(SidebarSettingsCard))
      await Promise.resolve()
    })
  }

  it('renders the master switch, all five entry toggles off by default, and a disabled reset', async () => {
    await renderCard()
    expect(container.textContent).toContain('Sidebar entries')
    expect(container.textContent).toContain('never deletes your goals, memories, skills, or connector settings')
    expect(isOn('Show all advanced entries')).toBe(false)
    for (const label of ['Connectors', 'Goals', 'Smart advice', 'Muse memory', 'Muse skills']) {
      expect(isOn(label), label).toBe(false)
    }
    const reset = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Reset to defaults'))!
    expect(reset.disabled).toBe(true)
  })

  it('toggles an individual entry and persists it through the bridge', async () => {
    await renderCard()
    await clickNode(switchOf('Connectors'))
    expect(isOn('Connectors')).toBe(true)
    expect(isOn('Goals')).toBe(false)
    expect(remote.entries.connectors).toBe(true)
  })

  it('master switch turns all five on; toggling one off releases the master switch and keeps the rest on', async () => {
    await renderCard()
    await clickNode(switchOf('Show all advanced entries'))
    expect(isOn('Show all advanced entries')).toBe(true)
    for (const label of ['Connectors', 'Goals', 'Smart advice', 'Muse memory', 'Muse skills']) {
      expect(isOn(label), label).toBe(true)
    }

    await clickNode(switchOf('Muse skills'))
    expect(isOn('Show all advanced entries')).toBe(false)
    expect(isOn('Muse skills')).toBe(false)
    for (const label of ['Connectors', 'Goals', 'Smart advice', 'Muse memory']) {
      expect(isOn(label), label).toBe(true)
    }
  })

  it('resets every toggle back to the decluttered defaults', async () => {
    await renderCard()
    await clickNode(switchOf('Show all advanced entries'))
    const reset = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Reset to defaults'))!
    expect(reset.disabled).toBe(false)
    await clickNode(reset)
    expect(useSidebarVisibilityStore.getState().prefs).toEqual(defaultSidebarVisibility())
    expect(isOn('Show all advanced entries')).toBe(false)
    expect(isOn('Connectors')).toBe(false)
  })

  it('keeps switches disabled until persisted preferences have hydrated', async () => {
    useSidebarVisibilityStore.setState({ hydrated: false })
    await renderCard()
    expect(switchOf('Show all advanced entries').disabled).toBe(true)
    expect(switchOf('Connectors').disabled).toBe(true)

    await act(async () => {
      useSidebarVisibilityStore.getState().hydrate(remote)
    })
    expect(switchOf('Show all advanced entries').disabled).toBe(false)
    expect(switchOf('Connectors').disabled).toBe(false)
  })

  it('surfaces an error and reverts the switch when saving fails', async () => {
    await renderCard()
    failNext = true
    await clickNode(switchOf('Goals'))
    expect(container.textContent).toContain('Could not save sidebar preferences.')
    expect(isOn('Goals')).toBe(false)
  })
})
