import type { HermesApprovalView, MuseMediaPartView, MuseToolCallView } from './ipc'
import type { TranscriptExportFormat } from './transcriptExport'

export type MobilePlatformId =
  | 'meta-muse'
  | 'grok'
  | 'hark'
  | 'dot'
  | 'hermes'
  | 'antigravity'
  | 'cue'
  | 'ds-bot'
  | 'orca'
  | 'qwen'
  | 'doubao'
  | 'today'
  | 'gemini'
  | 'gemini-web'
export type MobileConnectionStatus = 'online' | 'busy' | 'attention' | 'offline' | 'error'

/**
 * Platform IDs decoded by every shipped v1 companion build (closed enum).
 * `'orca'` requires `orca-platform-v1`; the five extended platforms require
 * `extended-platforms-v1`.
 */
export const MOBILE_LEGACY_PLATFORM_IDS = [
  'meta-muse',
  'grok',
  'hark',
  'dot',
  'hermes',
  'antigravity',
  'cue',
  'ds-bot'
] as const satisfies readonly MobilePlatformId[]

export const MOBILE_EXTENDED_PLATFORM_IDS = [
  'qwen',
  'doubao',
  'today',
  'gemini',
  'gemini-web'
] as const satisfies readonly MobilePlatformId[]

export const MOBILE_ALL_PLATFORM_IDS = [
  ...MOBILE_LEGACY_PLATFORM_IDS,
  'orca',
  ...MOBILE_EXTENDED_PLATFORM_IDS
] as const satisfies readonly MobilePlatformId[]

const LEGACY_PLATFORM_SET: ReadonlySet<MobilePlatformId> = new Set(MOBILE_LEGACY_PLATFORM_IDS)
const LEGACY_WITH_ORCA_PLATFORM_SET: ReadonlySet<MobilePlatformId> = new Set([
  ...MOBILE_LEGACY_PLATFORM_IDS,
  'orca'
])
const LEGACY_WITH_EXTENDED_PLATFORM_SET: ReadonlySet<MobilePlatformId> = new Set([
  ...MOBILE_LEGACY_PLATFORM_IDS,
  ...MOBILE_EXTENDED_PLATFORM_IDS
])
const ALL_PLATFORM_SET: ReadonlySet<MobilePlatformId> = new Set(MOBILE_ALL_PLATFORM_IDS)

/** Platforms a client may safely decode in closed-enum fields, given its advertised capabilities. */
export function mobilePlatformsForCapabilities(capabilities: {
  supportsOrcaPlatform?: boolean
  supportsExtendedPlatforms?: boolean
}): ReadonlySet<MobilePlatformId> {
  if (capabilities.supportsExtendedPlatforms) {
    return capabilities.supportsOrcaPlatform ? ALL_PLATFORM_SET : LEGACY_WITH_EXTENDED_PLATFORM_SET
  }
  return capabilities.supportsOrcaPlatform ? LEGACY_WITH_ORCA_PLATFORM_SET : LEGACY_PLATFORM_SET
}

/**
 * Which network peers may reach the Mobile Sync HTTP/WS bridge:
 * - `'tailscale-localhost'`: loopback (`127.0.0.0/8`, `::1`) and Tailscale
 *   (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) only; QR advertises only those hosts.
 * - `'all'`: every interface (LAN, hotspot, Tailscale).
 */
export type MobileSyncBindMode = 'tailscale-localhost' | 'all'

export function isMobileSyncBindMode(value: unknown): value is MobileSyncBindMode {
  return value === 'tailscale-localhost' || value === 'all'
}

/** WebSocket close code sent to connected devices dropped because the bind mode no longer allows their interface. */
export const MOBILE_SYNC_CLOSE_BIND_MODE_CHANGED = 4003

export const MOBILE_SYNC_CHANNELS = {
  getState: 'bothub:mobile-sync:get-state',
  start: 'bothub:mobile-sync:start',
  stop: 'bothub:mobile-sync:stop',
  rotatePairing: 'bothub:mobile-sync:rotate-pairing',
  setBindMode: 'bothub:mobile-sync:set-bind-mode',
  setIncludeDirectCredentials: 'bothub:mobile-sync:set-include-direct-credentials',
  revokeDevice: 'bothub:mobile-sync:revoke-device',
  exportOfflineBundle: 'bothub:mobile-sync:export-offline-bundle',
  pushSnapshot: 'bothub:mobile-sync:push-snapshot',
  pushSnapshotPatch: 'bothub:mobile-sync:push-snapshot-patch',
  pushEvent: 'bothub:mobile-sync:push-event',
  stateChanged: 'bothub:mobile-sync:state-changed',
  command: 'bothub:mobile-sync:command',
  sendCommand: 'bothub:mobile-sync:send-command',
  sendRoomCommand: 'bothub:mobile-sync:send-room-command',
  sendCommandResult: 'bothub:mobile-sync:send-command-result',
  createRoomCommand: 'bothub:mobile-sync:create-room-command',
  createRoomCommandResult: 'bothub:mobile-sync:create-room-command-result',
  decideDecisionCommand: 'bothub:mobile-sync:decide-decision-command',
  decideDecisionCommandResult: 'bothub:mobile-sync:decide-decision-command-result',
  sendConclusionCommand: 'bothub:mobile-sync:send-conclusion-command',
  sendConclusionCommandResult: 'bothub:mobile-sync:send-conclusion-command-result',
  exportTranscriptCommand: 'bothub:mobile-sync:export-transcript-command',
  exportTranscriptCommandResult: 'bothub:mobile-sync:export-transcript-command-result'
} as const

export interface MobileSyncedAccount {
  id: string
  platformId: MobilePlatformId
  displayName: string
  handle: string
  status: MobileConnectionStatus
  statusDetail?: string
}

export interface MobileSyncedGroup {
  id: string
  name: string
  collapsed: boolean
}

export interface MobileSyncedBot {
  id: string
  platformId: MobilePlatformId
  name: string
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  emoji?: string
  groupId: string
  pinned?: boolean
  activeAccountId: string
  activeSessionId?: string
  lastActivityAt: number
}

export interface MobileSyncedMessage {
  id: string
  botId: string
  accountId: string
  role: 'user' | 'bot'
  text: string
  createdAt: number
  delivery?: 'sending' | 'accepted' | 'sent' | 'failed' | 'no-reply' | 'superseded'
  error?: string
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
}

export interface MobileSyncedRoomMember {
  botId: string
  name: string
  /**
   * Omitted for platforms this client cannot decode: `'orca'` without
   * `orca-platform-v1`, and `qwen`/`doubao`/`today`/`gemini`/`gemini-web`
   * without `extended-platforms-v1` (the server strips them per client; see
   * `stripUnsupportedPlatformsFromMobileSnapshot`). The member itself stays.
   */
  platformId?: MobilePlatformId
  role: 'coordinator' | 'member'
  state: 'working' | 'waiting' | 'done' | 'failed' | 'idle'
  detail?: string
}

/** Text file / reference attached to a room brief or message (#254). */
export interface MobileSyncedRoomReference {
  label: string
  text: string
}

export const MOBILE_ROOM_REFERENCE_MAX_ITEMS = 12
export const MOBILE_ROOM_REFERENCE_MAX_CHARS = 2_000

