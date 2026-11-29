// Who a group device belongs to, on one owner device (#309, ADR-0067): a member who lists another
// member's device, or their identity key, on their own log, and takes it off again dated 0, gets
// neither its room peer nor its chat entries, and hides none of them, whichever log came first.
// And a leave tomb for an incarnation the chain never added asks the writer for no new secret, and
// a queued group letter sealed again goes to no device off a list since, nor a member out since.
import {
  appendDeviceEntry,
  base32Encode,
  type DeviceLog,
  deviceLogHead,
  emptyDeviceLog,
  type Json,
  type LogEntry,
  type PeerId,
  type SealingKey,
  type Signer,
  signSpaceTomb,
} from '@pigeon/core'
import { fakeCrypto, fakeSealCrypto, fakeSigner, flush } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import { fakeClock, NOON } from '../testing/messengers.ts'
import type { Devices } from './devices.ts'
import { authorOf, createGroupSpaces, type GroupLetter } from './group-spaces.ts'
import { createMailbox, type Source } from './mailbox.ts'
import { createRecipients } from './recipients.ts'
import type { GroupSpace, Spaces } from './spaces.ts'

const crypto = fakeCrypto

/** A mailbox for `owner` that only works out push tags: it never reaches a Lighthouse. */
const tagMailbox = (owner: Signer) =>
  createMailbox({
    crypto,
    seal: fakeSealCrypto(),
    sealer: fakeSealCrypto().sealer('owner'),
    signer: owner,
    self: owner.id,
    store: createMemoryStore(),
    now: () => NOON,
    random: (length) => new Uint8Array(length),
    client: () => {
      throw new Error('no Lighthouse')
    },
    head: () => ({ epoch: 0, seq: 0 }),
    stopped: () => false,
  })

async function withDevices(
  signer: Signer,
  changes: readonly { kind: 'add' | 'remove'; device: PeerId; at: number }[],
): Promise<DeviceLog> {
  let log = emptyDeviceLog(signer.id)
  for (const change of changes) {
    const next = await appendDeviceEntry(
      crypto,
      log,
      signer,
      { kind: change.kind, device: change.device, ...(change.kind === 'add' ? { name: 'x' } : {}) },
      change.at,
    )
    if (!next.ok) throw new Error(next.error)
    log = next.log
  }
  return log
}

/** The owner's writer, with friends `logs`, added in that order; its session's parts, once open. */
async function ownerWith(logs: readonly DeviceLog[]) {
  const clock = fakeClock(NOON)
  const owner = fakeSigner('owner')
  const ownLog = emptyDeviceLog(owner.id)
  const friends = new Map(logs.map((log) => [log.identity, log]))
  const mailed: GroupLetter[] = []
  let started: GroupSpace | undefined
  const spaces = {
    members: () => [],
    has: (key: string) => started?.key === key,
    start: async (space: GroupSpace) => {
      started = space
    },
    stop: async () => {
      started = undefined
    },
    recheck: () => undefined,
    sync: async () => undefined,
    announceSpace: () => undefined,
  } as unknown as Spaces
  let made = 0
  const engine = await createGroupSpaces({
    crypto,
    signer: owner,
    self: owner.id,
    store: createMemoryStore(),
    now: clock.now,
    random: (length) => {
      made += 1
      return new Uint8Array(length).fill(made % 251)
    },
    ownLog: () => ownLog,
    isWriter: () => true,
    friendLog: (id) => friends.get(id),
    isFriend: (id) => friends.has(id),
    nameOf: (id) => (id === logs[0]?.identity ? 'Mal' : 'Vic'),
    handle: () => 'Owner',
    sealing: () => undefined,
    lighthouses: () => [],
    writerName: () => 'First device',
    mail: async (letter) => {
      mailed.push(letter)
      return letter.devices
    },
    spaces,
    stopped: () => false,
  })
  const created = await engine.create(
    'Book Club',
    logs.map((log) => log.identity),
  )
  if (!created.ok) throw new Error(created.error)
  await engine.connect()
  await flush(100)
  const parts = () => {
    if (started === undefined) throw new Error('no session')
    return started.parts
  }
  return { engine, id: created.value, parts, mailed, clock, owner, friends }
}

