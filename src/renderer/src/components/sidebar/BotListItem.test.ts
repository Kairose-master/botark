import { act, createContext, createElement, Fragment, useContext, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useOverlayStore } from '@/lib/overlay'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { useRooms } from '@/rooms/roomStore'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { NEW_ROOM_ID } from '@/rooms/roomExport'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'
import { BotList } from './BotList'
import { PeerRoomInspectorPanel } from '@/components/peers/PeerRoomInspectorPanel'
import { BotListItem, type BotRowLayout } from './BotListItem'

const peerMock = vi.hoisted(() => ({
  state: null as import('@shared/peerSync').PeerSyncStateView | null
}))
vi.mock('@/services/peerSyncBridge', () => ({
  usePeerSyncState: () => peerMock.state
}))

// react-dom/client caches DOM availability at import time, so install the
// minimal Node host before static imports evaluate.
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
    isComposing = false

    constructor(type: string, init: { key?: string; keyCode?: number; bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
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
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    draggable = false
    disabled = false
    type = 'text'
    maxLength = -1
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string {
      return this.currentValue
    }

    set value(next: string) {
      this.currentValue = String(next)
    }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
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
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
    }

    getAttribute(name: string): string | null {
      return this.attributes[name] ?? null
    }

    getAttributeNames(): string[] {
      return Object.keys(this.attributes)
    }

    hasAttribute(name: string): boolean {
      return Object.hasOwn(this.attributes, name)
    }

    [Symbol.for('nodejs.util.inspect.custom')](): string {
      return `<${this.nodeName.toLowerCase()} ${Object.entries(this.attributes).map(([k, v]) => `${k}="${v}"`).join(' ')}>`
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
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }

    contains(other: FakeNode | null): boolean {
      let cursor = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }

    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
    }

    blur() {
      const doc = this.ownerDocument as unknown as { activeElement: FakeNode; body: FakeNode }
      if (doc.activeElement === this) doc.activeElement = doc.body
    }

    select() {}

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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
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
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  })
})

interface MenuContextValue {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const RadixMenuContext = createContext<MenuContextValue>({ open: false, onOpenChange: () => {} })

vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(RadixMenuContext.Provider, { value: { open, onOpenChange } }, children),
  Trigger: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => {
    const ctx = useContext(RadixMenuContext)
    return createElement(
      'button',
      {
        type: 'button',
        ...props,
        'data-state': ctx.open ? 'open' : 'closed',
        onClick: () => ctx.onOpenChange(!ctx.open)
      },
      children
    )
  },
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(RadixMenuContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Content: ({ children, sideOffset: _sideOffset, side: _side, align: _align, alignOffset: _alignOffset, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', { role: 'menu', ...props }, children),
  Item: ({ onSelect, disabled, children, ...props }: Record<string, unknown> & {
    onSelect?: (event: FakeEventLike) => void
    disabled?: boolean
    children?: ReactNode
  }) => {
    const ctx = useContext(RadixMenuContext)
    return createElement(
      'div',
      {
        role: 'menuitem',
        ...props,
        onClick: () => {
          if (disabled) return
          const event: FakeEventLike = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
          onSelect?.(event)
          if (!event.defaultPrevented) ctx.onOpenChange(false)
        }
      },
      children
    )
  },
  Label: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('div', props, children),
  Separator: (props: Record<string, unknown>) => createElement('hr', props)
}))

interface FakeEventLike {
  defaultPrevented: boolean
  preventDefault: () => void
}

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ seed }: { seed: string }) => createElement('span', { 'data-bot-avatar': seed })
}))

vi.mock('@/components/ui/BotAvatarEditorDialog', () => ({
  BotAvatarEditorDialog: () => null
}))

vi.mock('./ConfigureSectionsDialog', () => ({
  ConfigureSectionsDialog: () => null
}))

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