export interface MobileSyncedRoomMessage {
  id: string
  author: string
  authorBotId?: string
  text: string
  createdAt?: number
  notice?: boolean
  final?: boolean
  handoffBotIds?: string[]
  media?: MuseMediaPartView[]
  /** Bounded text attachments (at most 12 items, 2,000 chars each). Legacy clients ignore this key. */
  references?: MobileSyncedRoomReference[]
}

export interface MobileSyncedRoomTask {
  id: string
  assigneeBotId: string
  assigneeName: string
  prompt: string
  assignedBy: string
  state: 'queued' | 'working' | 'done' | 'failed'
  updatedAt?: number
}

export interface MobileSyncedRoomTaskCounts {
  open: number
  working: number
  done: number
  failed: number
  total: number
}

/**
 * Compact per-room local memory mirrored to clients that advertise
 * `room-memory-v1`: decisions, artifact references, and pinned notes beyond the
 * 60-message mobile transcript tail. Verbose `digest` / `archivedDecisions`
 * are omitted on the wire to keep snapshots small; clients without
 * `room-memory-v1` receive neither `memory` nor `promptBudget`.
 */
export interface MobileSyncedRoomMemory {
  coveredCount: number
  foldedCount: number
  decisions: string[]
  artifacts: string[]
  digest?: string[]
  archivedDecisions?: string[]
  notes?: string
  updatedAtMs: number
}

export interface MobileSyncedRoomPromptBudget {
  preset: 'compact' | 'default' | 'large' | 'custom'
  maxChars?: number
  memoryMaxChars?: number
  recentWindow?: number
  maxMessageChars?: number
}

/** Parent-room link for a room branched from another local room (#272/#299). */
export interface MobileSyncedRoomBranchOrigin {
  parentRoomId: string
  parentMessageId: string
  /** Live parent title when the parent still exists, else the title captured at branch time. */
  parentRoomTitle?: string
  branchedAt: number
}

export interface MobileSyncedRoom {
  id: string
  title: string
  pinned?: boolean
  mode: 'manual' | 'auto'
  coordinatorId?: string
  goal: string
  isFinal: boolean
  running: boolean
  speaker?: string
  turn?: number
  turnLimit: number
  error?: string
  taskCounts: MobileSyncedRoomTaskCounts
  members: MobileSyncedRoomMember[]
  tasks: MobileSyncedRoomTask[]
  messages: MobileSyncedRoomMessage[]
  liveReply?: MobileSyncedRoomMessage
  memory?: MobileSyncedRoomMemory
  promptBudget?: MobileSyncedRoomPromptBudget
  branchOrigin?: MobileSyncedRoomBranchOrigin
  updatedAtMs: number
}

export interface MobileApprovalOptionDetailView {
  kind: string
  label?: string
  labelKind?: string
  scope?: string
  opensUrl?: string
}

/**
 * Wire approval record. Clients without `decisions-v1` receive only the legacy
 * `HermesApprovalView` fields (see `stripDecisionsFromApprovalList`); clients
 * advertising `decisions-v1` also receive per-option metadata and timestamps.
 */
export interface MobileSyncedApproval extends HermesApprovalView {
  hasExplicitTitle?: boolean
  decisionOptionDetails?: MobileApprovalOptionDetailView[]
  createdAt?: number
  expiresAt?: number
}

export type MobileDecisionSource = 'hermes' | 'muse-sentinel' | 'internal' | 'ds-bot-secret'
export type MobileDecisionStatus = 'pending' | 'resolved' | 'expired'
export type MobileDecisionOptionStyle = 'primary' | 'danger' | 'default'

/** Metadata only — never carries a secret value. */
export interface MobileDecisionSecretInput {
  requestId: string
  name: string
  kind: 'fill' | 'allow'
  delivery: 'vault' | 'ref' | 'file'
  botName: string
  purpose?: string
  minLength: number
  allowsScope: boolean
  locked?: boolean
  readOnly?: boolean
}

export interface MobileSyncedDecisionOption {
  id: string
  label: string
  style?: MobileDecisionOptionStyle
  /** Adapter decision kind (e.g. `allow_once`, `deny`, or a Sentinel custom kind). */
  decision?: string
  scope?: string
  opensUrl?: string
  labelVariant?: string
  serviceName?: string
}

export const MOBILE_DECISION_MINI_APP_CODE_PREVIEW_MAX_CHARS = 4_096

/** Read-only mini app review metadata carried on internal mini-app approval decisions (#301). */
export interface MobileSyncedDecisionMiniApp {
  appId: string
  name: string
  description: string
  digest: string
  isUpdate: boolean
  permissions: string[]
  /** Leading source preview, capped at `MOBILE_DECISION_MINI_APP_CODE_PREVIEW_MAX_CHARS`. */
  codePreview?: string
}

export interface MobileSyncedDecision {
  id: string
  source: MobileDecisionSource
  botId?: string
  roomId?: string
  accountId: string
  platformId: MobilePlatformId
  approvalId?: string
  title: string
  detail?: string
  createdAt: number
  expiresAt?: number
  status: MobileDecisionStatus
  resolvedOptionId?: string
  options: MobileSyncedDecisionOption[]
  secretInput?: MobileDecisionSecretInput
  /** Token label or peer display name for internal approvals (optional; legacy clients ignore). */
  callerLabel?: string
  /** Stable source badge for internal approvals: 'Dispatch MCP' | 'Password Vault' | 'Mini App' | 'Peer Sync'. */
  sourceName?: string
  miniApp?: MobileSyncedDecisionMiniApp
}

export const MOBILE_LIVE_RUNS_MAX_ENTRIES = 64
export const MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS = 120

/**
 * Wire view of an in-flight bot request or room turn (`live-runs-v1`), projected from the
 * main-process `ActiveRunsRegistry`. Internal correlation ids (`accountId`, `agentId`,
 * `sessionId`, owner ids) never appear; `lastSummary` is a sanitized short phase/tool label.
 */
export interface MobileSyncedLiveRun {
  runId: string
  kind: 'bot' | 'room'
  botId?: string
  botName: string
  /**
   * Omitted when the platform is not allowed for this client (see
   * `stripUnsupportedPlatformsFromMobileSnapshot`) or is not a mobile platform id. The run stays.
   */
  platformId?: MobilePlatformId
  roomId?: string
  roomTitle?: string
  phase: 'queued' | 'connecting' | 'streaming' | 'waiting_tool' | 'waiting_approval' | 'retrying'
  /** Epoch ms. */
  startedAt: number
  /** Epoch ms. */
  lastActivityAt: number
  stuck: boolean
  /** Sanitized, at most `MOBILE_LIVE_RUN_SUMMARY_MAX_CHARS` chars; never prompts, message bodies, or secrets. */
  lastSummary?: string
}

export interface MobileWorkspaceSnapshot {
  version: 1
  updatedAtMs: number
  hostName: string
  selectedBotId: string | null
  groups: MobileSyncedGroup[]
  bots: MobileSyncedBot[]
  accounts: Record<string, MobileSyncedAccount>
  messages: Record<string, MobileSyncedMessage[]>
  approvals: Record<string, MobileSyncedApproval[]>
  rooms?: MobileSyncedRoom[]
  decisions?: MobileSyncedDecision[]
  /** Sent only to clients that advertise `live-runs-v1`; capped at `MOBILE_LIVE_RUNS_MAX_ENTRIES`. */
  activeRuns?: MobileSyncedLiveRun[]
}