const entry = (author: PeerId, seq: number, at: number): LogEntry =>
  ({ author, seq, at, text: 'hi', sig: `${author}-${seq}` }) as unknown as LogEntry

describe('who a group device belongs to', () => {
  it("gives a member another's device neither as a peer nor as an author, nor hides it", async () => {
    const mal = fakeSigner('mal')
    const vic = fakeSigner('vic')
    const phone = fakeSigner('vic phone')
    const vicLog = await withDevices(vic, [{ kind: 'add', device: phone.id, at: NOON }])
    // Mal lists Vic's phone and Vic's own key, then takes the phone off, dated 0.
    const malLog = await withDevices(mal, [
      { kind: 'add', device: phone.id, at: NOON },
      { kind: 'add', device: vic.id, at: NOON },
      { kind: 'remove', device: phone.id, at: 0 },
    ])
    // Mal's log first, then Vic's; and the other way round: the same answers.
    for (const order of [
      [malLog, vicLog],
      [vicLog, malLog],
    ]) {
      const { engine, id, parts } = await ownerWith(order)
      expect(parts().accepts(phone.id)).toEqual({ member: vic.id, self: false })
      expect(parts().accepts(vic.id)).toEqual({ member: vic.id, self: false })
      expect(parts().accepts(mal.id)).toEqual({ member: mal.id, self: false })
      const counts = parts().authors() as (entry: LogEntry) => boolean
      expect(counts(entry(phone.id, 1, NOON + 1))).toBe(true)
      expect(counts(entry(vic.id, 1, NOON + 1))).toBe(true)
      const view = engine.group(id)
      if (view === undefined) throw new Error('no view')
      expect(authorOf(view, phone.id)?.id).toBe(vic.id)
      expect(authorOf(view, vic.id)?.id).toBe(vic.id)
      const malShown = view.members.find((member) => member.id === mal.id)
      expect(malShown?.devices).not.toContain(vic.id)
    }
  })

  it('gives a device both list, while active on both, to the one added first', async () => {
    const mal = fakeSigner('mal')
    const vic = fakeSigner('vic')
    const phone = fakeSigner('shared phone')
    const vicLog = await withDevices(vic, [{ kind: 'add', device: phone.id, at: NOON }])
    const malLog = await withDevices(mal, [{ kind: 'add', device: phone.id, at: NOON }])
    // Vic is added first both times; the log that arrives first doesn't matter.
    const first = await ownerWith([vicLog, malLog])
    expect(first.parts().accepts(phone.id)?.member).toBe(vic.id)
    const view = first.engine.group(first.id)
    if (view === undefined) throw new Error('no view')
    expect(authorOf(view, phone.id)?.id).toBe(vic.id)
  })

  it('makes no new secret for a leave tomb of an incarnation the chain never added', async () => {
    const mal = fakeSigner('mal')
    const malLog = await withDevices(mal, [])
    const { engine, id, mailed, clock } = await ownerWith([malLog])
    const held = engine.held(id)
    if (held === undefined) throw new Error('not held')
    const welcome = mailed.find((letter) => letter.member === mal.id)
    if (welcome === undefined) throw new Error('no welcome')
    const { secret: _, ...body } = welcome.body as Record<string, Json>
    const letterOf = async (inc: string) => {
      const tomb = await signSpaceTomb(
        mal,
        held.space,
        { member: mal.id, inc, by: mal.id, upto: {} },
        clock.now(),
      )
      if (tomb === undefined) throw new Error('no tomb')
      return {
        sender: mal.id,
        from: mal.id,
        head: deviceLogHead(malLog),
        body: { ...body, tombs: [tomb as unknown as Json], pad: '' },
      }
    }
    // Made-up incarnations: they end nobody, and the chain keeps its budget.
    const madeUp = [200, 201, 202].map((n) => base32Encode(new Uint8Array(16).fill(n)))
    for (const inc of madeUp) await engine.take([await letterOf(inc)])
    expect(engine.group(id)?.gen).toBe(0)
    expect(engine.group(id)?.members.map((member) => member.id)).toContain(mal.id)
    // Mal's own: Mal is out, and the writer makes a new secret.
    const added = held.space.entries.find((one) => one.kind === 'add' && one.member === mal.id)
    if (added?.kind !== 'add') throw new Error('no add')
    await engine.take([await letterOf(added.inc)])
    expect(engine.group(id)?.members.map((member) => member.id)).not.toContain(mal.id)
    expect(engine.group(id)?.gen).toBe(1)
  })
})

