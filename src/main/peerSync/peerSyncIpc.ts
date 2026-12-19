/**
 * Desktop-only PeerSync IPC. Webview frames are rejected. Payloads are DTOs:
 * the renderer never receives identity seeds or Noise session keys.
 */
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  PEER_DM_TEXT_MAX,
  PEER_ROOM_TEXT_MAX,
  PEER_SYNC_CHANNELS,
  type PeerDmChanged,
  type PeerReadReceiptsInput,
  type PeerRoomChanged,
  type PeerRoomFlagInput,
  type PeerSyncInviteInput,
  type PeerSyncPeerInput,
  type PeerSyncSetEnabledInput,
  type PeerSyncStateView
} from '@shared/peerSync'
import { getVaultSecret, isVaultEncryptionAvailable, setVaultSecret } from '../securityVault'
import { PEER_SYNC_VAULT_KEY, type IdentityVault } from './identity'
import { PeerSyncService } from './service'

const PEER_ID = /^[A-Z2-7]{26}$/
const ROOM_ID = PEER_ID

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
      onState: (state) => broadcast(state),
      onDm: (peerId) => broadcastDm(peerId),
      onRoom: (roomId) => broadcastRoom(roomId)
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

function broadcastDm(peerId: string): void {
  const win = getWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  const payload: PeerDmChanged = { peerId }
  try {
    win.webContents.send(PEER_SYNC_CHANNELS.dmChanged, payload)
  } catch {
    /* The renderer can disappear during a message. */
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

function parseSend(input: unknown): { peerId: string; text: string } {
  if (!input || typeof input !== 'object') throw new TypeError('Message payload required')
  const rec = input as { peerId?: unknown; text?: unknown }
  if (typeof rec.peerId !== 'string' || !PEER_ID.test(rec.peerId)) throw new TypeError('peerId is invalid')
  if (typeof rec.text !== 'string' || rec.text.trim().length < 1 || rec.text.length > PEER_DM_TEXT_MAX) {
    throw new TypeError('Message text must be 1-8000 characters')
  }
  return { peerId: rec.peerId, text: rec.text }
}

function parseRetry(input: unknown): { peerId: string; id: string } {
  if (!input || typeof input !== 'object') throw new TypeError('Message payload required')
  const rec = input as { peerId?: unknown; id?: unknown }
  if (typeof rec.peerId !== 'string' || !PEER_ID.test(rec.peerId)) throw new TypeError('peerId is invalid')
  if (typeof rec.id !== 'string' || !PEER_ID.test(rec.id)) throw new TypeError('id is invalid')
  return { peerId: rec.peerId, id: rec.id }
}

function broadcastRoom(roomId: string): void {
  const win = getWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  const payload: PeerRoomChanged = { roomId }
  try {
    win.webContents.send(PEER_SYNC_CHANNELS.roomChanged, payload)
  } catch {
    /* The renderer can disappear during a room update. */
  }
}

function parseRoomId(input: unknown): string {
  if (!input || typeof input !== 'object') throw new TypeError('Room payload required')
  const roomId = (input as { roomId?: unknown }).roomId
  if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) throw new TypeError('roomId is invalid')
  return roomId
}

function parseRoomPeer(input: unknown): { roomId: string; peerId: string } {
  const roomId = parseRoomId(input)
  const peerId = (input as { peerId?: unknown }).peerId
  if (typeof peerId !== 'string' || !PEER_ID.test(peerId)) throw new TypeError('peerId is invalid')
  return { roomId, peerId }
}

function parseRoomName(input: unknown): string {
  if (!input || typeof input !== 'object') throw new TypeError('Room payload required')
  const name = (input as { name?: unknown }).name
  if (typeof name !== 'string' || name.trim().length < 1 || name.length > 64) {
    throw new TypeError('Room name must be 1-64 characters')
  }
  return name
}

function parseCreateRoom(input: unknown): { name: string; peerIds: string[] } {
  const name = parseRoomName(input)
  const peerIds = (input as { peerIds?: unknown }).peerIds
  if (!Array.isArray(peerIds) || peerIds.length > 15) throw new TypeError('peerIds is invalid')
  if (!peerIds.every((id) => typeof id === 'string' && PEER_ID.test(id))) throw new TypeError('peerIds is invalid')
  return { name, peerIds }
}

function parseRenameRoom(input: unknown): { roomId: string; name: string } {
  return { roomId: parseRoomId(input), name: parseRoomName(input) }
}

function parseLeaveRoom(input: unknown): { roomId: string; successor?: string } {
  const roomId = parseRoomId(input)
  const successor = (input as { successor?: unknown }).successor
  if (successor === undefined) return { roomId }
  if (typeof successor !== 'string' || !PEER_ID.test(successor)) throw new TypeError('successor is invalid')
  return { roomId, successor }
}

function parseSendRoom(input: unknown): { roomId: string; text: string; replyTo?: string; forwardId?: string } {
  const roomId = parseRoomId(input)
  if (!input || typeof input !== 'object') throw new TypeError('Room payload required')
  const rec = input as { text?: unknown; replyTo?: unknown; forwardId?: unknown }
  if (typeof rec.text !== 'string' || rec.text.trim().length < 1 || rec.text.length > PEER_ROOM_TEXT_MAX) {
    throw new TypeError('Message text must be 1-8000 characters')
  }
  const parsed: { roomId: string; text: string; replyTo?: string; forwardId?: string } = { roomId, text: rec.text }
  if (rec.replyTo !== undefined) {
    if (typeof rec.replyTo !== 'string' || !ROOM_ID.test(rec.replyTo)) throw new TypeError('replyTo is invalid')
    parsed.replyTo = rec.replyTo
  }
  if (rec.forwardId !== undefined) {
    if (typeof rec.forwardId !== 'string' || !ROOM_ID.test(rec.forwardId)) throw new TypeError('forwardId is invalid')
    parsed.forwardId = rec.forwardId
  }
  return parsed
}

function parseRoomFlag(input: unknown): { roomId: string; enabled: boolean } {
  const roomId = parseRoomId(input)
  const enabled = (input as PeerRoomFlagInput).enabled
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
  return { roomId, enabled }
}

function parseReceipts(input: unknown): boolean {
  if (!input || typeof input !== 'object') throw new TypeError('Read receipt payload required')
  const enabled = (input as PeerReadReceiptsInput).enabled
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
  return enabled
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

  ipcMain.handle(PEER_SYNC_CHANNELS.sendDm, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseSend(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.sendDm(parsed.peerId, parsed.text)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.listDm, async (event, input: unknown) => {
    assertDesktopSender(event)
    const peerId = parsePeerId(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.listDm(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.retryDm, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRetry(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.retryDm(parsed.peerId, parsed.id)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.markRead, async (event, input: unknown) => {
    assertDesktopSender(event)
    const peerId = parsePeerId(input)
    const current = ensureService()
    await current.ensureLoaded()
    await current.markDmRead(peerId)
    return { ok: true as const }
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.setReadReceipts, async (event, input: unknown) => {
    assertDesktopSender(event)
    return ensureService().setReadReceipts(parseReceipts(input))
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.listRooms, async (event) => {
    assertDesktopSender(event)
    const current = ensureService()
    await current.ensureLoaded()
    return current.listRooms()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.getRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const roomId = parseRoomId(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.getRoom(roomId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.createRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseCreateRoom(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.createRoom(parsed.name, parsed.peerIds)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.renameRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRenameRoom(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.renameRoom(parsed.roomId, parsed.name)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.inviteRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRoomPeer(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.inviteToRoom(parsed.roomId, parsed.peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.kickRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRoomPeer(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.kickFromRoom(parsed.roomId, parsed.peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.leaveRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseLeaveRoom(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.leaveRoom(parsed.roomId, parsed.successor)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.proposeRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRoomPeer(input)
    const current = ensureService()
    await current.ensureLoaded()
    await current.proposeRoom(parsed.roomId, parsed.peerId)
    return { ok: true as const }
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.sendRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseSendRoom(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.sendRoom(parsed.roomId, parsed.text, { replyTo: parsed.replyTo, forwardId: parsed.forwardId })
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.muteRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRoomFlag(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.setRoomMuted(parsed.roomId, parsed.enabled)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.archiveRoom, async (event, input: unknown) => {
    assertDesktopSender(event)
    const parsed = parseRoomFlag(input)
    const current = ensureService()
    await current.ensureLoaded()
    return current.setRoomArchived(parsed.roomId, parsed.enabled)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.markRoomRead, async (event, input: unknown) => {
    assertDesktopSender(event)
    const roomId = parseRoomId(input)
    const current = ensureService()
    await current.ensureLoaded()
    await current.markRoomRead(roomId)
    return { ok: true as const }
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
