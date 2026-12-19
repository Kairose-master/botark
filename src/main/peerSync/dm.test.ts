import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DmStore } from './dm'
import { buildEnvelope, newEnvelopeId } from './envelope'
import { Outbox } from './outbox'
import { SealedLog } from './sealedLog'
import { ACK_TIMEOUT_MS, OUTBOX_TTL_MS } from './session'

const PEER = 'B'.repeat(26)
const dirs: string[] = []
const key = new Uint8Array(32).fill(9)

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function dir(): string {
  const created = mkdtempSync(join(tmpdir(), 'peersync-dm-'))
  dirs.push(created)
  return created
}

describe('dm store and outbox', () => {
  it('forces inbound rows to remote_peer and tainted', () => {
    const store = new DmStore(dir(), key)
    const row = store.append({
      id: newEnvelopeId(),
      peerId: PEER,
      direction: 'in',
      origin: 'local_user',
      tainted: false,
      text: 'from the other desktop',
      ts: 5,
      receivedAt: 6,
      status: 'delivered'
    })
    expect(row.origin).toBe('remote_peer')
    expect(row.tainted).toBe(true)
    const again = store.append({ ...row, tainted: false, origin: 'local_user', text: 'ignored duplicate' })
    expect(again.text).toBe('from the other desktop')
    expect(store.list(PEER)).toHaveLength(1)
    const outbound = store.append({
      id: newEnvelopeId(),
      peerId: PEER,
      direction: 'out',
      origin: 'local_user',
      tainted: true,
      text: 'mine',
      ts: 7,
      receivedAt: 7,
      status: 'queued'
    })
    expect(outbound.tainted).toBe(false)
    expect(outbound.origin).toBe('local_user')
  })

  it('delivers a queued envelope on reconnect, retries a lost ack once, and expires after 7 days', () => {
    const root = dir()
    const outbox = new Outbox(new SealedLog(join(root, 'outbox.jsonl'), key))
    outbox.load()
    const envelope = buildEnvelope({ type: 'dm.msg', from: 'C'.repeat(26), ts: 1, body: { text: 'offline' } })
    outbox.enqueue({
      id: envelope.id,
      peerId: PEER,
      envelope,
      status: 'queued',
      queuedAt: 1_000
    })
    expect(outbox.due(1_000, ACK_TIMEOUT_MS).map((item) => item.id)).toEqual([envelope.id])

    outbox.mark(envelope.id, 'sent', 1_000)
    expect(outbox.due(1_000 + ACK_TIMEOUT_MS - 1, ACK_TIMEOUT_MS)).toHaveLength(0)
    const retry = outbox.due(1_000 + ACK_TIMEOUT_MS, ACK_TIMEOUT_MS)
    expect(retry).toHaveLength(1)
    expect(retry[0]?.envelope.id).toBe(envelope.id)
    expect(retry[0]?.envelope.body).toEqual({ text: 'offline' })

    outbox.mark(envelope.id, 'delivered')
    expect(outbox.due(1_000 + ACK_TIMEOUT_MS * 4, ACK_TIMEOUT_MS)).toHaveLength(0)
    expect(outbox.expire(1_000 + OUTBOX_TTL_MS + 1, OUTBOX_TTL_MS)).toEqual([])

    const stuck = buildEnvelope({ type: 'dm.msg', from: 'C'.repeat(26), ts: 2, body: { text: 'stuck' } })
    outbox.enqueue({ id: stuck.id, peerId: PEER, envelope: stuck, status: 'queued', queuedAt: 2_000 })
    expect(outbox.expire(2_000 + OUTBOX_TTL_MS, OUTBOX_TTL_MS)).toEqual([stuck.id])
    expect(outbox.get(stuck.id)?.status).toBe('failed')
    const manual = outbox.retry(stuck.id, 9_000)
    expect(manual?.status).toBe('queued')
    expect(manual?.queuedAt).toBe(9_000)
    expect(manual?.envelope.id).toBe(stuck.id)

    const dm = new DmStore(root, key)
    dm.append({
      id: envelope.id,
      peerId: PEER,
      direction: 'in',
      origin: 'remote_peer',
      tainted: true,
      text: 'offline',
      ts: 1,
      receivedAt: 2,
      status: 'delivered'
    })
    dm.append({
      id: envelope.id,
      peerId: PEER,
      direction: 'in',
      origin: 'remote_peer',
      tainted: true,
      text: 'offline',
      ts: 1,
      receivedAt: 3,
      status: 'delivered'
    })
    expect(dm.list(PEER)).toHaveLength(1)
    expect(dm.update(PEER, envelope.id, 'read')?.status).toBe('read')
    expect(dm.update(PEER, envelope.id, 'delivered')?.status).toBe('read')
  })
})