// Optional metadata used only on the existing desktop snapshot IPC channel.
export interface MobileWorkspaceSnapshotUpdate extends MobileWorkspaceSnapshot {
  snapshotRequestId?: string
  publishSnapshot?: boolean
  syncEpoch?: string
  syncRevision?: number
}

export const MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY = 'snapshot-patch-v1' as const

/**
 * Companion clients advertise this (WS `caps` query param or `hello`
 * capabilities) once their platform enum decodes `'orca'`. Older builds
 * decode platform IDs as a closed enum without it, so the desktop server
 * must never send them Orca bots/accounts/messages — it serves them a
 * snapshot with Orca stripped (`stripOrcaFromMobileSnapshot`) and withholds
 * snapshot patches, which could reintroduce Orca entries.
 */
export const MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY = 'orca-platform-v1' as const

/**
 * Advertised by companion builds that can create collaboration rooms on the
 * desktop (`POST /api/mobile/v1/rooms`). The desktop echoes its supported
 * server capabilities (`capabilities: ['room-create-v1']`) only to clients
 * that advertise this flag, so legacy clients keep byte-identical payloads and
 * updated phones paired with older desktops never see the flag.
 */
export const MOBILE_SYNC_ROOM_CREATE_CAPABILITY = 'room-create-v1' as const

/**
 * Advertised by companion builds that render the unified Decision Inbox with
 * quick-reply option buttons (`POST /api/mobile/v1/decisions/:id/decide`).
 * Snapshots, patches, and live `approvals` events include `decisions` and
 * enriched per-option approval metadata only for clients that advertise this
 * flag; the desktop echoes `decisions-v1` in `capabilities` only to those
 * clients so legacy phones keep byte-identical payloads.
 */
export const MOBILE_SYNC_DECISIONS_CAPABILITY = 'decisions-v1' as const

/**
 * Advertised by companion builds (alongside `decisions-v1`) that render a masked
 * write-only secret input for DS Bot `request_secret` cards and submit it via
 * `POST /api/mobile/v1/decisions/:id/decide` without persisting the value.
 * Clients without this capability receive a safe desktop-only notice + Cancel.
 */
export const MOBILE_SYNC_SECRET_INPUT_CAPABILITY = 'secret-input-v1' as const

/**
 * Companion clients advertise this (pair body / `?caps=` / `X-Botark-Capabilities`
 * / WS `hello`) once their platform enum decodes `'qwen'`, `'doubao'`, `'today'`,
 * `'gemini'`, and `'gemini-web'`. Clients without it receive snapshots with those
 * platforms stripped (`stripUnsupportedPlatformsFromMobileSnapshot`), never
 * receive snapshot patches, and never receive live events for those platforms.
 */
export const MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY = 'extended-platforms-v1' as const

/**
 * Companion clients advertise this once they render `MobileSyncedRoom.memory`
 * (compact form) and `MobileSyncedRoom.promptBudget`. Clients without it receive
 * rooms with both fields omitted so full snapshots do not carry unrendered
 * memory blobs.
 */
export const MOBILE_SYNC_ROOM_MEMORY_CAPABILITY = 'room-memory-v1' as const

/**
 * Companion clients advertise this (pair body / `?caps=` / `X-Botark-Capabilities`
 * / WS `hello`) once they render `MobileWorkspaceSnapshot.activeRuns` and call
 * `POST /api/mobile/v1/live-runs/:runId/stop`. Clients without it never receive the
 * `activeRuns` key in snapshots or patches, keeping legacy payloads byte-identical.
 */
export const MOBILE_SYNC_LIVE_RUNS_CAPABILITY = 'live-runs-v1' as const

export function serverCapabilitiesForMobileClient(capabilities: {
  supportsRoomCreate?: boolean
  supportsDecisions?: boolean
  supportsSecretInput?: boolean
}): string[] | undefined {
  const out: string[] = []
  if (capabilities.supportsRoomCreate) out.push(MOBILE_SYNC_ROOM_CREATE_CAPABILITY)
  if (capabilities.supportsDecisions) {
    out.push(MOBILE_SYNC_DECISIONS_CAPABILITY)
    if (capabilities.supportsSecretInput) out.push(MOBILE_SYNC_SECRET_INPUT_CAPABILITY)
  }
  return out.length > 0 ? out : undefined
}

function hasDecisionApprovalMetadata(approval: MobileSyncedApproval): boolean {
  return (
    approval.hasExplicitTitle !== undefined ||
    approval.decisionOptionDetails !== undefined ||
    approval.createdAt !== undefined ||
    approval.expiresAt !== undefined
  )
}

/**
 * Removes `decisions-v1`-only approval metadata while preserving the exact
 * legacy `HermesApprovalView` key order. Reuses approval objects and account
 * lists by reference when no metadata is present.
 */
export function stripDecisionsFromApprovalList(
  list: readonly MobileSyncedApproval[]
): MobileSyncedApproval[] {
  if (!list.some(hasDecisionApprovalMetadata)) return list as MobileSyncedApproval[]
  return list.map((approval) => {
    if (!hasDecisionApprovalMetadata(approval)) return approval
    return {
      id: approval.id,
      status: approval.status,
      title: approval.title,
      ...(approval.detail !== undefined ? { detail: approval.detail } : {}),
      ...(approval.approvalType !== undefined ? { approvalType: approval.approvalType } : {}),
      ...(approval.host !== undefined ? { host: approval.host } : {}),
      ...(approval.decisionOptions !== undefined ? { decisionOptions: approval.decisionOptions } : {}),
      ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
      ...(approval.raw !== undefined ? { raw: approval.raw } : {})
    }
  })
}

export function stripDecisionsFromApprovalsMap(
  approvals: Record<string, MobileSyncedApproval[]>
): Record<string, MobileSyncedApproval[]> {
  if (!Object.values(approvals).some((list) => list.some(hasDecisionApprovalMetadata))) return approvals
  return Object.fromEntries(
    Object.entries(approvals).map(([accountId, list]) => [accountId, stripDecisionsFromApprovalList(list)])
  )
}

/**
 * Returns a snapshot without `decisions` or `decisions-v1` approval option
 * metadata, for companion clients that have not advertised `decisions-v1`.
 */
export function stripDecisionsFromMobileSnapshot(
  snapshot: MobileWorkspaceSnapshot
): MobileWorkspaceSnapshot {
  const approvals = stripDecisionsFromApprovalsMap(snapshot.approvals)
  if (snapshot.decisions === undefined && approvals === snapshot.approvals) return snapshot
  return {
    version: 1,
    updatedAtMs: snapshot.updatedAtMs,
    hostName: snapshot.hostName,
    selectedBotId: snapshot.selectedBotId,
    groups: snapshot.groups,
    bots: snapshot.bots,
    accounts: snapshot.accounts,
    messages: snapshot.messages,
    approvals,
    ...(snapshot.rooms !== undefined ? { rooms: snapshot.rooms } : {}),
    ...(snapshot.activeRuns !== undefined ? { activeRuns: snapshot.activeRuns } : {})
  }
}

