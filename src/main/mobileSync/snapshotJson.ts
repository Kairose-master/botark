import type {
  MobileSyncedMessage,
  MobileSyncedRoom,
  MobileWorkspaceSnapshot
} from '@shared/mobileSync'

const CANONICAL_SNAPSHOT_KEYS = [
  'version',
  'updatedAtMs',
  'hostName',
  'selectedBotId',
  'groups',
  'bots',
  'accounts',
  'messages',
  'approvals',
  'rooms'
] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Serializes `{ type: 'snapshot', snapshot }` byte-for-byte identically to
 * `JSON.stringify`, reusing cached JSON fragments for structurally shared
 * sections (per-bot message tails and per-room objects) across broadcasts.
 */
export class MobileSnapshotJsonEncoder {
  private selectedBotIdRef: string | null | undefined
  private selectedBotIdJson = 'null'
  private groupsRef: unknown
  private groupsJson = '[]'
  private botsRef: unknown
  private botsJson = '[]'
  private accountsRef: unknown
  private accountsJson = '{}'
  private approvalsRef: unknown
  private approvalsJson = '{}'
  private readonly messageListJson = new WeakMap<MobileSyncedMessage[], string>()
  private readonly roomJson = new WeakMap<MobileSyncedRoom, string>()

  private canFastPath(snapshot: MobileWorkspaceSnapshot): boolean {
    if (
      snapshot.version !== 1 ||
      typeof snapshot.updatedAtMs !== 'number' ||
      !Number.isFinite(snapshot.updatedAtMs) ||
      typeof snapshot.hostName !== 'string' ||
      (snapshot.selectedBotId !== null && typeof snapshot.selectedBotId !== 'string') ||
      !Array.isArray(snapshot.groups) ||
      !Array.isArray(snapshot.bots) ||
      !isPlainRecord(snapshot.accounts) ||
      !isPlainRecord(snapshot.messages) ||
      !isPlainRecord(snapshot.approvals) ||
      (snapshot.rooms !== undefined && !Array.isArray(snapshot.rooms))
    ) {
      return false
    }
    const keys = Object.keys(snapshot)
    const expectedLength = snapshot.rooms === undefined ? CANONICAL_SNAPSHOT_KEYS.length - 1 : CANONICAL_SNAPSHOT_KEYS.length
    if (keys.length !== expectedLength) return false
    for (let i = 0; i < expectedLength; i++) {
      if (keys[i] !== CANONICAL_SNAPSHOT_KEYS[i]) return false
    }
    for (const list of Object.values(snapshot.messages)) {
      if (!Array.isArray(list)) return false
    }
    if (snapshot.rooms) {
      for (const room of snapshot.rooms) {
        if (!isPlainRecord(room)) return false
      }
    }
    return true
  }

  encodeSnapshotEvent(
    snapshot: MobileWorkspaceSnapshot,
    snapshotRevision?: number,
    capabilities?: readonly string[]
  ): string {
    const capabilitySuffix =
      capabilities && capabilities.length > 0 ? `,"capabilities":${JSON.stringify(capabilities)}` : ''
    if (!this.canFastPath(snapshot)) {
      return JSON.stringify({
        type: 'snapshot',
        snapshot,
        ...(snapshotRevision !== undefined ? { snapshotRevision } : {}),
        ...(capabilities && capabilities.length > 0 ? { capabilities } : {})
      })
    }

    if (this.selectedBotIdRef !== snapshot.selectedBotId) {
      this.selectedBotIdRef = snapshot.selectedBotId
      this.selectedBotIdJson = JSON.stringify(snapshot.selectedBotId)
    }
    if (this.groupsRef !== snapshot.groups) {
      this.groupsRef = snapshot.groups
      this.groupsJson = JSON.stringify(snapshot.groups)
    }
    if (this.botsRef !== snapshot.bots) {
      this.botsRef = snapshot.bots
      this.botsJson = JSON.stringify(snapshot.bots)
    }
    if (this.accountsRef !== snapshot.accounts) {
      this.accountsRef = snapshot.accounts
      this.accountsJson = JSON.stringify(snapshot.accounts)
    }
    if (this.approvalsRef !== snapshot.approvals) {
      this.approvalsRef = snapshot.approvals
      this.approvalsJson = JSON.stringify(snapshot.approvals)
    }

    const messageParts: string[] = []
    for (const [botId, list] of Object.entries(snapshot.messages)) {
      let encoded = this.messageListJson.get(list)
      if (encoded === undefined) {
        encoded = JSON.stringify(list)
        this.messageListJson.set(list, encoded)
      }
      messageParts.push(`${JSON.stringify(botId)}:${encoded}`)
    }

    let roomsPart = ''
    if (snapshot.rooms !== undefined) {
      const roomParts: string[] = []
      for (const room of snapshot.rooms) {
        let encoded = this.roomJson.get(room)
        if (encoded === undefined) {
          encoded = JSON.stringify(room)
          this.roomJson.set(room, encoded)
        }
        roomParts.push(encoded)
      }
      roomsPart = `,"rooms":[${roomParts.join(',')}]`
    }

    const revisionPart = snapshotRevision !== undefined ? `,"snapshotRevision":${snapshotRevision}` : ''
    return (
      `{"type":"snapshot","snapshot":{"version":1,"updatedAtMs":${snapshot.updatedAtMs},` +
      `"hostName":${JSON.stringify(snapshot.hostName)},"selectedBotId":${this.selectedBotIdJson},` +
      `"groups":${this.groupsJson},"bots":${this.botsJson},"accounts":${this.accountsJson},` +
      `"messages":{${messageParts.join(',')}},"approvals":${this.approvalsJson}${roomsPart}}${revisionPart}${capabilitySuffix}}`
    )
  }
}
