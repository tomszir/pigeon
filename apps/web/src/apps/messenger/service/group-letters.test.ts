// Group letters through whole Messengers (#311): a real Lighthouse in memory, and every Pigeon
// on a network of its own each time it opens, so no two members are ever online together and
// the group's chat goes by letter alone.
import {
  appendDeviceEntry,
  type DeviceLog,
  decodeInvite,
  deviceLogHead,
  deviceState,
  emptyDeviceLog,
  type Letter,
  type PeerId,
} from '@pigeon/core'
import { createMemoryNetwork, fakeCrypto, fakeSigner, flush } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import type { Store } from '../../../platform/storage/storage.ts'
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
import { createGroupSpaces } from './group-spaces.ts'

type Pigeon = Awaited<ReturnType<typeof messenger>>
const DAY = 24 * 60 * 60 * 1000

/** `a` invites `b` by link and adds them. */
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

async function group(names: readonly string[]) {
  const network = createMemoryNetwork()
  const clock = fakeClock(NOON)
  const lighthouse = testLighthouse(clock)
  const stores = new Map<string, Store>()
  const pigeons: Pigeon[] = []
  for (const name of names) {
    const pigeon = await messenger(network, name, { clock, lighthouse })
    const handle = `${name[0]?.toUpperCase()}${name.slice(1)}`
    await pigeon.messenger.setProfile({ handle, status: 'online', message: '' })
    stores.set(name, pigeon.store)
    pigeons.push(pigeon)
  }
  const [owner, ...members] = pigeons as [Pigeon, ...Pigeon[]]
  // The owner is everyone's friend; the members aren't each other's.
  for (const member of members) await befriend(owner, member)
  const made = await owner.messenger.createGroup(
    'Book Club',
    members.map((member) => member.messenger.self),
  )
  if (!made.ok) throw new Error(made.error)
  const id = made.value
  await flush(400)
  await clock.tick(6000)
  await flush(400)
  for (const pigeon of pigeons) await away(pigeon)
  const ids = new Map(pigeons.map((pigeon, i) => [names[i] as string, pigeon.messenger.self]))

  /** `name` opens alone, looks for mail, does `act`, waits for what it sends, and closes. */
  async function visit(name: string, act?: (pigeon: Pigeon) => Promise<void>) {
    const pigeon = await messenger(createMemoryNetwork(), name, {
      clock,
      lighthouse,
      store: stores.get(name) as Store,
    })
    for (let round = 0; round < 3; round += 1) {
      await clock.tick(6000)
      await pigeon.messenger.checkMail()
      await flush(400)
    }
    await act?.(pigeon)
    for (let round = 0; round < 2; round += 1) {
      await clock.tick(6000)
      await flush(400)
      await pigeon.messenger.checkMail()
      await flush(400)
    }
    const seen = pigeon.messenger.group(id)
    await away(pigeon)
    return seen
  }
  return { id, clock, ids, visit }
}

const texts = (view: { log: { entries: readonly { text: string }[] } } | undefined) =>
  (view?.log.entries ?? []).map((entry) => entry.text)

describe('group letters', () => {
  it('a week of five members never online together: the one away catches up, the removed one gets nothing after', async () => {
    const { id, clock, ids, visit } = await group(['rook', 'ann', 'ben', 'cat', 'dan'])
    const written: { text: string; day: number }[] = []
    const write = (text: string, day: number) => async (pigeon: Pigeon) => {
      await pigeon.messenger.sendGroup(id, text)
      written.push({ text, day })
    }
    // Day 0: everyone takes their welcome. Cat is then away until the week is out.
    for (const name of ['rook', 'ann', 'ben', 'cat', 'dan'])
      await visit(name, write(`${name}, day 0`, 0))
    for (let day = 1; day < 7; day += 1) {
      await clock.tick(DAY)
      await visit('rook', async (pigeon) => {
        // Day 3: Dan is removed, before anyone writes that day.
        if (day === 3) {
          const removed = await pigeon.messenger.removeGroupMember(id, ids.get('dan') as string)
          expect(removed.ok).toBe(true)
        }
        await write(`rook, day ${day}`, day)(pigeon)
      })
      // Dan isn't told he's out, and goes on writing: past his cut, it counts nowhere.
      for (const name of ['ann', 'ben', 'dan'])
        await visit(
          name,
          day >= 3 && name === 'dan'
            ? (pigeon) => pigeon.messenger.sendGroup(id, `dan, day ${day}`)
            : write(`${name}, day ${day}`, day),
        )
    }

    // Cat comes back after a week and catches up on everything.
    await clock.tick(DAY)
    let cat = await visit('cat')
    for (let round = 0; round < 2 && texts(cat).length < written.length; round += 1) {
      // Whoever hadn't Cat's key yet mails her once they next open.
      for (const name of ['rook', 'ann', 'ben']) await visit(name)
      cat = await visit('cat')
    }
    expect(cat?.status).toBe('open')
    expect(texts(cat).sort()).toEqual(written.map((one) => one.text).sort())

    // Dan holds nothing written after he was removed.
    const dan = await visit('dan')
    for (const { text, day } of written) if (day >= 3) expect(texts(dan)).not.toContain(text)
    expect(texts(dan)).toContain('rook, day 2')
    expect(texts(dan)).toContain('ann, day 2')

    // Rook hears Cat's receipts: she has what Rook wrote while she was away.
    const rook = await visit('rook', async (pigeon) => {
      const view = pigeon.messenger.group(id)
      const entry = view?.log.entries.find((one) => one.text === 'rook, day 5')
      if (entry === undefined) throw new Error('no entry')
      const delivery = pigeon.messenger.groupDelivery(id, entry)
      expect(delivery?.has).toContain(ids.get('cat'))
      expect(delivery?.notMailed).toEqual([])
    })
    expect(rook?.members.map((member) => member.id)).not.toContain(ids.get('dan'))
  }, 120_000)
})