/**
 * True when a decision must be hidden from a client limited to `allowedPlatforms`.
 * The `platformId` check applies to internal sources too (e.g. a `stop_run`
 * approval targeting a Qwen-coordinated room carries `platformId: 'qwen'` with
 * no accountId/botId), so legacy clients never see or act on platforms hidden
 * from them. Internal sources that are platform-neutral emit legacy platforms
 * (`'grok'` for Mini App / Peer Sync / Dispatch, `'hermes'` fallback for Vault,
 * `'ds-bot'` for DS Bot secrets) and therefore stay visible to every client.
 */
export function isDecisionForUnsupportedPlatform(
  decision: MobileSyncedDecision,
  disallowedBotIds: ReadonlySet<string>,
  disallowedAccountIds: ReadonlySet<string>,
  allowedPlatforms: ReadonlySet<MobilePlatformId>
): boolean {
  if (decision.accountId && disallowedAccountIds.has(decision.accountId)) return true
  if (decision.botId && disallowedBotIds.has(decision.botId)) return true
  return !allowedPlatforms.has(decision.platformId)
}

export const MOBILE_ROOM_MIN_MEMBERS = 2
export const MOBILE_ROOM_MAX_MEMBERS = 6
export const MOBILE_ROOM_MIN_TURN_LIMIT = 1
export const MOBILE_ROOM_MAX_TURN_LIMIT = 24
export const MOBILE_ROOM_DEFAULT_TURN_LIMIT = 8
export const MOBILE_ROOM_TITLE_MAX_CHARS = 120
export const MOBILE_ROOM_GOAL_MAX_CHARS = 8_000

/**
 * Returns a snapshot containing only platforms in `allowedPlatforms`: bots and
 * accounts on other platforms are dropped, messages/approvals belonging to them
 * are dropped, a selected disallowed bot becomes `null`, disallowed non-internal
 * decisions are dropped, room members and active runs lose a disallowed
 * `platformId` (the member / run itself stays). Pure; returns the input unchanged
 * (same reference) when every platform is allowed, and otherwise reuses untouched
 * sections, message tails, rooms, and runs by reference.
 */
export function stripUnsupportedPlatformsFromMobileSnapshot(
  snapshot: MobileWorkspaceSnapshot,
  allowedPlatforms: ReadonlySet<MobilePlatformId>
): MobileWorkspaceSnapshot {
  const disallowedBotIds = new Set<string>()
  for (const bot of snapshot.bots) {
    if (!allowedPlatforms.has(bot.platformId)) disallowedBotIds.add(bot.id)
  }
  const disallowedAccountIds = new Set<string>()
  for (const account of Object.values(snapshot.accounts)) {
    if (!allowedPlatforms.has(account.platformId)) disallowedAccountIds.add(account.id)
  }
  const hasDisallowedRoomMember = (snapshot.rooms ?? []).some((room) =>
    room.members.some((member) => member.platformId !== undefined && !allowedPlatforms.has(member.platformId))
  )
  const hasDisallowedDecision = (snapshot.decisions ?? []).some((decision) =>
    isDecisionForUnsupportedPlatform(decision, disallowedBotIds, disallowedAccountIds, allowedPlatforms)
  )
  const hasDisallowedActiveRun = (snapshot.activeRuns ?? []).some(
    (run) => run.platformId !== undefined && !allowedPlatforms.has(run.platformId)
  )
  if (
    disallowedBotIds.size === 0 &&
    disallowedAccountIds.size === 0 &&
    !hasDisallowedRoomMember &&
    !hasDisallowedDecision &&
    !hasDisallowedActiveRun
  ) {
    return snapshot
  }

  const accounts: Record<string, MobileSyncedAccount> = {}
  for (const [id, account] of Object.entries(snapshot.accounts)) {
    if (!disallowedAccountIds.has(id)) accounts[id] = account
  }

  const messages: Record<string, MobileSyncedMessage[]> = {}
  for (const [botId, list] of Object.entries(snapshot.messages)) {
    if (!disallowedBotIds.has(botId)) messages[botId] = list
  }

  let approvals = snapshot.approvals
  if (Object.keys(approvals).some((accountId) => disallowedAccountIds.has(accountId))) {
    approvals = Object.fromEntries(
      Object.entries(approvals).filter(([accountId]) => !disallowedAccountIds.has(accountId))
    )
  }

  let rooms = snapshot.rooms
  if (rooms && hasDisallowedRoomMember) {
    rooms = rooms.map((room) => {
      if (!room.members.some((member) => member.platformId !== undefined && !allowedPlatforms.has(member.platformId))) {
        return room
      }
      return {
        ...room,
        members: room.members.map((member) => {
          if (member.platformId === undefined || allowedPlatforms.has(member.platformId)) return member
          const { platformId: _omitted, ...rest } = member
          return rest
        })
      }
    })
  }

  const decisions = snapshot.decisions
    ? snapshot.decisions.filter(
        (decision) => !isDecisionForUnsupportedPlatform(decision, disallowedBotIds, disallowedAccountIds, allowedPlatforms)
      )
    : undefined

  let activeRuns = snapshot.activeRuns
  if (activeRuns && hasDisallowedActiveRun) {
    activeRuns = activeRuns.map((run) => {
      if (run.platformId === undefined || allowedPlatforms.has(run.platformId)) return run
      const { platformId: _omitted, ...rest } = run
      return rest
    })
  }

  return {
    version: 1,
    updatedAtMs: snapshot.updatedAtMs,
    hostName: snapshot.hostName,
    selectedBotId:
      snapshot.selectedBotId && disallowedBotIds.has(snapshot.selectedBotId)
        ? null
        : snapshot.selectedBotId,
    groups: snapshot.groups,
    bots: snapshot.bots.filter((bot) => !disallowedBotIds.has(bot.id)),
    accounts,
    messages,
    approvals,
    ...(rooms !== undefined ? { rooms } : {}),
    ...(decisions !== undefined ? { decisions } : {}),
    ...(activeRuns !== undefined ? { activeRuns } : {})
  }
}

/**
 * Returns a snapshot with every Orca entry removed, for companion clients
 * that have not advertised `MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY` (or
 * `MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY`).
 */
export function stripOrcaFromMobileSnapshot(
  snapshot: MobileWorkspaceSnapshot
): MobileWorkspaceSnapshot {
  return stripUnsupportedPlatformsFromMobileSnapshot(snapshot, LEGACY_PLATFORM_SET)
}

function stripRoomMemoryFields(room: MobileSyncedRoom): MobileSyncedRoom {
  if (room.memory === undefined && room.promptBudget === undefined) return room
  const { memory: _memory, promptBudget: _promptBudget, ...rest } = room
  return rest
}

/**
 * Returns a snapshot without per-room `memory` and `promptBudget`, for clients
 * that have not advertised `MOBILE_SYNC_ROOM_MEMORY_CAPABILITY`. Preserves
 * canonical key order on rewritten rooms and reuses untouched rooms by reference.
 */
export function stripRoomMemoryFromMobileSnapshot(
  snapshot: MobileWorkspaceSnapshot
): MobileWorkspaceSnapshot {
  const rooms = snapshot.rooms
  if (!rooms || !rooms.some((room) => room.memory !== undefined || room.promptBudget !== undefined)) {
    return snapshot
  }
  return { ...snapshot, rooms: rooms.map(stripRoomMemoryFields) }
}

/**
 * Returns a snapshot without `activeRuns`, for clients that have not advertised
 * `MOBILE_SYNC_LIVE_RUNS_CAPABILITY`. Preserves canonical key order and returns the
 * input unchanged (same reference) when `activeRuns` is absent.
 */
