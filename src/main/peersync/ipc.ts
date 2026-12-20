/**
 * Desktop IPC for human PeerSync DMs.
 * The sender must be a desktop window's main frame, same check as `registerWorkspaceIpc`.
 */
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { PEER_SYNC_CHANNELS, type PeerInbound, type PeerSyncStateView } from '@shared/peerSync'
import { isPeerSyncError } from './errors'
import { PeerSyncIdentity, safeStorageIdentityBox } from './identity'
import { PeerSyncService } from './service'

let registered = false
let service: PeerSyncService | null = null
let disabledReason: string | null = null
let opening: Promise<PeerSyncService> | null = null

export function assertPeerSyncDesktopWindow(event: IpcMainInvokeEvent): void {
  const win = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed() && item.webContents === event.sender)
  if (!win || !event.senderFrame || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('Desktop window required')
  }
}

function idleState(): PeerSyncStateView {
  return {
    running: false,
    disabledReason,
    port: null,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [],
    transcripts: {}
  }
}

function publish(state: PeerSyncStateView): void {
  const next = { ...state, disabledReason }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(PEER_SYNC_CHANNELS.stateChanged, next)
    } catch {
      /* The renderer can disappear while a peer changes. */
    }
  }
}

function publishInbound(message: PeerInbound): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(PEER_SYNC_CHANNELS.inbound, message)
    } catch {
      /* ignore */
    }
  }
}

async function openService(): Promise<PeerSyncService> {
  if (service) return service
  if (disabledReason) throw new Error(disabledReason)
  if (!opening) {
    opening = (async () => {
      const directory = join(app.getPath('userData'), 'peer-sync')
      const box = await safeStorageIdentityBox()
      const identity = PeerSyncIdentity.open(directory, box)
      const created = new PeerSyncService({
        directory,
        identity,
        onState: publish,
        onInbound: publishInbound
      })
      service = created
      return created
    })().catch((error: unknown) => {
      disabledReason = error instanceof Error ? error.message : 'OS keychain encryption is unavailable. PeerSync stays disabled.'
      opening = null
      throw error
    })
  }
  return opening
}

export function registerPeerSyncIpc(): void {
  if (registered) return
  registered = true

  ipcMain.handle(PEER_SYNC_CHANNELS.getState, async (event) => {
    assertPeerSyncDesktopWindow(event)
    try {
      const node = service ?? (disabledReason ? null : await openService().catch(() => null))
      if (!node) return idleState()
      return { ...node.getState(), disabledReason }
    } catch (error) {
      if (disabledReason || isPeerSyncError(error, 'identity-unavailable')) return idleState()
      throw error
    }
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.start, async (event) => {
    assertPeerSyncDesktopWindow(event)
    return (await openService()).start()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.stop, async (event) => {
    assertPeerSyncDesktopWindow(event)
    if (!service) return idleState()
    return service.stop()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.rotateInvite, async (event) => {
    assertPeerSyncDesktopWindow(event)
    return (await openService()).rotateInvite()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.pair, async (event, token: unknown) => {
    assertPeerSyncDesktopWindow(event)
    if (typeof token !== 'string') throw new TypeError('Invite token must be a string')
    return (await openService()).pair(token)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.accept, async (event, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).accept(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.decline, async (event, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).decline(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.revoke, async (event, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).revoke(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.send, async (event, peerId: unknown, body: unknown) => {
    assertPeerSyncDesktopWindow(event)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    if (typeof body !== 'string') throw new TypeError('body must be a string')
    return (await openService()).send(peerId, body)
  })
}

export async function stopPeerSync(): Promise<void> {
  if (!service) return
  await service.stop()
}
