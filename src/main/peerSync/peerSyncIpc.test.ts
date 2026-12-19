import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { PEER_SYNC_CHANNELS, PEER_SYNC_UNAVAILABLE, type PeerSyncStateView } from '@shared/peerSync'

const dir = mkdtempSync(join(tmpdir(), 'peersync-ipc-'))
let encryptionAvailable = true
const secrets = new Map<string, string>()
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
const mainFrame = { id: 'main' }
const contents = { isDestroyed: () => false, mainFrame, send: vi.fn() }
const win = { isDestroyed: () => false, webContents: contents }

vi.mock('electron', () => ({
  app: { getPath: () => dir },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }
  },
  BrowserWindow: {
    getAllWindows: () => [win]
  }
}))

vi.mock('../securityVault', () => ({
  isVaultEncryptionAvailable: async () => encryptionAvailable,
  getVaultSecret: async (key: string) => secrets.get(key) ?? null,
  setVaultSecret: async (key: string, value: string) => {
    if (!encryptionAvailable) throw new Error('safeStorage unavailable')
    secrets.set(key, value)
    return { ok: true, encrypted: true, updatedAtMs: Date.now() }
  }
}))

const { configurePeerSyncForTests, registerPeerSyncIpc, stopPeerSync } = await import('./peerSyncIpc')
configurePeerSyncForTests({ hosts: ['127.0.0.1'], port: 0 })
registerPeerSyncIpc(() => win as never)

const desktop = { sender: contents, senderFrame: mainFrame }
const webview = { sender: contents, senderFrame: { id: 'webview' } }

async function invoke<T>(channel: string, payload?: unknown): Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`missing ${channel}`)
  return handler(desktop, payload) as Promise<T>
}

afterAll(async () => {
  await stopPeerSync()
  rmSync(dir, { recursive: true, force: true })
})

describe('peerSync IPC', () => {
  it('rejects webview frames and invalid payloads', async () => {
    const getState = handlers.get(PEER_SYNC_CHANNELS.getState)!
    await expect(getState(webview)).rejects.toThrow(/Desktop window required/)
    await expect(getState({ sender: {}, senderFrame: mainFrame })).rejects.toThrow(/Desktop window required/)
    await expect(invoke(PEER_SYNC_CHANNELS.setEnabled, { enabled: 'yes' })).rejects.toThrow(/boolean/)
    await expect(invoke(PEER_SYNC_CHANNELS.acceptInvite, { uri: '' })).rejects.toThrow(/Invite link/)
    await expect(invoke(PEER_SYNC_CHANNELS.revoke, { peerId: 'not-a-peer' })).rejects.toThrow(/peerId/)
    const createRoom = handlers.get(PEER_SYNC_CHANNELS.createRoom)!
    await expect(createRoom(webview, { name: 'Pod', peerIds: [] })).rejects.toThrow(/Desktop window required/)
    await expect(invoke(PEER_SYNC_CHANNELS.createRoom, { name: '', peerIds: [] })).rejects.toThrow(/Room name/)
    await expect(invoke(PEER_SYNC_CHANNELS.createRoom, { name: 'Pod', peerIds: ['nope'] })).rejects.toThrow(/peerIds/)
    await expect(invoke(PEER_SYNC_CHANNELS.inviteRoom, { roomId: 'not-a-room', peerId: 'A'.repeat(26) })).rejects.toThrow(/roomId/)
    await expect(invoke(PEER_SYNC_CHANNELS.sendRoom, { roomId: 'A'.repeat(26), text: '' })).rejects.toThrow(/Message text/)
    await expect(invoke(PEER_SYNC_CHANNELS.muteRoom, { roomId: 'A'.repeat(26), enabled: 'yes' })).rejects.toThrow(/boolean/)
  })

  it('stays off by default and refuses to enable without the keychain', async () => {
    const initial = await invoke<PeerSyncStateView>(PEER_SYNC_CHANNELS.getState)
    expect(initial.enabled).toBe(false)
    expect(initial.experimental).toBe(true)
    expect(initial.peerId).toBeNull()

    encryptionAvailable = false
    const blocked = await invoke<PeerSyncStateView>(PEER_SYNC_CHANNELS.setEnabled, { enabled: true, displayName: 'Ada' })
    expect(blocked.enabled).toBe(false)
    expect(blocked.disabledReason).toBe(PEER_SYNC_UNAVAILABLE)
    expect(secrets.size).toBe(0)
    await expect(invoke(PEER_SYNC_CHANNELS.createInvite)).rejects.toThrow(/off/)
  })

  it('returns a DTO invite and never the vault seed', async () => {
    encryptionAvailable = true
    const enabled = await invoke<PeerSyncStateView>(PEER_SYNC_CHANNELS.setEnabled, { enabled: true, displayName: 'Ada' })
    expect(enabled.enabled).toBe(true)
    expect(enabled.peerId).toMatch(/^[A-Z2-7]{26}$/)
    expect([...secrets.keys()]).toEqual(['internal.peer-sync.idKey'])

    const invited = await invoke<PeerSyncStateView>(PEER_SYNC_CHANNELS.createInvite)
    expect(invited.inviteUri?.startsWith('botark://peer-invite?')).toBe(true)
    const token = new URL(invited.inviteUri ?? '').searchParams.get('t') ?? ''
    const onDisk = readFileSync(join(dir, 'peer-sync', 'invites.json'), 'utf8')
    expect(onDisk).not.toContain(token)
    const dto = JSON.stringify(invited)
    expect(dto).not.toContain('idSeed')
    expect(dto).not.toContain('staticSeed')
    expect(dto).not.toContain(secrets.get('internal.peer-sync.idKey') ?? 'seed')

    const disabled = await invoke<PeerSyncStateView>(PEER_SYNC_CHANNELS.setEnabled, { enabled: false })
    expect(disabled.enabled).toBe(false)
    expect(disabled.experimental).toBe(true)
  })
})
