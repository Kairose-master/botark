/**
 * Human 1:1 delivery. Local bots never see these records. Every inbound row
 * is stored as origin `remote_peer` and tainted.
 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { PEER_DM_FEATURE, PEER_DM_TEXT_MAX, PEER_ENVELOPE_MAX_BYTES, type PeerDmView, type PeerEnvelope, type PeerErrorCode } from '@shared/peerSync'
import { decodeBase64Url, encodeBase64Url } from '../crypto/primitives'
import { DmStore, inboundRecord, toDmView, type DmRecord } from './dm'
import { PeerSyncError } from './errors'
import { SeenLog, buildEnvelope, errorBody, parseEnvelope } from './envelope'
import { PEER_SYNC_DM_KEY, type IdentityVault } from './identity'
import { Outbox, type OutboxItem } from './outbox'
import { SealedLog } from './sealedLog'
import { ACK_TIMEOUT_MS, OUTBOX_TTL_MS } from './session'

export interface MailboxDeps {
  directory: string
  vault: IdentityVault
  now: () => number
  readReceipts: () => boolean
  localPeerId: () => string | null
  displayName: () => string
  addresses: () => string[]
  send: (peerId: string, envelope: PeerEnvelope) => Promise<boolean>
  isOnline: (peerId: string) => boolean
  featuresOf: (peerId: string) => readonly string[]
  onDm: (peerId: string) => void
  notePresence: (peerId: string, addrs: string[], displayName: string) => void
  ackTimeoutMs?: number
  expireMs?: number
}

export class PeerMailbox {
  private dm: DmStore | null = null
  private outbox: Outbox | null = null
  private seen: SeenLog | null = null
  private opening: Promise<void> | null = null
  private chain: Promise<void> = Promise.resolve()
  private readonly inboundHits = new Map<string, number[]>()
  private readonly ackTimeoutMs: number
  private readonly expireMs: number

  constructor(private readonly deps: MailboxDeps) {
    this.ackTimeoutMs = deps.ackTimeoutMs ?? ACK_TIMEOUT_MS
    this.expireMs = deps.expireMs ?? OUTBOX_TTL_MS
  }

  list(peerId: string): Promise<PeerDmView[]> {
    return this.enqueue(async () => this.store().list(peerId).map(toDmView))
  }

  async sendText(peerId: string, text: string): Promise<PeerDmView> {
    if (text.length < 1 || text.length > PEER_DM_TEXT_MAX || text.trim().length < 1) {
      throw new PeerSyncError('Message text must be 1-8000 characters', 'envelope')
    }
    return this.enqueue(async () => {
      const from = this.requireSelf()
      this.requireDm(peerId)
      const now = this.deps.now()
      const envelope = buildEnvelope({
        type: 'dm.msg',
        from,
        ts: now,
        body: { text }
      })
      const record = this.store().append({
        id: envelope.id,
        peerId,
        direction: 'out',
        origin: 'local_user',
        tainted: false,
        text,
        ts: now,
        receivedAt: now,
        status: 'queued'
      })
      this.queue().enqueue({
        id: envelope.id,
        peerId,
        envelope,
        status: 'queued',
        queuedAt: now
      })
      await this.flushPeer(peerId)
      this.deps.onDm(peerId)
      return toDmView(this.store().get(envelope.id) ?? record)
    })
  }

  retry(peerId: string, id: string): Promise<PeerDmView | null> {
    return this.enqueue(async () => {
      const item = this.queue().retry(id, this.deps.now())
      if (!item || item.peerId !== peerId) return null
      this.store().update(peerId, id, 'queued')
      await this.flushPeer(peerId)
      this.deps.onDm(peerId)
      const row = this.store().list(peerId).find((entry) => entry.id === id)
      return row ? toDmView(row) : null
    })
  }

  markRead(peerId: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.deps.readReceipts()) return
      const ids = this.store().unreadInbound(peerId)
      if (ids.length === 0) return
      for (const id of ids) this.store().update(peerId, id, 'read')
      await this.sendAck(peerId, ids, 'read')
      this.deps.onDm(peerId)
    })
  }

  onLive(peerId: string): Promise<void> {
    return this.enqueue(async () => {
      const from = this.deps.localPeerId()
      if (!from || !this.dmAllowed(peerId)) return
      const envelope = buildEnvelope({
        type: 'presence',
        from,
        ts: this.deps.now(),
        body: { addrs: this.deps.addresses().slice(0, 8), displayName: this.deps.displayName() }
      })
      await this.deps.send(peerId, envelope)
      await this.flushPeer(peerId)
    })
  }

  handle(peerId: string, plain: Uint8Array): Promise<void> {
    return this.enqueue(async () => {
      if (plain.byteLength > PEER_ENVELOPE_MAX_BYTES) {
        await this.reply(peerId, 'too_large')
        return
      }
      let value: unknown
      try {
        value = JSON.parse(new TextDecoder().decode(plain)) as unknown
      } catch {
        return
      }
      const parsed = parseEnvelope(value, {
        features: this.deps.featuresOf(peerId),
        rawBytes: plain.byteLength
      })
      if (!parsed.ok) {
        if (parsed.id && this.seenLog().has(peerId, parsed.id)) return
        if (parsed.id) this.seenLog().remember(peerId, parsed.id)
        if (parsed.from === peerId || parsed.error === 'too_large') await this.reply(peerId, parsed.error, parsed.id)
        return
      }
      const env = parsed.envelope
      if (env.from !== peerId || env.sender !== env.from) return
      if (env.type === 'error') return
      if (env.type === 'dm.msg' && !this.allowInbound(peerId)) {
        await this.reply(peerId, 'rate_limited', env.id)
        return
      }
      if (!this.seenLog().remember(peerId, env.id)) {
        if (env.type === 'dm.msg') await this.sendAck(peerId, [env.id], this.ackStatus(peerId, env.id))
        return
      }
      if (env.type === 'dm.msg') {
        const text = String(env.body.text ?? '')
        this.store().append(inboundRecord(peerId, env.id, text, env.ts, this.deps.now()))
        await this.sendAck(peerId, [env.id], 'delivered')
        this.deps.onDm(peerId)
        return
      }
      if (env.type === 'ack') this.applyAck(peerId, env)
      else if (env.type === 'presence') this.applyPresence(peerId, env)
    })
  }

  sweep(): Promise<void> {
    return this.enqueue(async () => {
      const now = this.deps.now()
      const expired = this.queue().expire(now, this.expireMs)
      const peers = new Set<string>()
      for (const id of expired) {
        const item = this.queue().get(id)
        if (!item) continue
        this.store().update(item.peerId, id, 'failed')
        peers.add(item.peerId)
      }
      const due = this.queue().due(now, this.ackTimeoutMs)
      for (const item of due) peers.add(item.peerId)
      for (const peerId of peers) await this.flushPeer(peerId)
      for (const peerId of peers) this.deps.onDm(peerId)
    })
  }

  private async flushPeer(peerId: string): Promise<void> {
    if (!this.deps.isOnline(peerId) || !this.dmAllowed(peerId)) return
    const now = this.deps.now()
    for (const item of this.queue().due(now, this.ackTimeoutMs)) {
      if (item.peerId !== peerId) continue
      const ok = await this.deps.send(peerId, item.envelope)
      if (!ok) continue
      this.queue().mark(item.id, 'sent', now)
      this.store().update(peerId, item.id, 'sent')
    }
  }

  private applyAck(peerId: string, env: PeerEnvelope): void {
    const ids = env.body.ids
    const status = env.body.status
    if (!Array.isArray(ids) || (status !== 'delivered' && status !== 'read')) return
    let changed = false
    for (const id of ids) {
      if (typeof id !== 'string') continue
      const item = this.queue().get(id)
      if (item && item.peerId === peerId) this.queue().mark(id, status)
      const row = this.store().update(peerId, id, status)
      if (row) changed = true
    }
    if (changed) this.deps.onDm(peerId)
  }

  private applyPresence(peerId: string, env: PeerEnvelope): void {
    const addrs = env.body.addrs
    const displayName = env.body.displayName
    if (!Array.isArray(addrs) || typeof displayName !== 'string') return
    const clean = addrs.filter((addr): addr is string => typeof addr === 'string').slice(0, 8)
    this.deps.notePresence(peerId, clean, displayName)
  }

  private ackStatus(peerId: string, id: string): 'delivered' | 'read' {
    const row = this.store().list(peerId).find((item) => item.id === id)
    return row?.status === 'read' ? 'read' : 'delivered'
  }

  private async sendAck(peerId: string, ids: string[], status: 'delivered' | 'read'): Promise<void> {
    const from = this.deps.localPeerId()
    if (!from || !this.dmAllowed(peerId)) return
    for (let i = 0; i < ids.length; i += 64) {
      const slice = ids.slice(i, i + 64)
      const envelope = buildEnvelope({
        type: 'ack',
        from,
        ts: this.deps.now(),
        body: { ids: slice, status }
      })
      await this.deps.send(peerId, envelope)
    }
  }

  private async reply(peerId: string, code: PeerErrorCode, causedBy?: string): Promise<void> {
    const from = this.deps.localPeerId()
    if (!from) return
    const envelope = buildEnvelope({
      type: 'error',
      from,
      ts: this.deps.now(),
      causedBy,
      body: errorBody(code)
    })
    await this.deps.send(peerId, envelope)
  }

  private allowInbound(peerId: string): boolean {
    const now = this.deps.now()
    const recent = (this.inboundHits.get(peerId) ?? []).filter((stamp) => now - stamp < 60_000)
    if (recent.length >= 120) {
      this.inboundHits.set(peerId, recent)
      return false
    }
    recent.push(now)
    this.inboundHits.set(peerId, recent)
    return true
  }

  private dmAllowed(peerId: string): boolean {
    return this.deps.featuresOf(peerId).includes(PEER_DM_FEATURE)
  }

  private requireSelf(): string {
    const id = this.deps.localPeerId()
    if (!id) throw new PeerSyncError('PeerSync is off', 'disabled')
    return id
  }

  private requireDm(peerId: string): void {
    const features = this.deps.featuresOf(peerId)
    if (features.length > 0 && !features.includes(PEER_DM_FEATURE)) {
      throw new PeerSyncError('Peer has not negotiated dm.v1', 'envelope')
    }
  }

  private store(): DmStore {
    if (!this.dm) throw new Error('Peer mailbox is not open')
    return this.dm
  }

  private queue(): Outbox {
    if (!this.outbox) throw new Error('Peer mailbox is not open')
    return this.outbox
  }

  private seenLog(): SeenLog {
    if (!this.seen) throw new Error('Peer mailbox is not open')
    return this.seen
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      await this.ready()
      return fn()
    })
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  private ready(): Promise<void> {
    if (this.dm && this.outbox && this.seen) return Promise.resolve()
    if (!this.opening) this.opening = this.open().catch((error) => {
      this.opening = null
      throw error
    })
    return this.opening
  }

  private async open(): Promise<void> {
    const key = await this.loadKey()
    const seen = new SeenLog(new SealedLog(join(this.deps.directory, 'seen.jsonl'), key), this.deps.now)
    seen.load()
    const outbox = new Outbox(new SealedLog(join(this.deps.directory, 'outbox.jsonl'), key))
    outbox.load()
    this.seen = seen
    this.outbox = outbox
    this.dm = new DmStore(this.deps.directory, key)
  }

  private async loadKey(): Promise<Uint8Array> {
    const existing = await this.deps.vault.get(PEER_SYNC_DM_KEY)
    if (existing) {
      try {
        const bytes = decodeBase64Url(existing)
        if (bytes.length === 32) return bytes
      } catch {
        /* replace an unreadable key rather than writing plaintext */
      }
    }
    const fresh = new Uint8Array(randomBytes(32))
    await this.deps.vault.set(PEER_SYNC_DM_KEY, encodeBase64Url(fresh))
    return fresh
  }
}

export type { DmRecord, OutboxItem }
