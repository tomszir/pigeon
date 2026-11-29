// Group spaces through whole Messengers (#309): a real Lighthouse in memory and rooms on one
// memory network. The owner makes a group and adds two friends, who take their welcome by mail
// under pair tags; they chat in the group's rooms; the owner removes one, and the writer's new
// secret reaches only the one still in. What's stored survives a restart, and a record that fails
// its check is set aside as it was.

import { decodeInvite } from '@pigeon/core'
import { createMemoryNetwork, fakeSigner, flush } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import {
  away,
  fakeClock,
  linkDevice,
  messenger,
  NOON,
  never,
  only,
  testLighthouse,
} from '../testing/messengers.ts'

type Pigeon = Awaited<ReturnType<typeof messenger>>

/** `a` invites `b` by link and adds them: friends, whoever else either has. */
async function befriend(a: Pigeon, b: Pigeon) {
  await a.messenger.newInvite()
  const invite = decodeInvite(a.messenger.inviteLink() ?? '')
  if (!invite.ok) throw new Error('bad invite')
  const opened = await b.messenger.open(invite.value, never)
  if (!opened.ok) throw new Error(opened.error)
  const confirmed = opened.offer.confirm(never)
  await flush()
  const ask = only(a.messenger.codeAsks())
  expect(await a.messenger.approveAsk(ask.key)).toBe(true)
  expect(await confirmed).toBe(true)
  await flush()
}

import { KEYS } from './stored.ts'

async function three() {
  const network = createMemoryNetwork()
  const clock = fakeClock(NOON)
  const lighthouse = testLighthouse(clock)
  const owner = await messenger(network, 'rook', { clock, lighthouse })
  const ann = await messenger(network, 'ann', { clock, lighthouse })
  const ben = await messenger(network, 'ben', { clock, lighthouse })
  await owner.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
  await ann.messenger.setProfile({ handle: 'Ann', status: 'online', message: '' })
  await ben.messenger.setProfile({ handle: 'Ben', status: 'online', message: '' })
  await befriend(owner, ann)
  await befriend(owner, ben)
  return { network, clock, lighthouse, owner, ann, ben }
}

/** Everyone looks for mail, past the gap between looks, and what it starts runs. */
async function lookAll(
  clock: ReturnType<typeof fakeClock>,
  ...who: { messenger: { checkMail(): Promise<void> } }[]
) {
  for (let round = 0; round < 2; round += 1) {
    await clock.tick(6000)
    for (const one of who) await one.messenger.checkMail()
    await flush(400)
  }
}

