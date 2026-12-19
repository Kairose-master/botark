import { describe, expect, it } from 'vitest'
import { encodeBase64Url } from '../../crypto/primitives'
import { loadOrCreateIdentity, type IdentityVault, type LocalIdentity } from '../identity'
import {
  assessRoster,
  compareRoomMessages,
  readRoster,
  rosterHash,
  signRoster,
  successorOf,
  verifyRoomAuthor,
  roomAuthBytes,
  type RoomMember,
  type RoomRoster
} from './roster'

class MemoryVault implements IdentityVault {
  constructor(readonly map = new Map<string, string>()) {}
  async encryptionAvailable(): Promise<boolean> { return true }
  async get(key: string): Promise<string | null> { return this.map.get(key) ?? null }
  async set(key: string, value: string): Promise<void> { this.map.set(key, value) }
}

async function person(name: string): Promise<LocalIdentity> {
  const identity = await loadOrCreateIdentity(new MemoryVault(), name)
  if (!identity) throw new Error('identity')
  return identity
}

function asMember(identity: LocalIdentity, joinedEpoch: number): RoomMember {
  return { peerId: identity.peerId, identityDoc: identity.document, joinedEpoch }
}

function signed(admin: LocalIdentity, members: RoomMember[], epoch: number, prev: RoomRoster | null, name = 'Pod'): RoomRoster {
  return signRoster({
    room: prev?.room ?? 'A'.repeat(26),
    epoch,
    prevHash: prev ? rosterHash(prev) : null,
    name,
    admin: admin.peerId,
    members,
    bots: []
  }, (message) => admin.sign(message))
}

describe('room rosters', () => {
  it('chains epochs, rejects a skip, and flags equivocation', async () => {
    const ada = await person('Ada')
    const bea = await person('Bea')
    const first = signed(ada, [asMember(ada, 1), asMember(bea, 1)], 1, null)
    const second = signed(ada, [asMember(ada, 1), asMember(bea, 1)], 2, first, 'Renamed')
    const direct = (peerId: string) => peerId === ada.peerId ? ada.document.idPub : bea.document.idPub
    expect(assessRoster([], first, bea.peerId, direct).action).toBe('accept')
    expect(assessRoster([first], second, bea.peerId, direct).action).toBe('accept')
    const skipped = signed(ada, [asMember(ada, 1), asMember(bea, 1)], 3, first)
    expect(assessRoster([first], skipped, bea.peerId, direct)).toMatchObject({ action: 'gap', haveEpoch: 1 })
    const broken = { ...second, prevHash: 'ab'.repeat(32) }
    expect(assessRoster([first], broken, bea.peerId, direct)).toMatchObject({ action: 'reject', reason: 'prev' })

    const fork = signed(ada, [asMember(ada, 1), asMember(bea, 1)], 2, first, 'Other')
    expect(assessRoster([first, second], fork, bea.peerId, direct)).toMatchObject({
      action: 'equivocation',
      epoch: 2
    })
    const forged = signRoster({ ...second, sig: undefined, name: 'Stolen' } as Omit<RoomRoster, 'sig'>, (message) => bea.sign(message))
    expect(assessRoster([first, second], { ...forged, epoch: 2 }, bea.peerId, direct)).toMatchObject({ action: 'reject', reason: 'sig' })
  })

  it('accepts more than 16 participants and transfers admin to the next member', async () => {
    const people = await Promise.all(Array.from({ length: 17 }, (_, index) => person(`P${index}`)))
    const members = people.map((identity) => asMember(identity, 1))
    const seventeen = signed(people[0]!, members, 1, null)
    expect(readRoster(seventeen)?.members).toHaveLength(17)
    const sixteen = signed(people[0]!, members.slice(0, 16), 1, null)
    expect(readRoster(sixteen)?.members).toHaveLength(16)
    expect(successorOf(sixteen.members, people[0]!.peerId)).toBe(people[1]!.peerId)
    expect(successorOf(sixteen.members, people[15]!.peerId)).toBe(people[0]!.peerId)
    expect(successorOf(sixteen.members, people[0]!.peerId, people[4]!.peerId)).toBe(people[4]!.peerId)
    expect(successorOf([asMember(people[0]!, 1)], people[0]!.peerId)).toBeNull()
  })

  it('verifies the author over the room tuple and sorts by lamport', async () => {
    const ada = await person('Ada')
    const body = { text: 'hello', directTo: [ada.peerId] }
    const fields = { roomId: 'B'.repeat(26), epoch: 1, lamport: 4, from: ada.peerId, id: 'C'.repeat(26), body }
    const sig = encodeBase64Url(ada.sign(roomAuthBytes(fields)))
    expect(verifyRoomAuthor({ ...fields, sig, idPub: ada.idPub })).toBe(true)
    expect(verifyRoomAuthor({ ...fields, sig, body: { ...body, text: 'tampered' }, idPub: ada.idPub })).toBe(false)
    const rows = [
      { lamport: 2, from: 'B', id: '2' },
      { lamport: 1, from: 'B', id: '9' },
      { lamport: 2, from: 'A', id: '3' },
      { lamport: 2, from: 'B', id: '1' }
    ]
    expect([...rows].sort(compareRoomMessages).map((row) => `${row.lamport}:${row.from}:${row.id}`)).toEqual([
      '1:B:9',
      '2:A:3',
      '2:B:1',
      '2:B:2'
    ])
  })
})