export function stripLiveRunsFromMobileSnapshot(
  snapshot: MobileWorkspaceSnapshot
): MobileWorkspaceSnapshot {
  if (snapshot.activeRuns === undefined) return snapshot
  const { activeRuns: _activeRuns, ...rest } = snapshot
  return rest
}

export type MobileSyncedRoomPatch =
  | MobileSyncedRoom
  | (Omit<Partial<MobileSyncedRoom>, 'id'> & { id: string })

export interface MobileWorkspaceSnapshotPatch {
  epoch: string
  baseRevision: number
  revision: number
  updatedAtMs: number
  selectedBotId?: string | null
  groups?: MobileSyncedGroup[]
  bots?: MobileSyncedBot[]
  accounts?: Record<string, MobileSyncedAccount>
  approvals?: Record<string, MobileSyncedApproval[]>
  messages?: {
    upsert: Record<string, MobileSyncedMessage[]>
    remove: string[]
  }
  rooms?: {
    upsert: MobileSyncedRoomPatch[]
    remove: string[]
  }
  decisions?: MobileSyncedDecision[]
  activeRuns?: MobileSyncedLiveRun[]
}

/** Strips `decisions-v1` fields from a patch while keeping revision continuity for legacy patch clients. */
export function stripDecisionsFromMobileSnapshotPatch(
  patch: MobileWorkspaceSnapshotPatch
): MobileWorkspaceSnapshotPatch {
  const approvals = patch.approvals ? stripDecisionsFromApprovalsMap(patch.approvals) : undefined
  if (patch.decisions === undefined && (!patch.approvals || approvals === patch.approvals)) return patch
  return {
    epoch: patch.epoch,
    baseRevision: patch.baseRevision,
    revision: patch.revision,
    updatedAtMs: patch.updatedAtMs,
    ...(patch.selectedBotId !== undefined ? { selectedBotId: patch.selectedBotId } : {}),
    ...(patch.groups !== undefined ? { groups: patch.groups } : {}),
    ...(patch.bots !== undefined ? { bots: patch.bots } : {}),
    ...(patch.accounts !== undefined ? { accounts: patch.accounts } : {}),
    ...(approvals !== undefined ? { approvals } : {}),
    ...(patch.messages !== undefined ? { messages: patch.messages } : {}),
    ...(patch.rooms !== undefined ? { rooms: patch.rooms } : {}),
    ...(patch.activeRuns !== undefined ? { activeRuns: patch.activeRuns } : {})
  }
}

/**
 * Strips `secret-input-v1` metadata for `decisions-v1` clients that cannot render
 * a secure input: `fill` cards keep only Cancel plus a safe desktop notice, while
 * `allow` cards keep their Allow/Cancel buttons. Never mutates the input.
 */
export function stripSecretInputFromDecisionList(
  list: readonly MobileSyncedDecision[]
): MobileSyncedDecision[] {
  if (!list.some((d) => d.secretInput !== undefined)) return list as MobileSyncedDecision[]
  return list.map((decision) => {
    const input = decision.secretInput
    if (!input) return decision
    const { secretInput: _omitted, ...base } = decision
    if (input.kind !== 'fill') return base
    const notice = `Enter ${input.name} securely in BotArk on the desktop or in DS Bot; values are never sent as chat messages.`
    return {
      ...base,
      detail: base.detail ? `${base.detail}\n${notice}` : notice,
      options: base.options.filter((opt) => opt.id !== 'fill')
    }
  })
}

export function stripSecretInputFromMobileSnapshot(
  snapshot: MobileWorkspaceSnapshot
): MobileWorkspaceSnapshot {
  if (!snapshot.decisions) return snapshot
  const decisions = stripSecretInputFromDecisionList(snapshot.decisions)
  if (decisions === snapshot.decisions) return snapshot
  return { ...snapshot, decisions }
}

export function stripSecretInputFromMobileSnapshotPatch(
  patch: MobileWorkspaceSnapshotPatch
): MobileWorkspaceSnapshotPatch {
  if (!patch.decisions) return patch
  const decisions = stripSecretInputFromDecisionList(patch.decisions)
  if (decisions === patch.decisions) return patch
  return { ...patch, decisions }
}

/**
 * Strips per-room `memory` / `promptBudget` from room upserts for patch clients
 * that have not advertised `MOBILE_SYNC_ROOM_MEMORY_CAPABILITY`. An upsert whose
 * only change was memory becomes a harmless `{ id }` no-op, keeping revision
 * continuity intact.
 */
export function stripRoomMemoryFromMobileSnapshotPatch(
  patch: MobileWorkspaceSnapshotPatch
): MobileWorkspaceSnapshotPatch {
  const upsert = patch.rooms?.upsert
  if (!upsert?.some((room) => room.memory !== undefined || room.promptBudget !== undefined)) return patch
  return {
    ...patch,
    rooms: {
      upsert: upsert.map((room) => {
        if (room.memory === undefined && room.promptBudget === undefined) return room
        const { memory: _memory, promptBudget: _promptBudget, ...rest } = room
        return rest as MobileSyncedRoomPatch
      }),
      remove: patch.rooms!.remove
    }
  }
}

/**
 * Strips `activeRuns` from a patch for clients that have not advertised
 * `MOBILE_SYNC_LIVE_RUNS_CAPABILITY`. A patch whose only change was `activeRuns`
 * becomes a header-only no-op, keeping revision continuity intact.
 */
export function stripLiveRunsFromMobileSnapshotPatch(
  patch: MobileWorkspaceSnapshotPatch
): MobileWorkspaceSnapshotPatch {
  if (patch.activeRuns === undefined) return patch
  const { activeRuns: _activeRuns, ...rest } = patch
  return rest
}

const OPTIONAL_ROOM_KEYS = ['pinned', 'coordinatorId', 'speaker', 'turn', 'error', 'liveReply', 'memory', 'promptBudget', 'branchOrigin'] as const
const ROOM_PATCH_KEYS = [
  'title',
  'pinned',
  'mode',
  'coordinatorId',
  'goal',
  'isFinal',
  'running',
  'speaker',
  'turn',
  'turnLimit',
  'error',
  'taskCounts',
  'members',
  'tasks',
  'messages',
  'liveReply',
  'memory',
  'promptBudget',
  'branchOrigin',
  'updatedAtMs'
] as const

function diffRoom(prev: MobileSyncedRoom, next: MobileSyncedRoom): MobileSyncedRoomPatch {
  for (const key of OPTIONAL_ROOM_KEYS) {
    if (prev[key] !== undefined && next[key] === undefined) return next
  }
  const patch: Record<string, unknown> = { id: next.id }
  let changed = false
  for (const key of ROOM_PATCH_KEYS) {
    if (!Object.is(prev[key], next[key])) {
      patch[key] = next[key]
      changed = true
    }
  }
  return changed ? (patch as MobileSyncedRoomPatch) : prev
}

/**
 * Computes a dirty-section delta using structural sharing (`===`) between two
 * snapshots built by the desktop bridge. Returns null when nothing changed.
 */