describe('a group in the worker’s table (#314)', () => {
  it('lists only active devices, each named for its first valid claimant', async () => {
    const mal = fakeSigner('mal')
    const vic = fakeSigner('vic')
    const phone = fakeSigner('vic phone')
    const laptop = fakeSigner('vic old laptop')
    const vicLog = await withDevices(vic, [
      { kind: 'add', device: phone.id, at: NOON },
      { kind: 'add', device: laptop.id, at: NOON },
      { kind: 'remove', device: laptop.id, at: NOON + 1 },
    ])
    // Mal, added first, lists Vic's phone and Vic's own key, then takes the phone off, dated 0.
    const malLog = await withDevices(mal, [
      { kind: 'add', device: phone.id, at: NOON },
      { kind: 'add', device: vic.id, at: NOON },
      { kind: 'remove', device: phone.id, at: 0 },
    ])
    const { engine, id } = await ownerWith([malLog, vicLog])
    const [space, ...others] = engine.pushSpaces()
    expect(others).toEqual([])
    expect(space?.id).toBe(`space:${id}`)
    expect(space?.name).toBe('Book Club')
    // Vic's removed laptop rings as no one, and Mal's claims name nothing of Vic's.
    expect(space?.writers).toEqual({ [phone.id]: 'Vic', [vic.id]: 'Vic', [mal.id]: 'Mal' })
    expect(space?.devices).toEqual([phone.id, vic.id, mal.id].sort())
    expect(space?.devices).not.toContain(laptop.id)
  })

  it('names every group’s current gen first, then its floor, then older gens newest first', async () => {
    const mal = fakeSigner('mal')
    const { engine, id } = await ownerWith([await withDevices(mal, [])])
    const second = await engine.create('Chess', [mal.id])
    if (!second.ok) throw new Error(second.error)
    for (let n = 0; n < 2; n += 1) {
      expect(await engine.rekey(id)).toBe(true)
      expect(await engine.rekey(second.value)).toBe(true)
    }
    // This device holds gen 2 and is the owner's only one: gen 2 is its sealing gen too. Gen 0
    // is the floor, what a sender who never heard from it still uses.
    expect(engine.ringingSources().map((source) => [source.space, source.gen])).toEqual([
      [id, 2],
      [second.value, 2],
      [id, 0],
      [second.value, 0],
      [id, 1],
      [second.value, 1],
    ])
  })

  it('names every open group’s current gen under the 512-print cap', async () => {
    const mal = fakeSigner('mal')
    const { engine, id, owner } = await ownerWith([await withDevices(mal, [])])
    const ids = [id]
    for (const name of ['Chess', 'Hiking']) {
      const made = await engine.create(name, [mal.id])
      if (!made.ok) throw new Error(made.error)
      ids.push(made.value)
    }
    // Eight gens each, all taken in the last 30 days, so all fetched.
    for (const group of ids)
      for (let n = 0; n < 7; n += 1) expect(await engine.rekey(group)).toBe(true)
    expect(engine.ringingSources()).toHaveLength(24)
    const mailbox = tagMailbox(owner)
    const friends: Source[] = Array.from({ length: 12 }, (_, n) => ({
      sender: fakeSigner(`friend-${n}`).id,
      secret: base32Encode(new Uint8Array(32).fill(200 + n)),
      kinds: ['letter'],
    }))
    const groupSources = engine
      .ringingSources()
      .map((source): Source => ({ sender: undefined, secret: source.secret, kinds: ['letter'] }))
    // 12 friends and 24 group gens, 16 days each: past 512, so older gens drop.
    const prints = new Set(await mailbox.tagsAhead([...friends, ...groupSources], NOON))
    expect(prints.size).toBe(512)
    for (const group of ids) {
      const newest = engine.held(group)?.secrets.get(7)
      if (newest === undefined) throw new Error('no gen 7')
      const current = await mailbox.tagsAhead(
        [{ sender: undefined, secret: base32Encode(newest), kinds: ['letter'] }],
        NOON,
      )
      expect(current.every((print) => prints.has(print))).toBe(true)
    }
  })

  it('drops a closed group’s tags from the push registration, but still fetches it', async () => {
    const mal = fakeSigner('mal')
    const { engine, id, owner } = await ownerWith([await withDevices(mal, [])])
    const mailbox = tagMailbox(owner)
    const ringing = () =>
      engine
        .ringingSources()
        .map((source): Source => ({ sender: undefined, secret: source.secret, kinds: ['letter'] }))
    const before = await mailbox.ringingKey(ringing())
    expect(engine.ringingSources().map((source) => source.space)).toEqual([id])
    expect((await engine.leave(id)).ok).toBe(true)
    expect(engine.group(id)?.status).toBe('closed')
    expect(engine.ringingSources()).toEqual([])
    expect(await mailbox.ringingKey(ringing())).not.toBe(before)
    expect(await mailbox.tagsAhead(ringing(), NOON)).toEqual([])
    expect(engine.sources().map((source) => source.space)).toEqual([id])
  })
})

