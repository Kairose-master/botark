import type { Bot, BotGroup } from '@/types'
import type { CollabRoom } from '@/rooms/model'
import type { PeerRoomView } from '@shared/peerSync'

export type WorkspaceNavigationItem =
  | { kind: 'bot'; id: string }
  | { kind: 'localRoom'; id: string }
  | { kind: 'peerRoom'; id: string }

export interface WorkspaceNavigationInput {
  groups: readonly BotGroup[]
  bots: readonly Bot[]
  localRooms: readonly CollabRoom[]
  peerRooms: readonly PeerRoomView[]
  peerPinned: Readonly<Record<string, boolean>>
}

let localRoomsProvider: (() => readonly CollabRoom[]) | undefined

/** Room store registers this to avoid botStore importing roomStore (circular store init). */
export function registerLocalRoomsProvider(provider: () => readonly CollabRoom[]): void {
  localRoomsProvider = provider
}

export function localRoomsSnapshot(): readonly CollabRoom[] {
  return localRoomsProvider?.() ?? []
}

/**
 * Workspace list order shared by keyboard shortcuts and the command palette:
 * pinned bots → pinned local rooms → pinned PeerSync rooms → each section's
 * bots → local rooms → active PeerSync rooms → archived PeerSync rooms.
 */
export function buildWorkspaceNavigationItems(input: WorkspaceNavigationInput): WorkspaceNavigationItem[] {
  const { groups, bots, localRooms, peerRooms, peerPinned } = input
  const out: WorkspaceNavigationItem[] = []

  for (const bot of bots) {
    if (bot.pinned) out.push({ kind: 'bot', id: bot.id })
  }
  for (const room of localRooms) {
    if (room.pinned === true) out.push({ kind: 'localRoom', id: room.id })
  }
  for (const room of peerRooms) {
    if (peerPinned[room.roomId] === true) out.push({ kind: 'peerRoom', id: room.roomId })
  }

  groups.forEach((group, index) => {
    for (const bot of bots) {
      if (bot.groupId === group.id && !bot.pinned) out.push({ kind: 'bot', id: bot.id })
    }
    if (index !== 0) return
    for (const room of localRooms) {
      if (room.pinned !== true) out.push({ kind: 'localRoom', id: room.id })
    }
    for (const room of peerRooms) {
      if (!room.archived && peerPinned[room.roomId] !== true) out.push({ kind: 'peerRoom', id: room.roomId })
    }
    for (const room of peerRooms) {
      if (room.archived && peerPinned[room.roomId] !== true) out.push({ kind: 'peerRoom', id: room.roomId })
    }
  })

  return out
}