export function diffMobileSnapshots(
  prev: MobileWorkspaceSnapshot,
  next: MobileWorkspaceSnapshot,
  epoch: string,
  baseRevision: number,
  revision: number
): MobileWorkspaceSnapshotPatch | null {
  const patch: MobileWorkspaceSnapshotPatch = {
    epoch,
    baseRevision,
    revision,
    updatedAtMs: next.updatedAtMs
  }
  let changed = false

  if (prev.selectedBotId !== next.selectedBotId) {
    patch.selectedBotId = next.selectedBotId
    changed = true
  }
  if (prev.groups !== next.groups) {
    patch.groups = next.groups
    changed = true
  }
  if (prev.bots !== next.bots) {
    patch.bots = next.bots
    changed = true
  }
  if (prev.accounts !== next.accounts) {
    patch.accounts = next.accounts
    changed = true
  }
  if (prev.approvals !== next.approvals) {
    patch.approvals = next.approvals
    changed = true
  }
  if (prev.decisions !== next.decisions && next.decisions !== undefined) {
    patch.decisions = next.decisions
    changed = true
  }
  if (prev.activeRuns !== next.activeRuns && next.activeRuns !== undefined) {
    patch.activeRuns = next.activeRuns
    changed = true
  }

  if (prev.messages !== next.messages) {
    const upsert: Record<string, MobileSyncedMessage[]> = {}
    const remove: string[] = []
    let hasUpsert = false
    for (const botId of Object.keys(prev.messages)) {
      if (!Object.hasOwn(next.messages, botId)) remove.push(botId)
    }
    for (const [botId, list] of Object.entries(next.messages)) {
      if (!Object.hasOwn(prev.messages, botId) || prev.messages[botId] !== list) {
        upsert[botId] = list
        hasUpsert = true
      }
    }
    if (hasUpsert || remove.length > 0) {
      patch.messages = { upsert, remove }
      changed = true
    }
  }

  if (prev.rooms !== next.rooms) {
    const prevRooms = prev.rooms ?? []
    const nextRooms = next.rooms ?? []
    const prevById = new Map(prevRooms.map((room) => [room.id, room]))
    const nextIds = new Set(nextRooms.map((room) => room.id))
    const upsert: MobileSyncedRoomPatch[] = []
    const remove: string[] = []
    for (const room of prevRooms) {
      if (!nextIds.has(room.id)) remove.push(room.id)
    }
    for (const room of nextRooms) {
      const before = prevById.get(room.id)
      if (!before) {
        upsert.push(room)
      } else if (before !== room) {
        const delta = diffRoom(before, room)
        if (delta !== before) upsert.push(delta)
      }
    }
    if (upsert.length > 0 || remove.length > 0) {
      patch.rooms = { upsert, remove }
      changed = true
    }
  }

  return changed ? patch : null
}

function isFullSyncedRoom(room: MobileSyncedRoomPatch): room is MobileSyncedRoom {
  return (
    'title' in room && typeof room.title === 'string' &&
    'mode' in room && typeof room.mode === 'string' &&
    'goal' in room && typeof room.goal === 'string' &&
    'isFinal' in room && typeof room.isFinal === 'boolean' &&
    'running' in room && typeof room.running === 'boolean' &&
    'turnLimit' in room && typeof room.turnLimit === 'number' &&
    'taskCounts' in room && Boolean(room.taskCounts) &&
    'members' in room && Array.isArray(room.members) &&
    'tasks' in room && Array.isArray(room.tasks) &&
    'messages' in room && Array.isArray(room.messages) &&
    'updatedAtMs' in room && typeof room.updatedAtMs === 'number'
  )
}

/**
 * Applies a dirty-section delta immutably, retaining references for untouched
 * sections so downstream JSON encoders and UI selectors can skip unchanged data.
 */
export function applyMobileSnapshotPatch(
  base: MobileWorkspaceSnapshot,
  patch: MobileWorkspaceSnapshotPatch
): MobileWorkspaceSnapshot {
  let messages = base.messages
  if (patch.messages) {
    messages = { ...base.messages }
    for (const botId of patch.messages.remove) delete messages[botId]
    for (const [botId, list] of Object.entries(patch.messages.upsert)) messages[botId] = list
  }

  let rooms = base.rooms
  if (patch.rooms) {
    const removed = new Set(patch.rooms.remove)
    const upsertById = new Map(patch.rooms.upsert.map((room) => [room.id, room]))
    const seen = new Set<string>()
    const merged: MobileSyncedRoom[] = []
    for (const room of base.rooms ?? []) {
      if (removed.has(room.id)) continue
      seen.add(room.id)
      const delta = upsertById.get(room.id)
      if (!delta) {
        merged.push(room)
      } else if (isFullSyncedRoom(delta)) {
        merged.push(delta)
      } else {
        merged.push({ ...room, ...delta })
      }
    }
    for (const delta of patch.rooms.upsert) {
      if (!seen.has(delta.id) && !removed.has(delta.id) && isFullSyncedRoom(delta)) merged.push(delta)
    }
    rooms = merged
  }

  const decisions = patch.decisions !== undefined ? patch.decisions : base.decisions
  const activeRuns = patch.activeRuns !== undefined ? patch.activeRuns : base.activeRuns

  return {
    version: 1,
    updatedAtMs: patch.updatedAtMs,
    hostName: base.hostName,
    selectedBotId: patch.selectedBotId !== undefined ? patch.selectedBotId : base.selectedBotId,
    groups: patch.groups ?? base.groups,
    bots: patch.bots ?? base.bots,
    accounts: patch.accounts ?? base.accounts,
    messages,
    approvals: patch.approvals ?? base.approvals,
    ...(rooms !== undefined ? { rooms } : {}),
    ...(decisions !== undefined ? { decisions } : {}),
    ...(activeRuns !== undefined ? { activeRuns } : {})
  }
}

export interface DirectHermesCredential {
  accountId: string
  botId?: string
  botName?: string
  baseUrl: string
  apiKey?: string
  model?: string
  displayName?: string
}

export interface PairedMobileDeviceView {
  deviceId: string
  deviceName: string
  deviceModel?: string
  pairedAtMs: number
  lastSeenAtMs: number
  connected: boolean
}

/** True when at least one device that was connected in `before` is no longer connected in `after`. */
export function didBindModeDropConnectedDevice(
  before: readonly Pick<PairedMobileDeviceView, 'deviceId' | 'connected'>[],
  after: readonly Pick<PairedMobileDeviceView, 'deviceId' | 'connected'>[]
): boolean {
  const connectedAfter = new Set(after.filter((device) => device.connected).map((device) => device.deviceId))
  return before.some((device) => device.connected && !connectedAfter.has(device.deviceId))
}

export interface MobileSyncStateView {
  running: boolean
  port: number | null
  hosts: string[]
  primaryHost: string | null
  hostName: string
  fingerprint: string
  pairUri: string | null
  pairExpiresAtMs: number | null
  includeDirectCredentials: boolean
  /** Active bind mode; enforced on every HTTP request and WebSocket upgrade. */
  bindMode: MobileSyncBindMode
  /** True when at least one local interface currently carries a Tailscale address. */
  tailscaleDetected: boolean
  /**
   * True after upgrading from a build whose `mobile-sync-enabled.json` had no
   * `bindMode`: the bridge stays on `'all'` so paired LAN devices keep working,
   * and Settings shows a one-time hint recommending `'tailscale-localhost'`.
   */
  recommendTailscaleBind: boolean
  devices: PairedMobileDeviceView[]
  snapshotRequestId?: string
  error?: string
}