describe('a group letter in', () => {
  /** The owner's engine, holding a group with Ann and Ben in it, and their logs as it knows them. */
  async function owner() {
    const rook = fakeSigner('rook')
    const logs = new Map<PeerId, DeviceLog>()
    for (const name of ['rook', 'ann', 'ben'])
      logs.set(fakeSigner(name).id, emptyDeviceLog(fakeSigner(name).id))
    let made = 0
    const engine = await createGroupSpaces({
      crypto: fakeCrypto,
      signer: rook,
      self: rook.id,
      store: createMemoryStore(),
      now: () => NOON,
      random: (length) => new Uint8Array(length).fill(++made % 251),
      ownLog: () => logs.get(rook.id) as DeviceLog,
      isWriter: () => true,
      friendLog: (id) => logs.get(id),
      isFriend: (id) => id !== rook.id && logs.has(id),
      nameOf: () => 'Friend',
      handle: () => 'Rook',
      sealing: () => undefined,
      lighthouses: () => [],
      writerName: () => 'First device',
      mail: async (letter) => letter.devices,
      stopped: () => false,
    })
    const ann = fakeSigner('ann').id
    const ben = fakeSigner('ben').id
    const opened = await engine.create('Book Club', [ann, ben])
    if (!opened.ok) throw new Error(opened.error)
    const letter = (
      sender: PeerId,
      from: PeerId,
      head = deviceLogHead(logs.get(sender) as DeviceLog),
    ): Letter => ({
      kind: 'letter',
      sender,
      to: rook.id,
      date: '2026-11-24',
      id: 'AAAAAAAAAAAAAAAA',
      head,
      from,
      at: NOON,
      body: { log: `space:${opened.value}`, entries: [], list: { epoch: 0, seq: 1 } },
    })
    return { engine, id: opened.value, logs, ann, ben, letter }
  }

  it('is left untaken while it names a newer device log of its sender than the one held', async () => {
    const { engine, id, logs, ann, letter } = await owner()
    const phone = fakeSigner('ann phone')
    const linked = await appendDeviceEntry(
      fakeCrypto,
      logs.get(ann) as DeviceLog,
      fakeSigner('ann'),
      { kind: 'add', device: phone.id, name: 'Phone' },
      NOON,
    )
    if (!linked.ok) throw new Error(linked.error)
    // Ann's phone writes under her new log, which the owner doesn't hold yet.
    const ahead = letter(ann, phone.id, deviceLogHead(linked.log))
    expect(engine.checkLetter(id, ahead)).toBe('wait')
    // Its device isn't on the log held either: nothing to take until the newer log comes.
    logs.set(ann, linked.log)
    await engine.logChanged(linked.log)
    expect(deviceState(engine.held(id)?.logs.get(ann) as DeviceLog).active.has(phone.id)).toBe(true)
    expect(engine.checkLetter(id, ahead)).toBe('take')
  })

  it("counts only from a device active on its sender's list, and never one of yours", async () => {
    const { engine, id, ann, ben, letter } = await owner()
    expect(engine.checkLetter(id, letter(ann, ann))).toBe('take')
    // Ben's letter signed by Ann's identity key, or from a device on nobody's list.
    expect(engine.checkLetter(id, letter(ben, ann))).toBe('forged')
    expect(engine.checkLetter(id, letter(ben, fakeSigner('mallory').id))).toBe('forged')
    expect(engine.checkLetter(id, letter(fakeSigner('rook').id, fakeSigner('rook').id))).toBe(
      'forged',
    )
    expect(engine.checkLetter('AAAAAAAAAAAAAAAAAAAAAAAAAA', letter(ann, ann))).toBe('wait')
  })

  it('is receipted to a member still in the group, and a departed one only for their leave', async () => {
    const { engine, id, ann } = await owner()
    expect(engine.recipientOf(id, ann, false)?.devices).toEqual([ann])
    expect((await engine.remove(id, ann)).ok).toBe(true)
    expect(engine.recipientOf(id, ann, false)).toBeUndefined()
    expect(engine.recipientOf(id, ann)?.devices).toEqual([ann])
  })

  it('waits on a letter under a list, or from a sender, the chain held here has no add for yet', async () => {
    const { engine, id, logs, ann, letter } = await owner()
    const head = engine.listHead(id) as { epoch: number; seq: number }
    const under = (one: Letter, list: { epoch: number; seq: number }): Letter => ({
      ...one,
      body: { ...(one.body as object), list },
    })
    // Ann writes under a list one past the chain held here: an add this device hasn't taken.
    const ahead = under(letter(ann, ann), { epoch: head.epoch, seq: head.seq + 1 })
    expect(engine.checkLetter(id, ahead)).toBe('wait')
    // Sam writes as soon as he's added, before the add reaches this device.
    const sam = fakeSigner('sam').id
    logs.set(sam, emptyDeviceLog(sam))
    const fromSam = under(letter(sam, sam), { epoch: head.epoch, seq: head.seq + 1 })
    expect(engine.checkLetter(id, fromSam)).toBe('wait')
    // The add comes: both count.
    expect((await engine.add(id, sam)).ok).toBe(true)
    expect(engine.listHead(id)).toEqual({ epoch: head.epoch, seq: head.seq + 1 })
    expect(engine.checkLetter(id, fromSam)).toBe('take')
    expect(engine.checkLetter(id, ahead)).toBe('take')
  })
})