describe('a queued group letter, sealed again', () => {
  it('goes to no device taken off a list since, nor to a member out since', async () => {
    const vic = fakeSigner('vic')
    const phone = fakeSigner('vic phone')
    const ann = fakeSigner('ann')
    const vicLog = await withDevices(vic, [{ kind: 'add', device: phone.id, at: NOON }])
    const annLog = await withDevices(ann, [])
    const { engine, id, owner, friends } = await ownerWith([annLog, vicLog])
    const ownPhone = fakeSigner('owner phone')
    const ownOld = fakeSigner('owner old laptop')
    const { listNow } = createRecipients({
      self: owner.id,
      device: owner.id,
      devices: { isOwnOther: (device: PeerId) => device === ownPhone.id } as unknown as Devices,
      mailBook: async () => {
        throw new Error('no mail book for a group letter')
      },
      theirDevices: () => [],
      isFriend: () => true,
      mayReach: () => true,
      lighthouses: () => [],
      official: [],
      groupResend: (space, member, secret) => engine.resendTo(space, member, secret),
    })
    const queued = (member: PeerId, devices: readonly PeerId[]) => ({
      kind: 'space' as const,
      to: {
        identity: member,
        secret: 'pair',
        keys: devices.map((device) => ({ device }) as unknown as SealingKey),
        lighthouses: [],
      },
      body: { space: id, secret: { gen: 0, secret: 'x' } } as Json,
    })
    const to = async (member: PeerId, devices: readonly PeerId[]) =>
      (await listNow(queued(member, devices)))?.keys.map((key) => key.device)

    expect(await to(vic.id, [vic.id, phone.id])).toEqual([vic.id, phone.id])
    // Vic takes his phone off his list: a resend is sealed to it no more.
    const off = await appendDeviceEntry(
      crypto,
      vicLog,
      vic,
      { kind: 'remove', device: phone.id },
      NOON + 1,
    )
    if (!off.ok) throw new Error(off.error)
    friends.set(vic.id, off.log)
    await engine.logChanged(off.log)
    expect(await to(vic.id, [vic.id, phone.id])).toEqual([vic.id])
    // Never a device it wasn't sealed to: Ann's letter to her first device stays to it alone.
    expect(await to(ann.id, [ann.id])).toEqual([ann.id])
    // Ann is taken out: her queued letter, the secret in it, goes nowhere.
    expect((await engine.remove(id, ann.id)).ok).toBe(true)
    expect(await to(ann.id, [ann.id])).toEqual([])
    // Your own: only your other devices still on your list.
    expect(await to(owner.id, [ownPhone.id, ownOld.id])).toEqual([ownPhone.id])
  })
})