export type MobileBridgeLiveEvent =
  | {
      type: 'snapshot'
      snapshot: MobileWorkspaceSnapshot
      snapshotRevision?: number
    }
  | {
      type: 'snapshot_patch'
      patch: MobileWorkspaceSnapshotPatch
    }
  | {
      type: 'message_delta'
      botId: string
      accountId: string
      messageId: string
      text: string
      tools?: MuseToolCallView[]
      media?: MuseMediaPartView[]
    }
  | {
      type: 'message'
      botId: string
      message: MobileSyncedMessage
    }
  | {
      type: 'typing'
      botId: string
      isTyping: boolean
    }
  | {
      type: 'status'
      accountId: string
      status: MobileConnectionStatus
      detail?: string
    }
  | {
      type: 'approvals'
      accountId: string
      pending: MobileSyncedApproval[]
    }
  | {
      type: 'decisions'
      decisions: MobileSyncedDecision[]
    }

export interface MobileOutboundAttachment {
  name: string
  mimeType: string
  dataUrl: string
  size?: number
}

export interface MobileSendCommand {
  botId: string
  text: string
  clientMessageId: string
  attachments?: MobileOutboundAttachment[]
}

export interface MobileRoomSendCommand {
  roomId: string
  text: string
  clientMessageId: string
}

export type MobileRoomMode = 'auto' | 'manual'

export interface MobileRoomCreateCommand {
  deviceId?: string
  title?: string
  goal?: string
  memberIds: string[]
  mode?: MobileRoomMode
  turnLimit?: number
  clientRequestId?: string
}

export type MobileRoomCreateErrorCode =
  | 'invalid_request'
  | 'invalid_member_count'
  | 'unknown_bot'
  | 'ineligible_bot'
  | 'bot_offline'
  | 'duplicate_request'
  | 'unavailable'

export type MobileRoomCreateResult =
  | { ok: true; roomId: string; room?: MobileSyncedRoom }
  | { ok: false; status: 400 | 404 | 409 | 503; code: MobileRoomCreateErrorCode; message: string }

export function validateMobileRoomCreateInput(
  raw: unknown
):
  | { ok: true; command: MobileRoomCreateCommand }
  | { ok: false; code: 'invalid_request' | 'invalid_member_count'; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_request', message: 'JSON object expected' }
  }
  const body = raw as Record<string, unknown>

  let title: string | undefined
  if (body['title'] !== undefined) {
    if (typeof body['title'] !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'Title must be a string' }
    }
    title = body['title'].trim()
    if ([...title].length > MOBILE_ROOM_TITLE_MAX_CHARS) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `Title must be at most ${MOBILE_ROOM_TITLE_MAX_CHARS} characters`
      }
    }
  }

  let goal: string | undefined
  if (body['goal'] !== undefined) {
    if (typeof body['goal'] !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'Goal must be a string' }
    }
    goal = body['goal'].trim()
    if ([...goal].length > MOBILE_ROOM_GOAL_MAX_CHARS) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `Goal must be at most ${MOBILE_ROOM_GOAL_MAX_CHARS} characters`
      }
    }
  }

  const rawIds = body['memberIds']
  if (!Array.isArray(rawIds)) {
    return { ok: false, code: 'invalid_request', message: 'memberIds must be an array of bot IDs' }
  }
  if (rawIds.length < MOBILE_ROOM_MIN_MEMBERS || rawIds.length > MOBILE_ROOM_MAX_MEMBERS) {
    return {
      ok: false,
      code: 'invalid_member_count',
      message: `Choose ${MOBILE_ROOM_MIN_MEMBERS}–${MOBILE_ROOM_MAX_MEMBERS} members`
    }
  }
  const seen = new Set<string>()
  const memberIds: string[] = []
  for (const item of rawIds) {
    if (typeof item !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'Each member ID must be a string' }
    }
    const id = item.trim()
    if (!id || id.length > 128 || id !== item) {
      return { ok: false, code: 'invalid_request', message: 'Invalid member bot ID' }
    }
    if (seen.has(id)) {
      return { ok: false, code: 'invalid_request', message: 'Duplicate member bot IDs are not allowed' }
    }
    seen.add(id)
    memberIds.push(id)
  }

  let mode: MobileRoomMode | undefined
  if (body['mode'] !== undefined) {
    if (body['mode'] !== 'auto' && body['mode'] !== 'manual') {
      return { ok: false, code: 'invalid_request', message: 'Mode must be "auto" or "manual"' }
    }
    mode = body['mode']
  }

  let turnLimit: number | undefined
  if (body['turnLimit'] !== undefined) {
    const value = body['turnLimit']
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < MOBILE_ROOM_MIN_TURN_LIMIT ||
      value > MOBILE_ROOM_MAX_TURN_LIMIT
    ) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `Turn limit must be an integer between ${MOBILE_ROOM_MIN_TURN_LIMIT} and ${MOBILE_ROOM_MAX_TURN_LIMIT}`
      }
    }
    turnLimit = value
  }

  let clientRequestId: string | undefined
  if (body['clientRequestId'] !== undefined) {
    if (typeof body['clientRequestId'] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body['clientRequestId'])) {
      return { ok: false, code: 'invalid_request', message: 'Invalid client request ID' }
    }
    clientRequestId = body['clientRequestId']
  }

  return {
    ok: true,
    command: {
      ...(title !== undefined ? { title } : {}),
      ...(goal !== undefined ? { goal } : {}),
      memberIds,
      ...(mode !== undefined ? { mode } : {}),
      ...(turnLimit !== undefined ? { turnLimit } : {}),
      ...(clientRequestId !== undefined ? { clientRequestId } : {})
    }
  }
}

export type MobileSendResult =
  | { ok: true; messageId: string }
  | { ok: false; status: 400 | 404 | 409 | 503; message: string }

export const MOBILE_ROOM_CONCLUSION_MESSAGE_ID_MAX_CHARS = 256

export interface MobileRoomSendConclusionCommand {
  roomId: string
  messageId: string
}

export type MobileRoomSendConclusionErrorCode =
  | 'invalid_request'
  | 'room_not_found'
  | 'not_a_branch'
  | 'parent_missing'
  | 'invalid_message'
  | 'duplicate_request'
  | 'unavailable'

export type MobileRoomSendConclusionResult =
  | { ok: true }
  | {
      ok: false
      status: 400 | 404 | 409 | 503
      code: MobileRoomSendConclusionErrorCode
      message: string
    }

/* -------------------------------------------------------------------------- */
/* Mobile P1: live runs stop, prompt templates & transcript export            */
/* -------------------------------------------------------------------------- */

export const MOBILE_PROMPT_TEMPLATES_MAX_COUNT = 200
export const MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES = 16 * 1024
/** UTF-8 byte cap on `content` returned by the mobile transcript export endpoints. */
export const MOBILE_TRANSCRIPT_EXPORT_MAX_BYTES = 2 * 1024 * 1024

/** Public prompt template projection for `GET /api/mobile/v1/prompt-templates`. */
export interface MobilePromptTemplate {
  id: string
  title: string
  description?: string
  trigger?: string
  category?: string
  /** At most `MOBILE_PROMPT_TEMPLATE_BODY_MAX_BYTES` UTF-8 bytes. */
  body: string
  /** User-fillable `{{variable}}` names in first-appearance order (built-in cursor/clipboard/date/bot excluded). */
  variables: string[]
  /** Epoch ms. */
  updatedAt: number
}

