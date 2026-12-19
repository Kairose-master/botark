/**
 * Desktop-only PeerSync IPC. Webview frames are rejected. Payloads are DTOs:
 * the renderer never receives identity seeds or Noise session keys.
 */
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  PEER_SYNC_CHANNELS,
  type PeerSyncInviteInput,
  type PeerSyncPeerInput,
  type PeerSyncSetEnabledInput,
  type PeerSyncStateView
} from '@shared/peerSync'
import { getVaultSecret, isVaultEncryptionAvailable, setVaultSecret } from '../securityVault'
import { PEER_SYNC_VAULT_KEY, type IdentityVault } from './identity'
import { PeerSyncService } from './service'

const PEER_ID = /^[A-Z2-7]{26}$/

let registered = false
let service: PeerSyncService | null = null
let getWindow: () => BrowserWindow | null = () => null
let overrides: { hosts?: string[]; port?: number } = {}

function vault(): IdentityVault {
  return {
    encryptionAvailable: () => isVaultEncryptionAvailable(),
    get: (key) => getVaultSecret(key),
    set: async (key, value) => {
      await setVaultSecret(key, value)
    }
  }
}

function ensureService(): PeerSyncService {
  if (!service) {
    service = new PeerSyncService({
      dataDir: join(app.getPath('userData'), 'peer-sync'),
      vault: vault(),
      hosts: overrides.hosts,
      port: overrides.port,
      onState: (state) => broadcast(state)
    })
  }
  return service
}

function broadcast(state: PeerSyncStateView): void {
  const win = getWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try {
    win.webContents.send(PEER_SYNC_CHANNELS.stateChanged, state)
  } catch {
    /* The renderer can disappear during a state change. */
  }
}

function assertDesktopSender(event: IpcMainInvokeEvent): void {
  const contents = getWindow()?.webContents
  if (!contents || contents.isDestroyed() || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
    throw new Error('Desktop window required')
  }
}

function parseEnabled(input: unknown): PeerSyncSetEnabledInput {
  if (!input || typeof input !== 'object') throw new TypeError('PeerSync settings payload required')
  const rec = input as PeerSyncSetEnabledInput
  if (typeof rec.enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
  if (rec.displayName !== undefined && typeof rec.displayName !== 'string') {
    throw new TypeError('displayName must be a string')
  }
  return { enabled: rec.enabled, displayName: rec.displayName }
}

function parseInvite(input: unknown): string {
  if (!input || typeof input !== 'object') throw new TypeError('Invite payload required')
  const uri = (input as PeerSyncInviteInput).uri
  if (typeof uri !== 'string' || uri.trim().length < 1 || uri.length > 4096) {
    throw new TypeError('Invite link required')
  }
  return uri.trim()
}

function parsePeerId(input: unknown): string {
  if (!input || typeof input !== 'object') throw new TypeError('Peer payload required')
  const peerId = (input as PeerSyncPeerInput).peerId
  if (typeof peerId !== 'string' || !PEER_ID.test(peerId)) throw new TypeError('peerId is invalid')
  return peerId
}

export function registerPeerSyncIpc(
  resolveWindow: () => BrowserWindow | null = () => BrowserWindow.getAllWindows()[0] ?? null
): void {
  if (registered) return
  registered = true
  getWindow = resolveWindow

  ipcMain.handle(PEER_SYNC_CHANNELS.getState, async (event) => {
    assertDesktopSender(event)
    const current = ensureService()
    await current.ensureLoaded()
    return current.getState()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.setEnabled, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseEnabled(input)
    return ensureService().setEnabled(parsed.enabled, parsed.displayName)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.createInvite, async (event) => {
    assertDesktopSender(event)
    return ensureService().createInvite()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.acceptInvite, async (event, input: unknown) => {
    assertDesktopSender(event)
    return ensureService().acceptInvite(parseInvite(input))
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.confirmSas, async (event, input: unknown) => {
    assertDesktopSender(event)
    return ensureService().confirmSas(parsePeerId(input))
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.rejectSas, async (event, input: unknown) => {
    assertDesktopSender(event)
    return ensureService().rejectSas(parsePeerId(input))
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.revoke, async (event, input: unknown) => {
    assertDesktopSender(event)
    return ensureService().revoke(parsePeerId(input))
  })
}

export async function stopPeerSync(): Promise<void> {
  if (service) await service.stop().catch(() => undefined)
}

/** Test-only listener override. Production never sets this. */
export function configurePeerSyncForTests(options: { hosts?: string[]; port?: number }): void {
  overrides = options
  service = null
}

export { PEER_SYNC_VAULT_KEY }