function findByAttr(root: TestNode, name: string, value?: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes && (value === undefined ? name in node.attributes : node.attributes[name] === value))
}

function findInput(root: TestNode, label: string): TestNode | undefined {
  return findByAttr(root, 'aria-label', label)
}

function findItem(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.role === 'menuitem' && node.textContent.trim() === label)
}

async function fire(node: TestNode, type: string, init: { key?: string } = {}) {
  let allowed = true
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: { key?: string }) => unknown
    allowed = node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return allowed
}

async function typeInto(input: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  setter?.call(input, text)
  await fire(input, 'input')
}

function makeBot(id = 'bot-1'): Bot {
  return {
    id,
    name: 'Helper Bot',
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'grp-a',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

const overlayCount = () => useOverlayStore.getState().count

describe('sidebar overlay lock and inline rename', () => {
  const initialBots = useBotStore.getState().bots
  const initialGroups = useBotStore.getState().groups
  const initialCollapsed = useBotStore.getState().sidebarCollapsed
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useOverlayStore.setState({ count: 0 })
    useBotStore.setState({
      bots: [makeBot()],
      groups: [
        { id: 'grp-a', name: 'Alpha' },
        { id: 'grp-b', name: 'Beta' }
      ],
      collapsedGroups: { 'grp-a': false, 'grp-b': false },
      sidebarCollapsed: false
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
    flushWorkspacePersistence()
    useOverlayStore.setState({ count: 0 })
    useBotStore.setState({ bots: initialBots, groups: initialGroups, sidebarCollapsed: initialCollapsed })
    usePrefsStore.setState({ locale: initialLocale })
    useRooms.setState({ rooms: [], speakers: {} })
    usePeerSelection.getState().clear()
    usePeerRoomPrefs.setState({ pinned: {}, lastRead: {}, appearance: {} })
    peerMock.state = null
  })

  it('does not open a menu or hold the overlay lock when right-clicking a collapsed-rail bot', async () => {
    const bot = useBotStore.getState().bots[0]!
    await act(async () => {
      root.render(createElement(BotListItem, {
        bot,
        layout: 'collapsed',
        status: 'online',
        last: undefined,
        typing: false,
        selected: false,
        onSelect: () => {}
      }))
    })

    const row = findByAttr(container, 'data-bot-row')!
    expect(row).toBeDefined()
    expect(findByAttr(container, 'aria-label', `Actions for ${bot.name}`)).toBeUndefined()
    expect(overlayCount()).toBe(0)

    const allowed = await fire(row, 'contextmenu')

    expect(allowed).toBe(true)
    expect(findByAttr(container, 'role', 'menu')).toBeUndefined()
    expect(overlayCount()).toBe(0)

    await fire(row, 'contextmenu')
    expect(overlayCount()).toBe(0)
  })

  it.each(['expanded', 'pinned'] as BotRowLayout[])(
    'holds the overlay lock across menu → rename in %s layout and releases it on commit and cancel',
    async (layout) => {
      const bot = useBotStore.getState().bots[0]!
      await act(async () => {
        root.render(createElement(BotListItem, {
          bot,
          layout,
          status: 'online',
          last: undefined,
          typing: false,
          selected: false,
          onSelect: () => {}
        }))
      })
      expect(overlayCount()).toBe(0)

      const counts: number[] = []
      const unsubscribe = useOverlayStore.subscribe((state) => counts.push(state.count))
      try {
        await fire(findByAttr(container, 'data-bot-row')!, 'contextmenu')
        expect(findByAttr(container, 'role', 'menu')).toBeDefined()
        expect(overlayCount()).toBeGreaterThan(0)

        await fire(findItem(container, 'Rename')!, 'click')
        const input = findInput(container, 'Bot name')!
        expect(input).toBeDefined()
        expect(findByAttr(container, 'role', 'menu')).toBeUndefined()
        expect(overlayCount()).toBeGreaterThan(0)
        expect(counts).not.toContain(0)

        await typeInto(input, 'Renamed Helper')
        await fire(input, 'keydown', { key: 'Enter' })

        expect(useBotStore.getState().bots[0]!.name).toBe('Renamed Helper')
        expect(findInput(container, 'Bot name')).toBeUndefined()
        expect(overlayCount()).toBe(0)
        const row = findByAttr(container, 'data-bot-row')!
        expect((document.activeElement as unknown) === (row as unknown)).toBe(true)

        await fire(row, 'contextmenu')
        expect(overlayCount()).toBeGreaterThan(0)
        await fire(findItem(container, 'Rename')!, 'click')
        const cancelInput = findInput(container, 'Bot name')!
        expect(overlayCount()).toBeGreaterThan(0)

        await typeInto(cancelInput, 'Discarded Name')
        await fire(cancelInput, 'keydown', { key: 'Escape' })

        expect(useBotStore.getState().bots[0]!.name).toBe('Renamed Helper')
        expect(overlayCount()).toBe(0)
        const restoredRow = findByAttr(container, 'data-bot-row')!
        expect((document.activeElement as unknown) === (restoredRow as unknown)).toBe(true)
      } finally {
        unsubscribe()
      }
    }
  )

  it('flexes to fill the remaining sidebar height instead of claiming h-full over sibling sections', async () => {
    await act(async () => {
      root.render(createElement(BotList))
    })
    expect(container.childNodes[0]!.attributes.class).toContain('flex-1')
    expect(container.childNodes[0]!.attributes.class).not.toContain('h-full')

    await act(async () => {
      useBotStore.setState({ sidebarCollapsed: true })
      root.render(createElement(BotList))
    })
    expect(container.childNodes[0]!.attributes.class).toContain('flex-1')
    expect(container.childNodes[0]!.attributes.class).not.toContain('h-full')
  })

  it('lists platform group chats in workspace sections alongside regular bots', async () => {
    const workspaceBot = makeBot()
    const groupBot: Bot = {
      ...makeBot('group-bot'),
      name: 'Research Room',
      platformId: 'grok',
      isGroup: true
    }
    useBotStore.setState({
      bots: [workspaceBot, groupBot],
      groups: [{ id: 'grp-a', name: 'Workspace' }],
      sidebarCollapsed: false
    })
    await act(async () => {
      root.render(createElement(BotList))
    })

    const text = container.textContent
    expect(text).toContain('Helper Bot')
    expect(text).toContain('Research Room')
    expect(text.indexOf('Helper Bot')).toBeLessThan(text.indexOf('Research Room'))
  })

  it('shows Pin for platform group chats like regular bots and supports unpin/repin', async () => {
    const workspaceBot = makeBot('workspace-bot')
    const groupBot: Bot = {
      ...makeBot('group-bot'),
      name: 'Research Room',
      platformId: 'grok',
      isGroup: true
    }
    const renderItem = (bot: Bot) => act(async () => {
      root.render(createElement(BotListItem, {
        bot,
        status: 'online',
        last: undefined,
        typing: false,
        selected: false,
        onSelect: () => {}
      }))
    })

    await renderItem(workspaceBot)
    await fire(findByAttr(container, 'data-bot-row')!, 'contextmenu')
    expect(findItem(container, 'Pin')).toBeDefined()

    await renderItem(groupBot)
    await fire(findByAttr(container, 'data-bot-row')!, 'contextmenu')
    const groupPin = findItem(container, 'Pin')
    expect(groupPin).toBeDefined()
    expect(findItem(container, 'Unpin')).toBeUndefined()

    await renderItem({ ...groupBot, pinned: true })
    await fire(findByAttr(container, 'data-bot-row')!, 'contextmenu')
    const unpin = findItem(container, 'Unpin')
    expect(unpin).toBeDefined()
    expect(findItem(container, 'Pin')).toBeUndefined()

    useBotStore.setState({ bots: [{ ...groupBot, pinned: true }] })
    await fire(unpin!, 'click')
    expect(useBotStore.getState().bots[0]?.pinned).toBe(false)

    useBotStore.setState({ bots: [groupBot] })
    await renderItem(groupBot)
    await fire(findByAttr(container, 'data-bot-row')!, 'contextmenu')
    const moveTo = findItem(container, 'Beta')
    expect(moveTo).toBeDefined()
    await fire(moveTo!, 'click')
    expect(useBotStore.getState().bots.find((bot) => bot.id === 'group-bot')?.groupId).toBe('grp-b')
  })

  it('restores focus to the section toggle after rename and scopes the drag tooltip to the toggle button', async () => {
    await act(async () => {
      root.render(createElement(BotList))
    })

    const header = findByAttr(container, 'data-section-header')!
    expect(header.attributes.title).toBeUndefined()

    const toggle = findByAttr(header, 'aria-controls', 'group-grp-a')!
    expect(toggle.attributes.title).toBe('Drag to reorder')

    const actions = findByAttr(header, 'aria-label', 'Section actions for Alpha')!
    expect(actions.attributes.title).toBeUndefined()

    await fire(actions, 'click')
    expect(overlayCount()).toBeGreaterThan(0)

    await fire(findItem(container, 'Rename')!, 'click')
    const input = findInput(container, 'Section name')!
    expect(overlayCount()).toBeGreaterThan(0)

    await typeInto(input, 'Core')
    await fire(input, 'keydown', { key: 'Enter' })

    expect(useBotStore.getState().groups[0]!.name).toBe('Core')
    expect(findInput(container, 'Section name')).toBeUndefined()
    expect(overlayCount()).toBe(0)
    const restoredToggle = findByAttr(container, 'aria-controls', 'group-grp-a')!
    expect(restoredToggle === toggle).toBe(false)
    expect((document.activeElement as unknown) === (restoredToggle as unknown)).toBe(true)
  })

  it('lists local rooms, peer group rooms and platform group chats in the top workspace section with bots', async () => {
    const workspaceBot = makeBot()
    const groupBot: Bot = { ...makeBot('group-bot'), name: 'Research Room', platformId: 'grok', isGroup: true, unread: 3 }
    const localRoom = {
      id: 'room-local',
      title: 'Launch Room',
      pinned: false,
      members: [{ botId: 'bot-1', accountId: 'acc-1', platform: 'hermes' as const, name: 'Helper Bot', cursor: 0 }],
      messages: [{ id: 'm1', author: 'Helper Bot', authorBotId: 'bot-1', text: 'All set', createdAt: Date.now() - 60_000 }],
      mode: 'auto' as const,
      limit: 6,
      brief: '',
      unread: 2
    }
    peerMock.state = {
      running: true,
      disabledReason: null,
      port: 1,
      hosts: [],
      inviteToken: null,
      inviteExpiresAt: null,
      peers: [],
      transcripts: {},
      localBots: [],
      pendingBots: [],
      botApprovals: [],
      relay: { enabled: false, url: null, status: 'off', error: null },
      rooms: [{
        roomId: 'peer-room',
        title: '默认群组房间',
        epoch: 1,
        joinedEpoch: 1,
        role: 'admin',
        muted: false,
        archived: false,
        left: false,
        adminRevoked: false,
        conflict: null,
        members: [{ peerId: 'p1', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true }],
        bots: []
      }],
      roomTranscripts: {
        'peer-room': [{
          id: 'pm1',
          roomId: 'peer-room',
          epoch: 1,
          lamport: 1,
          from: 'p1',
          body: 'Hello room',
          at: Date.now() - 30_000,
          direction: 'in'
        }]
      }
    }
    useRooms.setState({ rooms: [localRoom], speakers: {} })
    useBotStore.setState({
      bots: [workspaceBot, groupBot],
      groups: [{ id: 'grp-a', name: 'Workspace' }, { id: 'grp-b', name: 'Beta' }],
      sidebarCollapsed: false
    })
    await act(async () => {
      root.render(createElement(BotList))
    })
    const text = container.textContent
    expect(text).toContain('Helper Bot')
    expect(text).toContain('Research Room')
    expect(text).toContain('Launch Room')
    expect(text).toContain('默认群组房间')
    expect(text).toContain('Hello room')
    expect(text).not.toContain('Group chats')
    expect(text).not.toContain('Group rooms')
    const rows = allNodes(container).filter((node) => node.attributes?.['data-bot-row'] !== undefined)
    expect(rows.length).toBeGreaterThanOrEqual(4)
  })

  it('offers the same room row menu actions for local rooms and pins them into the pinned grid', async () => {
    const localRoom = {
      id: 'room-local',
      title: 'Launch Room',
      pinned: false,
      members: [{ botId: 'bot-1', accountId: 'acc-1', platform: 'hermes' as const, name: 'Helper Bot', cursor: 0 }],
      messages: [],
      mode: 'auto' as const,
      limit: 6,
      brief: ''
    }
    useRooms.setState({ rooms: [localRoom], speakers: {} })
    useBotStore.setState({
      bots: [makeBot()],
      groups: [{ id: 'grp-a', name: 'Workspace' }],
      sidebarCollapsed: false
    })
    await act(async () => {
      root.render(createElement(BotList))
    })

    await fire(findByAttr(container, 'aria-label', 'Actions for Launch Room')!, 'click')
    expect(findItem(container, 'Pin')).toBeDefined()
    expect(findItem(container, 'Rename')).toBeDefined()
    expect(findItem(container, 'Room appearance')).toBeDefined()
    expect(findItem(container, 'Export Markdown')).toBeDefined()
    expect(findItem(container, 'Delete')).toBeDefined()
    await fire(findItem(container, 'Pin')!, 'click')
    expect(useRooms.getState().rooms[0]?.pinned).toBe(true)

    await act(async () => {
      root.render(createElement(BotList))
    })
    expect(findByAttr(container, 'aria-label', 'Pinned')).toBeDefined()
    expect(container.textContent).toContain('Launch Room')
  })

  it('offers peer group room row actions and supports pin, rename and mute', async () => {
    const sync = {
      renameRoom: vi.fn(async () => peerMock.state!),
      setRoomMuted: vi.fn(async () => peerMock.state!),
      setRoomArchived: vi.fn(async () => peerMock.state!),
      leaveRoom: vi.fn(async () => peerMock.state!)
    }
    ;(globalThis.window as unknown as { electron?: unknown }).electron = { peerSync: sync }
    peerMock.state = {
      running: true,
      disabledReason: null,
      port: 1,
      hosts: [],
      inviteToken: null,
      inviteExpiresAt: null,
      peers: [],
      transcripts: {},
      localBots: [],
      pendingBots: [],
      botApprovals: [],
      relay: { enabled: false, url: null, status: 'off', error: null },
      rooms: [{
        roomId: 'peer-room',
        title: '默认群组房间',
        epoch: 1,
        joinedEpoch: 1,
        role: 'admin',
        muted: false,
        archived: false,
        left: false,
        adminRevoked: false,
        conflict: null,
        members: [{ peerId: 'p1', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true }],
        bots: []
      }],
      roomTranscripts: {}
    }
    useBotStore.setState({
      bots: [makeBot()],
      groups: [{ id: 'grp-a', name: 'Workspace' }],
      sidebarCollapsed: false
    })
    await act(async () => {
      root.render(createElement(BotList))
    })

    await fire(findByAttr(container, 'aria-label', 'Actions for 默认群组房间')!, 'click')
    expect(findItem(container, 'Pin')).toBeDefined()
    expect(findItem(container, 'Rename')).toBeDefined()
    expect(findItem(container, 'Room appearance')).toBeDefined()
    expect(findItem(container, 'Mute room')).toBeDefined()
    expect(findItem(container, 'Archive room')).toBeDefined()
    expect(findItem(container, 'Leave room')).toBeDefined()
    await fire(findItem(container, 'Pin')!, 'click')
    expect(usePeerRoomPrefs.getState().pinned['peer-room']).toBe(true)

    await fire(findByAttr(container, 'aria-label', 'Actions for 默认群组房间')!, 'click')
    await fire(findItem(container, 'Rename')!, 'click')
    const input = findInput(container, 'Group room name')!
    expect(input).toBeDefined()
    await typeInto(input, 'Team Room')
    await fire(input, 'keydown', { key: 'Enter' })
    expect(sync.renameRoom).toHaveBeenCalledWith('peer-room', 'Team Room')

    await fire(findByAttr(container, 'aria-label', 'Actions for 默认群组房间')!, 'click')
    await fire(findItem(container, 'Mute room')!, 'click')
    expect(sync.setRoomMuted).toHaveBeenCalledWith('peer-room', true)

    await fire(findByAttr(container, 'aria-label', 'Actions for 默认群组房间')!, 'click')
    await fire(findItem(container, 'Leave room')!, 'click')
    expect(sync.leaveRoom).not.toHaveBeenCalled()
    expect(findItem(container, 'Confirm')).toBeDefined()
    await fire(findItem(container, 'Confirm')!, 'click')
    expect(sync.leaveRoom).toHaveBeenCalledWith('peer-room')
    delete (globalThis.window as unknown as { electron?: unknown }).electron
  })

  it('requires a second click and catches errors when leaving a PeerSync room from the sidebar', async () => {
    const sync = {
      renameRoom: vi.fn(async () => peerMock.state!),
      setRoomMuted: vi.fn(async () => peerMock.state!),
      setRoomArchived: vi.fn(async () => peerMock.state!),
      leaveRoom: vi.fn(async () => {
        throw new Error('leave failed')
      })
    }
    ;(globalThis.window as unknown as { electron?: unknown }).electron = { peerSync: sync }
    peerMock.state = {
      running: true,
      disabledReason: null,
      port: 1,
      hosts: [],
      inviteToken: null,
      inviteExpiresAt: null,
      peers: [],
      transcripts: {},
      localBots: [],
      pendingBots: [],
      botApprovals: [],
      relay: { enabled: false, url: null, status: 'off', error: null },
      rooms: [{
        roomId: 'peer-room',
        title: '默认群组房间',
        epoch: 1,
        joinedEpoch: 1,
        role: 'admin',
        muted: false,
        archived: false,
        left: false,
        adminRevoked: false,
        conflict: null,
        members: [{ peerId: 'p1', role: 'admin', joinedEpoch: 1, label: 'Ada', linked: true }],
        bots: []
      }],
      roomTranscripts: {}
    }
    useBotStore.setState({
      bots: [makeBot()],
      groups: [{ id: 'grp-a', name: 'Workspace' }],
      sidebarCollapsed: false
    })
    await act(async () => {
      root.render(createElement(BotList))
    })

    await fire(findByAttr(container, 'aria-label', 'Actions for 默认群组房间')!, 'click')
    await fire(findItem(container, 'Leave room')!, 'click')
    expect(sync.leaveRoom).not.toHaveBeenCalled()
    expect(findItem(container, 'Confirm')).toBeDefined()

    await fire(findItem(container, 'Confirm')!, 'click')
    expect(sync.leaveRoom).toHaveBeenCalledWith('peer-room')
    await vi.waitFor(() => {
      expect(container.textContent).toContain('leave failed')
    })
    delete (globalThis.window as unknown as { electron?: unknown }).electron
  })

  it('keeps new group chat and new room entries accessible from the workspace footer', async () => {
    useBotStore.setState({
      bots: [makeBot()],
      groups: [{ id: 'grp-a', name: 'Workspace' }],
      sidebarCollapsed: false,
      selectedBotId: 'bot-1'
    })
    await act(async () => {
      root.render(createElement(BotList))
    })

    const newChat = findByAttr(container, 'aria-label', 'New group chat')!
    expect(newChat).toBeDefined()
    await fire(newChat, 'click')
    expect(useBotStore.getState().selectedBotId).toBe(NEW_ROOM_ID)

    const newRoom = findByAttr(container, 'aria-label', 'New room')!
    expect(newRoom).toBeDefined()
    await fire(newRoom, 'click')
    expect(usePeerSelection.getState().creatingRoom).toBe(true)
    expect(useBotStore.getState().selectedBotId).toBe(null)
  })

  it('includes local rooms in the collapsed rail with accessible titles', async () => {
    const localRoom = {
      id: 'room-local',
      title: 'Launch Room',
      pinned: false,
      members: [{ botId: 'bot-1', accountId: 'acc-1', platform: 'hermes' as const, name: 'Helper Bot', cursor: 0 }],
      messages: [],
      mode: 'auto' as const,
      limit: 6,
      brief: ''
    }
    useRooms.setState({ rooms: [localRoom], speakers: {} })
    useBotStore.setState({
      bots: [makeBot()],
      groups: [{ id: 'grp-a', name: 'Workspace' }],
      sidebarCollapsed: true
    })
    await act(async () => {
      root.render(createElement(BotList))
    })
    expect(allNodes(container).some((node) =>
      node.attributes?.['data-bot-row'] !== undefined && node.attributes?.title === 'Launch Room'
    )).toBe(true)
    expect(findByAttr(container, 'aria-label', 'New group chat')).toBeDefined()
    expect(findByAttr(container, 'aria-label', 'New room')).toBeDefined()
  })


  it('resets PeerRoomInspectorPanel leave/rename confirmation state when keyed to another room', async () => {
    const sync = {
      leaveRoom: vi.fn(async () => peerMock.state!),
      renameRoom: vi.fn(async () => peerMock.state!)
    }
    ;(globalThis.window as unknown as { electron?: unknown }).electron = { peerSync: sync }
    const room = (roomId: string) => ({
      roomId,
      title: `Room ${roomId}`,
      epoch: 1,
      joinedEpoch: 1,
      role: 'admin' as const,
      muted: false,
      archived: false,
      left: false,
      adminRevoked: false,
      conflict: null,
      members: [{ peerId: 'p1', role: 'admin' as const, joinedEpoch: 1, label: 'Ada', linked: true }],
      bots: []
    })
    peerMock.state = {
      running: true,
      disabledReason: null,
      port: 1,
      hosts: [],
      inviteToken: null,
      inviteExpiresAt: null,
      peers: [],
      transcripts: {},
      localBots: [],
      pendingBots: [],
      botApprovals: [],
      relay: { enabled: false, url: null, status: 'off', error: null },
      rooms: [room('room-a'), room('room-b')],
      roomTranscripts: {}
    }
    await act(async () => {
      root.render(createElement(PeerRoomInspectorPanel, { key: 'room-a', roomId: 'room-a' }))
    })
    const leaveButton = () => allNodes(container).find((node) =>
      node.nodeName === 'BUTTON' && ['Leave room', 'Confirm'].includes(node.textContent.trim())
    )
    expect(leaveButton()?.textContent.trim()).toBe('Leave room')
    await fire(leaveButton()!, 'click')
    expect(leaveButton()?.textContent.trim()).toBe('Confirm')

    await act(async () => {
      root.render(createElement(PeerRoomInspectorPanel, { key: 'room-b', roomId: 'room-b' }))
    })
    expect(container.textContent).toContain('Room room-b')
    expect(leaveButton()?.textContent.trim()).toBe('Leave room')
    delete (globalThis.window as unknown as { electron?: unknown }).electron
  })

})