describe('groups in the Messenger', () => {
  it('makes a group, welcomes by mail, chats in its rooms, and removes one', async () => {
    const { clock, owner, ann, ben } = await three()
    const made = await owner.messenger.createGroup('Book Club', [
      ann.messenger.self,
      ben.messenger.self,
    ])
    if (!made.ok) throw new Error(made.error)
    const id = made.value
    expect(owner.messenger.group(id)).toMatchObject({
      name: 'Book Club',
      status: 'open',
      isOwner: true,
      canWrite: true,
      gen: 0,
    })
    await lookAll(clock, ann, ben)

    // Added, not asked: each sees who added them, with Leave beside it.
    for (const member of [ann, ben]) {
      const group = member.messenger.group(id)
      expect(group).toMatchObject({
        name: 'Book Club',
        status: 'open',
        live: true,
        addedBy: 'Rook',
      })
      expect(group?.members.map((one) => one.id).sort()).toEqual(
        [owner.messenger.self, ann.messenger.self, ben.messenger.self].sort(),
      )
    }

    // The group's rooms: everyone who holds the secret meets there, proves, and chats.
    await clock.tick(1000)
    await flush(800)
    await owner.messenger.sendGroup(id, 'Chapter one by Friday')
    await flush(800)
    for (const member of [ann, ben])
      expect(member.messenger.group(id)?.log.entries.map((entry) => entry.text)).toEqual([
        'Chapter one by Friday',
      ])

    // Removed from the owner's device: a tomb at once, then a new secret, for Ann alone.
    const removed = await owner.messenger.removeGroupMember(id, ben.messenger.self)
    expect(removed.ok).toBe(true)
    expect(owner.messenger.group(id)?.gen).toBe(1)
    await lookAll(clock, ann, ben)
    expect(
      ann.messenger
        .group(id)
        ?.members.map((one) => one.id)
        .sort(),
    ).toEqual([owner.messenger.self, ann.messenger.self].sort())
    expect(ann.messenger.group(id)?.gen).toBe(1)
    // The chat's lines (#313): who made it, who joined, and who was removed, as Ann sees it.
    expect(
      ann.messenger.group(id)?.events.map((event) => [event.kind, 'name' in event && event.name]),
    ).toEqual([
      ['open', 'Book Club'],
      ['add', 'Ann'],
      ['add', 'Ben'],
      ['remove', 'Ben'],
    ])
    // Ben holds no secret past the one before his removal, whatever he heard.
    expect((ben.messenger.group(id)?.gen ?? 0) <= 1).toBe(true)
    await flush(800)
    await owner.messenger.sendGroup(id, 'Ben left us')
    await flush(800)
    expect(ann.messenger.group(id)?.log.entries.map((entry) => entry.text)).toContain('Ben left us')
    expect(ben.messenger.group(id)?.log.entries.map((entry) => entry.text)).not.toContain(
      'Ben left us',
    )
  })

  it('leaves from a member device, and the owner closes', async () => {
    const { clock, owner, ann, ben } = await three()
    const made = await owner.messenger.createGroup('Walks', [
      ann.messenger.self,
      ben.messenger.self,
    ])
    if (!made.ok) throw new Error(made.error)
    const id = made.value
    await lookAll(clock, ann, ben)
    expect((await ann.messenger.leaveGroup(id)).ok).toBe(true)
    expect(ann.messenger.groups()).toEqual([])
    await lookAll(clock, owner, ben)
    expect(owner.messenger.group(id)?.members.map((one) => one.id)).not.toContain(
      ann.messenger.self,
    )
    expect(ben.messenger.group(id)?.members.map((one) => one.id)).not.toContain(ann.messenger.self)
    // The owner leaves by closing it: read-only for everyone.
    expect((await owner.messenger.leaveGroup(id)).ok).toBe(true)
    await lookAll(clock, ben)
    expect(owner.messenger.group(id)?.status).toBe('closed')
    expect(ben.messenger.group(id)?.status).toBe('closed')
    expect(ben.messenger.group(id)?.events.map((event) => event.kind)).toEqual([
      'open',
      'add',
      'add',
      'leave',
      'close',
    ])
  })

  it("points the owner's other devices at the writer, and passes the group to them as a card", async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    await phone.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const made = await laptop.messenger.createGroup('Just me')
    if (!made.ok) throw new Error(made.error)
    const refused = await phone.messenger.createGroup('Not here')
    expect(refused).toEqual({ ok: false, error: 'not-writer' })
    for (let round = 0; round < 4; round += 1) {
      await clock.tick(6000)
      await laptop.messenger.checkMail()
      await phone.messenger.checkMail()
      await flush(400)
    }
    expect(phone.messenger.group(made.value)).toMatchObject({
      name: 'Just me',
      isOwner: true,
      canWrite: false,
      writerDevice: expect.any(String),
    })
  })

  it("opens again for a member once the owner's recovered device pins it, by mail", async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    const ann = await messenger(network, 'ann', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    await ann.messenger.setProfile({ handle: 'Ann', status: 'online', message: '' })
    await befriend(laptop, ann)
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    await phone.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const key = fakeSigner('rook-recovery-1')
    expect(await laptop.messenger.commitRecoveryKey(key.id)).toBe(true)
    const made = await laptop.messenger.createGroup('Walks', [ann.messenger.self])
    if (!made.ok) throw new Error(made.error)
    const id = made.value
    for (let round = 0; round < 3; round += 1) await lookAll(clock, laptop, phone, ann)
    expect(phone.messenger.group(id)?.status).toBe('open')
    expect(ann.messenger.group(id)?.status).toBe('open')

    // The laptop is lost: the phone, holding the group, signs the recover and pins at once. Ann
    // takes the pin by mail only, its head named as the new epoch's own.
    await away(laptop)
    await away(ann)
    // Ann on a network of her own: she meets nobody in a room, and hears only by mail.
    const annBack = await messenger(createMemoryNetwork(), 'ann', {
      clock,
      lighthouse,
      store: ann.store,
    })
    expect(await phone.messenger.recoverHere(key, false, fakeSigner('rook-recovery-2').id)).toBe(
      true,
    )
    await flush(400)
    expect(phone.messenger.group(id)?.status).toBe('open')
    for (let round = 0; round < 3; round += 1) await lookAll(clock, phone, annBack)
    expect(annBack.messenger.group(id)?.status).toBe('open')
    expect(annBack.messenger.group(id)?.gen).toBe(phone.messenger.group(id)?.gen)
  })

  it('keeps groups across a restart, and sets aside a record that fails its check', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const store = createMemoryStore()
    const first = await messenger(network, 'rook', { clock, store })
    await first.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const made = await first.messenger.createGroup('Kept')
    if (!made.ok) throw new Error(made.error)
    await first.messenger.close()
    const stored = (await store.get(KEYS.groups)) as unknown[]
    await store.set(KEYS.groups, [...stored, { id: 'not a group' }])
    const again = await messenger(network, 'rook', { clock, store })
    expect(again.messenger.groups().map((group) => group.name)).toEqual(['Kept'])
    expect(await store.get(KEYS.unreadableGroups)).toEqual([{ id: 'not a group' }])
    expect(((await store.get(KEYS.groups)) as unknown[]).length).toBe(1)
  })
})