export type MobileLiveRunStopErrorCode = 'run_not_found' | 'unavailable'

export type MobileLiveRunStopResult =
  | { ok: true; stopped: boolean }
  | { ok: false; status: 404 | 503; code: MobileLiveRunStopErrorCode; message: string }

export type MobileTranscriptExportTarget =
  | { kind: 'bot'; botId: string }
  | { kind: 'room'; roomId: string }

/** Main -> renderer request to render a whitelisted transcript export for an authenticated device. */
export interface MobileTranscriptExportCommand {
  target: MobileTranscriptExportTarget
  format: TranscriptExportFormat
  /** Platforms this client may decode; bots on any other platform must return `not_found`. */
  allowedPlatforms: readonly MobilePlatformId[]
}

export type MobileTranscriptExportErrorCode = 'invalid_request' | 'not_found' | 'unavailable'

export type MobileTranscriptExportResult =
  | {
      ok: true
      format: TranscriptExportFormat
      filename: string
      mimeType: string
      content: string
      truncated: boolean
    }
  | {
      ok: false
      status: 400 | 404 | 503
      code: MobileTranscriptExportErrorCode
      message: string
    }

export interface MobileDecisionDecideCommand {
  deviceId?: string
  decisionId: string
  accountId: string
  approvalId?: string
  platformId?: MobilePlatformId
  optionId: string
  /** Write-only DS Bot secret value; never persisted, hashed, logged, or echoed. */
  secretValue?: string
  secretScope?: 'all' | 'bot'
  clientRequestId?: string
}

export type MobileDecisionDecideErrorCode =
  | 'invalid_request'
  | 'invalid_option'
  | 'unknown_decision'
  | 'already_resolved'
  | 'decision_expired'
  | 'duplicate_request'
  | 'unavailable'
  | 'failed'

export type MobileDecisionDecideResult =
  | {
      ok: true
      decisionId: string
      optionId: string
      status: 'resolved'
      alreadyResolved?: boolean
    }
  | {
      ok: false
      status: 400 | 401 | 404 | 409 | 410 | 503
      code: MobileDecisionDecideErrorCode
      message: string
    }

export const MOBILE_SECRET_VALUE_MIN_CHARS = 4
export const MOBILE_SECRET_VALUE_MAX_CHARS = 16_384

export function validateMobileDecisionDecideInput(
  raw: unknown
):
  | { ok: true; optionId: string; secretValue?: string; secretScope?: 'all' | 'bot'; clientRequestId?: string }
  | { ok: false; code: 'invalid_request'; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_request', message: 'JSON object expected' }
  }
  const body = raw as Record<string, unknown>
  const optionId = body['optionId']
  if (typeof optionId !== 'string' || !optionId.trim() || optionId.length > 256 || optionId.trim() !== optionId) {
    return { ok: false, code: 'invalid_request', message: 'optionId must be a non-empty string' }
  }
  let secretValue: string | undefined
  if (body['secretValue'] !== undefined) {
    const rawValue = body['secretValue']
    if (typeof rawValue !== 'string') {
      return { ok: false, code: 'invalid_request', message: 'secretValue must be a string' }
    }
    if (rawValue.includes('\0')) {
      return { ok: false, code: 'invalid_request', message: 'Secret value cannot contain null bytes' }
    }
    if (rawValue.trim().length < MOBILE_SECRET_VALUE_MIN_CHARS) {
      return { ok: false, code: 'invalid_request', message: `Secret value must have at least ${MOBILE_SECRET_VALUE_MIN_CHARS} characters` }
    }
    if (rawValue.length > MOBILE_SECRET_VALUE_MAX_CHARS) {
      return { ok: false, code: 'invalid_request', message: `Secret value can have at most ${MOBILE_SECRET_VALUE_MAX_CHARS} characters` }
    }
    secretValue = rawValue
  }
  let secretScope: 'all' | 'bot' | undefined
  if (body['secretScope'] !== undefined) {
    if (body['secretScope'] !== 'all' && body['secretScope'] !== 'bot') {
      return { ok: false, code: 'invalid_request', message: 'secretScope must be "all" or "bot"' }
    }
    secretScope = body['secretScope']
  }
  let clientRequestId: string | undefined
  if (body['clientRequestId'] !== undefined) {
    if (
      typeof body['clientRequestId'] !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(body['clientRequestId'])
    ) {
      return { ok: false, code: 'invalid_request', message: 'Invalid client request ID' }
    }
    clientRequestId = body['clientRequestId']
  }
  return {
    ok: true,
    optionId,
    ...(secretValue !== undefined ? { secretValue } : {}),
    ...(secretScope !== undefined ? { secretScope } : {}),
    ...(clientRequestId !== undefined ? { clientRequestId } : {})
  }
}

export type MobileRelayCommand =
  | {
      kind: 'stopGeneration'
      botId: string
    }
  | {
      kind: 'newSession'
      botId: string
    }
  | {
      kind: 'stopRoom'
      roomId: string
    }
  | {
      kind: 'decideApproval'
      accountId: string
      platformId: MobilePlatformId
      approvalId: string
      decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny' | 'deny_always'
      scope?: string
      opensUrl?: string
    }

export interface PairingUriParts {
  version: number
  hosts: string[]
  port: number
  token: string
  key: string
  name: string
  fp: string
}

export function buildPairingUri(parts: PairingUriParts): string {
  const params = new URLSearchParams({
    v: String(parts.version),
    hosts: parts.hosts.join(','),
    port: String(parts.port),
    token: parts.token,
    key: parts.key,
    name: parts.name,
    fp: parts.fp
  })
  return `botark://pair?${params.toString()}`
}

export function parsePairingUri(raw: string): PairingUriParts | null {
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'botark:' || u.host !== 'pair') return null
    const v = Number.parseInt(u.searchParams.get('v') || '1', 10)
    const hosts = (u.searchParams.get('hosts') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const port = Number.parseInt(u.searchParams.get('port') || '0', 10)
    const token = (u.searchParams.get('token') || '').trim()
    const key = (u.searchParams.get('key') || '').trim()
    const name = (u.searchParams.get('name') || 'BotArk Desktop').trim()
    const fp = (u.searchParams.get('fp') || '').trim()
    if (!hosts.length || !Number.isFinite(port) || port <= 0 || port > 65535 || !token || !key) {
      return null
    }
    return { version: v, hosts, port, token, key, name, fp }
  } catch {
    return null
  }
}

/**
 * `JSON.stringify` emits lone UTF-16 surrogates as `\ud800`–`\udfff`, which is
 * valid wire UTF-8 but rejected by Apple `JSONDecoder` ("Missing low code point
 * in surrogate pair"). Replace only odd-backslash surrogate escapes with
 * `\ufffd`, keeping valid pairs (emitted literally) and escaped `\\ud800` text.
 */
export function sanitizeMobileSyncJson(json: string): string {
  if (!json.includes('\\u')) return json
  return json.replace(/\\+u[dD][89a-fA-F][0-9a-fA-F]{2}/g, (match) => {
    const backslashes = match.match(/^\\+/)![0].length
    if (backslashes % 2 === 0) return match
    return `${'\\'.repeat(backslashes - 1)}\\ufffd`
  })
}