describe('a group chat on your own devices', () => {
  it('goes between them in mail:sync pages, with its read mark, as a pair chat does', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    const ann = await messenger(network, 'ann', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    await ann.messenger.setProfile({ handle: 'Ann', status: 'online', message: '' })
    await befriend(laptop, ann)
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    const made = await laptop.messenger.createGroup('Walks', [ann.messenger.self])
    if (!made.ok) throw new Error(made.error)
    const id = made.value
    for (let round = 0; round < 3; round += 1)
      for (const one of [laptop, phone, ann]) {
        await clock.tick(6000)
        await one.messenger.checkMail()
        await flush(400)
      }
    expect(phone.messenger.group(id)?.status).toBe('open')
    for (const one of [laptop, phone, ann]) await away(one)

    /** Opens alone, looks for mail, does `act`, waits for what it sends, and closes. */
    const visit = async (name: string, store: Store, act?: (pigeon: Pigeon) => Promise<void>) => {
      const pigeon = await messenger(createMemoryNetwork(), name, { clock, lighthouse, store })
      for (let round = 0; round < 3; round += 1) {
        await clock.tick(6000)
        await pigeon.messenger.checkMail()
        await flush(400)
      }
      await act?.(pigeon)
      for (let round = 0; round < 3; round += 1) {
        await clock.tick(31_000)
        await flush(400)
        await pigeon.messenger.checkMail()
        await flush(400)
      }
      const seen = pigeon.messenger.group(id)
      await away(pigeon)
      return seen
    }
    await visit('ann', ann.store, (pigeon) => pigeon.messenger.sendGroup(id, 'Walk at nine?'))
    // The laptop reads Ann's message and answers; the phone hears both from it.
    await visit('rook', laptop.store, async (pigeon) => {
      expect(texts(pigeon.messenger.group(id))).toEqual(['Walk at nine?'])
      pigeon.messenger.markGroupRead(id)
      await flush(400)
      await pigeon.messenger.sendGroup(id, 'Yes, see you there')
    })
    const onPhone = await visit('rook-phone', phone.store)
    expect(texts(onPhone)).toEqual(['Walk at nine?', 'Yes, see you there'])
    expect(onPhone?.unread).toBe(0)
  }, 60_000)
})
