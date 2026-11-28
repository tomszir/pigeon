// Friends, petnames, mutes, blocks and the relay setting kept in step on your devices: changed on
// one, they show on the others, whether the two meet in the self room or only through the self
// mailbox.
import {
  appendDeviceEntry,
  decodeInvite,
  emptyDeviceLog,
  emptyLog,
  oldIncarnation,
  readOp,
  type SharedEntry,
} from '@pigeon/core'
import { createMemoryNetwork, fakeCrypto, fakeSigner, flush } from '@pigeon/core/testing'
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
  pairWith,
  testLighthouse,
} from '../testing/messengers.ts'
import { createDataSync } from './data-sync.ts'
import { MUTED_FOREVER } from './friends.ts'
import { LETTER_WAIT_MS } from './letters.ts'
import { CHAT_LETTERS_PER_DAY, CHAT_WAIT_MS, loadSharedLog, SYNC_WAIT_MS } from './shared-log.ts'

type Side = Awaited<ReturnType<typeof messenger>>

/** Rook's laptop, friends with Mika, and his phone linked after: all three at one Lighthouse. */
async function rookWithMika() {
  const network = createMemoryNetwork()
  const clock = fakeClock(NOON)
  const lighthouse = testLighthouse(clock)
  const laptop = await messenger(network, 'rook', { clock, lighthouse })
  const mika = await messenger(network, 'mika', { clock, lighthouse })
  await pairWith(laptop, mika)
  const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
  await flush(400)
  /** The phone, opened again where it can't meet the laptop: only its mailbox has the news. */
  const phoneApart = async () => {
    await clock.tick(SYNC_WAIT_MS)
    await flush(800)
    const back = await messenger(createMemoryNetwork(), 'rook-phone', {
      clock,
      lighthouse,
      store: phone.store,
    })
    await flush(400)
    await back.messenger.checkMail()
    await flush(800)
    return back
  }
  return { network, clock, lighthouse, laptop, mika, phone, phoneApart }
}

const mikaOn = (side: Side) => side.messenger.friends()[0]

describe('your data on all your devices', () => {
  it('shows a petname and a mute set on the laptop on the phone in the self room', async () => {
    const { laptop, phone, mika } = await rookWithMika()
    const id = mika.messenger.self
    expect(mikaOn(phone)?.id).toBe(id)
    await laptop.messenger.rename(id, 'Mika the Elder')
    await laptop.messenger.mute(id, MUTED_FOREVER)
    await flush(800)
    expect(mikaOn(phone)?.name).toBe('Mika the Elder')
    expect(phone.messenger.muted(id)).toBe(true)
    // And back, from the phone.
    await phone.messenger.rename(id, '')
    await phone.messenger.mute(id, undefined)
    await flush(800)
    expect(mikaOn(laptop)?.name).toBe('Mika')
    expect(laptop.messenger.muted(id)).toBe(false)
  })

  it('unfriends everywhere: the phone that was away hears it by mail and deletes the chat', async () => {
    const { laptop, phone, mika, phoneApart } = await rookWithMika()
    const id = mika.messenger.self
    await away(phone)
    await laptop.messenger.remove(id, { block: false })
    await flush(400)
    expect(laptop.messenger.friends()).toEqual([])
    const back = await phoneApart()
    expect(back.messenger.friends()).toEqual([])
    expect(await phone.store.get(`log:${id}`)).toBeUndefined()
    // The tombstone is kept, so nothing brings Mika back.
    const entries = (await phone.store.get('shared-log')) as SharedEntry[]
    expect(entries.some((entry) => readOp(entry)?.kind === 'tomb')).toBe(true)
  })

  it('blocks everywhere, and unblocks', async () => {
    const { laptop, phone, mika } = await rookWithMika()
    const id = mika.messenger.self
    await phone.messenger.remove(id, { block: true })
    await flush(800)
    expect(laptop.messenger.friends()).toEqual([])
    expect(only(laptop.messenger.blocked())).toMatchObject({ id, handle: 'Mika' })
    await laptop.messenger.unblock(id)
    await flush(800)
    expect(phone.messenger.blocked()).toEqual([])
  })

  it('sets Always Go Through the Relay on every device, newest change winning', async () => {
    const { laptop, phone, phoneApart } = await rookWithMika()
    await away(phone)
    await laptop.messenger.setRelayOnly(true)
    await flush(400)
    const back = await phoneApart()
    expect(back.messenger.settings().relayOnly).toBe(true)
  })

  it('writes a friendship that begins here', async () => {
    const { laptop } = await rookWithMika()
    const adds = ((await laptop.store.get('shared-log')) as SharedEntry[]).filter(
      (entry) => readOp(entry)?.kind === 'add',
    )
    expect(adds).toHaveLength(1)
  })

  it('applies what the log already holds when it starts', async () => {
    const { clock, laptop, phone, mika } = await rookWithMika()
    const id = mika.messenger.self
    await away(phone)
    await laptop.messenger.remove(id, { block: false })
    await flush(400)
    // The tomb was stored on the phone, but it closed before applying it.
    await phone.store.set('shared-log', await laptop.store.get('shared-log'))
    const back = await messenger(createMemoryNetwork(), 'rook-phone', {
      clock,
      store: phone.store,
    })
    await flush(400)
    expect(back.messenger.friends()).toEqual([])
  })
})

describe('two friendships with one friend', () => {
  it('ends neither just because this device paired one of them', async () => {
    const laptop = fakeSigner('race:laptop')
    const phone = fakeSigner('race:phone')
    const mika = fakeSigner('race:mika').id
    const added = await appendDeviceEntry(
      fakeCrypto,
      emptyDeviceLog(laptop.id),
      laptop,
      { kind: 'add', device: phone.id, name: 'Phone' },
      1,
    )
    if (!added.ok) throw new Error('add')
    const devices = { own: () => added.log, status: () => 'active' }
    const keeper = (signer: typeof laptop) =>
      loadSharedLog({
        ...{ crypto: fakeCrypto, signer, store: createMemoryStore(), clock: fakeClock(NOON) },
        ...{ self: laptop.id, devices, stopped: () => false, recipient: async () => undefined },
      })
    const [mine, theirs] = await Promise.all([keeper(laptop), keeper(phone)])
    // The phone paired with Mika again first; its friendship reached this device.
    const incPhone = 'aaaaaaaaaaaaaaaaaaaaaaaaaa'
    await theirs.write([{ kind: 'add', friend: mika, inc: incPhone }])
    await mine.selfRoom.take(phone.id, theirs.log().entries as never)
    const sync = createDataSync({
      ...{ random: () => new Uint8Array(16).fill(9), shared: mine },
      ...{ friends: () => [], friend: () => undefined, setState: (() => undefined) as never },
      ...{ saveFriends: async () => undefined, blocked: () => [], block: async () => undefined },
      ...{ unblock: async () => undefined, rename: async () => undefined },
      ...{ mute: async () => undefined, removeFriend: async () => undefined },
      ...{ relayOnly: () => false, setRelayOnly: async () => undefined },
    })
    await sync.began(mika, sync.newInc(), 'Mika')
    // Mika may have paired with the phone after: nothing ends until she's seen in one.
    expect(mine.log().entries.filter((entry) => readOp(entry)?.kind === 'tomb')).toEqual([])
    expect(mine.view().friendships.size).toBe(2)
  })
})

describe('a removal', () => {
  it('is signed later than every entry the removed device delivered, which keeps counting', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    // The phone's clock runs two hours ahead.
    const ahead = fakeClock(NOON + 2 * 60 * 60 * 1000)
    const { device: rookPhone } = await linkDevice(network, laptop, 'rook-phone', ahead, lighthouse)
    await flush(400)
    await rookPhone.messenger.setRelayOnly(true)
    await flush(1600)
    expect(laptop.messenger.settings().relayOnly).toBe(true)
    const stamped = ((await laptop.store.get('shared-log')) as SharedEntry[]).find(
      (entry) => entry.device === rookPhone.messenger.device,
    )?.stamp
    expect(stamped).toBeGreaterThan(clock.now())
    await laptop.messenger.removeDevice(rookPhone.messenger.device)
    await flush(800)
    const log = (await laptop.store.get('deviceLog')) as { entries: { kind: string; at: number }[] }
    expect(log.entries.findLast((entry) => entry.kind === 'remove')?.at).toBe((stamped ?? 0) + 1)
    // What the phone delivered before its removal still counts.
    expect(laptop.messenger.settings().relayOnly).toBe(true)
  })
})

/** Both sides' mail, `rounds` times over, with the waits a letter takes: nothing meets live. */
async function byMail(sides: readonly Side[], clock: ReturnType<typeof fakeClock>, rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    await clock.tick(SYNC_WAIT_MS)
    await flush(800)
    for (const side of sides) {
      await side.messenger.checkMail()
      await flush(800)
    }
  }
}

/** Forgets what the shared log made of `side`'s friends, as a Pigeon from before it kept them. */
async function asBeforeTheLog(side: Side) {
  const friends = (await side.store.get('friends')) as Record<string, unknown>[]
  await side.store.set(
    'friends',
    friends.map(({ inc: _inc, ...rest }) => rest),
  )
  for (const key of ['shared-log', 'shared-known', 'shared-holds', 'sync-owed'])
    await side.store.delete(key)
}

describe('friends made on another device', () => {
  it('reach a phone that hears only by mail, which then writes to them', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    await flush(400)
    await away(phone)
    // Mika becomes a friend on the laptop while the phone is away.
    const mika = await messenger(network, 'mika', { clock, lighthouse })
    await pairWith(laptop, mika)
    const id = mika.messenger.self
    const back = await messenger(createMemoryNetwork(), 'rook-phone', {
      clock,
      lighthouse,
      store: phone.store,
    })
    await flush(400)
    await byMail([back, laptop], clock)
    const there = back.messenger.friend(id)
    expect(there?.handle).toBe('Mika')
    expect(there?.inc).toBe(laptop.messenger.friend(id)?.inc)
    expect(there?.secret).toBe(laptop.messenger.friend(id)?.secret)
    // It keeps what the letter that brought it had heard of: no removals.
    expect(there?.knows).toEqual({ secret: there?.secret, removed: [] })
    // Mika never meets the phone: what it writes reaches her by mail.
    await back.messenger.send(id, 'from the phone')
    await clock.tick(LETTER_WAIT_MS)
    await flush(800)
    await mika.messenger.checkMail()
    await flush(800)
    const rook = mika.messenger.friend(laptop.messenger.self)
    expect(rook?.log.entries.map((entry) => entry.text)).toContain('from the phone')
  })

  it('reach a phone that meets the laptop in the self room, sealed in the self mailbox', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    await flush(400)
    const mika = await messenger(network, 'mika', { clock, lighthouse })
    await pairWith(laptop, mika)
    const id = mika.messenger.self
    // The add reaches the phone in the self room; the card only by mail.
    await flush(800)
    expect(phone.messenger.friend(id)).toBeUndefined()
    await byMail([phone, laptop], clock)
    expect(phone.messenger.friend(id)?.secret).toBe(laptop.messenger.friend(id)?.secret)
  })

  it('names a friendship from before the shared log from the friend, and writes its add', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const rook = await messenger(network, 'rook', { clock })
    const mika = await messenger(network, 'mika', { clock })
    await pairWith(rook, mika)
    const id = mika.messenger.self
    await rook.messenger.close()
    await flush()
    await asBeforeTheLog(rook)
    const again = await messenger(network, 'rook', { clock, store: rook.store })
    await flush(400)
    const inc = await oldIncarnation(fakeCrypto, id)
    expect(again.messenger.friend(id)?.inc).toBe(inc)
    const adds = ((await again.store.get('shared-log')) as SharedEntry[])
      .map(readOp)
      .filter((op) => op?.kind === 'add')
    expect(adds).toEqual([{ kind: 'add', friend: id, inc, name: 'Mika' }])
  })

  it('writes the add at a later start when the first one was never kept (#287)', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const rook = await messenger(network, 'rook', { clock })
    const mika = await messenger(network, 'mika', { clock })
    await pairWith(rook, mika)
    const id = mika.messenger.self
    await rook.messenger.close()
    await flush()
    // Named already, as a device that read as removed at its first start left it: no add kept.
    const inc = await oldIncarnation(fakeCrypto, id)
    await asBeforeTheLog(rook)
    const friends = (await rook.store.get('friends')) as Record<string, unknown>[]
    await rook.store.set(
      'friends',
      friends.map((record) => ({ ...record, inc })),
    )
    const again = await messenger(network, 'rook', { clock, store: rook.store })
    await flush(400)
    const adds = ((await again.store.get('shared-log')) as SharedEntry[])
      .map(readOp)
      .filter((op) => op?.kind === 'add')
    expect(adds).toEqual([{ kind: 'add', friend: id, inc, name: 'Mika' }])
  })

  it('shows friends each device made before the shared log on the other', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    await flush(400)
    // Mika on the laptop, Sam on the phone, each while the other was away.
    await away(phone)
    const mika = await messenger(network, 'mika', { clock, lighthouse })
    await pairWith(laptop, mika)
    await away(laptop)
    const phoneNet = createMemoryNetwork()
    const phoneAgain = await messenger(phoneNet, 'rook-phone', {
      clock,
      lighthouse,
      store: phone.store,
    })
    const sam = await messenger(phoneNet, 'sam', { clock, lighthouse })
    await pairWith(phoneAgain, sam)
    await away(phoneAgain)
    await away(sam)
    // Both kept them as a Pigeon from before the shared log did.
    await asBeforeTheLog(laptop)
    await asBeforeTheLog(phoneAgain)
    const pc = await messenger(createMemoryNetwork(), 'rook', {
      clock,
      lighthouse,
      store: laptop.store,
    })
    const ph = await messenger(createMemoryNetwork(), 'rook-phone', {
      clock,
      lighthouse,
      store: phone.store,
    })
    await flush(400)
    await byMail([pc, ph], clock, 4)
    // pairWith calls whoever is asked Mika: told apart by id.
    const ids = (side: Side) =>
      side.messenger
        .friends()
        .map((friend) => friend.id)
        .sort()
    const both = [mika.messenger.self, sam.messenger.self].sort()
    expect(ids(pc)).toEqual(both)
    expect(ids(ph)).toEqual(both)
  })
})

describe('chats on all your devices', () => {
  /** The phone, away while the laptop and Mika talk, opened again where only mail reaches it. */
  async function talkWhilePhoneAway(read: boolean) {
    const { clock, lighthouse, laptop, mika, phone } = await rookWithMika()
    const rookId = laptop.messenger.self
    const id = mika.messenger.self
    await away(phone)
    await mika.messenger.send(rookId, 'are you coming?')
    await flush(400)
    await laptop.messenger.send(id, 'on my way')
    await flush(400)
    await mika.messenger.send(rookId, 'great')
    await flush(400)
    if (read) laptop.messenger.markRead(id)
    await clock.tick(CHAT_WAIT_MS)
    await flush(800)
    const back = await messenger(createMemoryNetwork(), 'rook-phone', {
      clock,
      lighthouse,
      store: phone.store,
    })
    await flush(400)
    await back.messenger.checkMail()
    await flush(800)
    return { clock, laptop, mika, back, id }
  }

  it('brings what was said live on the laptop to the phone by mail, read as it was read', async () => {
    const { back, id } = await talkWhilePhoneAway(true)
    const chat = back.messenger.friend(id)
    expect(chat?.log.entries.map((entry) => entry.text)).toEqual([
      'are you coming?',
      'on my way',
      'great',
    ])
    expect(chat?.unread).toBe(0)
  })

  it('leaves unread there what nobody read yet, and reading it on one reads it on the other', async () => {
    const { clock, laptop, back, id } = await talkWhilePhoneAway(false)
    expect(back.messenger.friend(id)?.unread).toBe(2)
    expect(laptop.messenger.friend(id)?.unread).toBe(2)
    back.messenger.markRead(id)
    await clock.tick(CHAT_WAIT_MS)
    await flush(800)
    await laptop.messenger.checkMail()
    await flush(800)
    expect(laptop.messenger.friend(id)?.unread).toBe(0)
  })
})

describe('what you haven’t read', () => {
  it('stays unread across a reload, and reading marks it from their newest message', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const rook = await messenger(network, 'rook', { clock })
    const mika = await messenger(network, 'mika', { clock })
    await pairWith(rook, mika)
    const rookId = rook.messenger.self
    const id = mika.messenger.self
    await mika.messenger.send(rookId, 'one')
    await mika.messenger.send(rookId, 'two')
    await flush(400)
    expect(rook.messenger.friend(id)?.unread).toBe(2)
    await rook.messenger.close()
    await flush()
    const again = await messenger(network, 'rook', { clock, store: rook.store })
    await flush(400)
    expect(again.messenger.friend(id)?.unread).toBe(2)
    await again.messenger.send(id, 'mine, last')
    await flush(400)
    again.messenger.markRead(id)
    const read = again.messenger.friend(id)?.read
    expect(read?.author).toBe(id)
    expect(again.messenger.friend(id)?.unread).toBe(0)
  })
})

describe('letters due only for chats', () => {
  it('go at most so many a day, so chatting never runs past what a Lighthouse takes', async () => {
    const laptop = fakeSigner('cap:laptop')
    const phone = fakeSigner('cap:phone')
    const added = await appendDeviceEntry(
      fakeCrypto,
      emptyDeviceLog(laptop.id),
      laptop,
      { kind: 'add', device: phone.id, name: 'Phone' },
      1,
    )
    if (!added.ok) throw new Error('add')
    const clock = fakeClock(NOON)
    let sent = 0
    let n = 0
    const keeper = await loadSharedLog({
      ...{ crypto: fakeCrypto, signer: laptop, store: createMemoryStore(), clock },
      ...{ self: laptop.id, devices: { own: () => added.log, status: () => 'active' } },
      stopped: () => false,
      mailbox: {
        send: async () => {
          sent += 1
        },
      } as never,
      recipient: async () => ({}) as never,
      chats: {
        // Each look finds the chat read further: news every time.
        held: () => [
          {
            inc: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
            log: emptyLog('pair:cap'),
            read: { lamport: ++n, author: laptop.id, seq: 1 },
          },
        ],
        take: async () => undefined,
      },
    })
    for (let i = 0; i < CHAT_LETTERS_PER_DAY + 20; i++) {
      keeper.chatsChanged()
      await clock.tick(CHAT_WAIT_MS)
      await flush(20)
    }
    expect(sent).toBe(CHAT_LETTERS_PER_DAY)
  })
})

describe('pairing again with a current friend', () => {
  it('is a new friendship, which an unfriend made elsewhere before hearing of it doesn’t end', async () => {
    const { clock, laptop, mika, phone, phoneApart } = await rookWithMika()
    const id = mika.messenger.self
    const before = laptop.messenger.friend(id)?.inc
    await away(phone)
    await laptop.messenger.send(id, 'still here')
    await flush(400)
    // The laptop pairs with Mika again; the phone, away, unfriends her meanwhile.
    await laptop.messenger.newInvite()
    const invite = decodeInvite(laptop.messenger.inviteLink() ?? '')
    if (!invite.ok) throw new Error('bad invite')
    const opened = await mika.messenger.open(invite.value, never)
    if (!opened.ok) throw new Error(opened.error)
    const confirmed = opened.offer.confirm(never)
    await flush()
    expect(await laptop.messenger.approveAsk(only(laptop.messenger.codeAsks()).key)).toBe(true)
    expect(await confirmed).toBe(true)
    await flush(400)
    const after = laptop.messenger.friend(id)?.inc
    expect(after).toBeDefined()
    expect(after).not.toBe(before)
    const back = await phoneApart()
    await back.messenger.remove(id, { block: false })
    await flush(400)
    await byMail([back, laptop], clock, 4)
    // The unfriend ended only the old friendship: the laptop keeps Mika, chat and all.
    expect(laptop.messenger.friend(id)?.inc).toBe(after)
    expect(laptop.messenger.friend(id)?.log.entries.map((entry) => entry.text)).toContain(
      'still here',
    )
  })

  it('brings back no chat from before an unfriend, when you pair with them later', async () => {
    const { clock, laptop, mika, phone, phoneApart } = await rookWithMika()
    const id = mika.messenger.self
    await laptop.messenger.send(id, 'before the unfriend')
    await flush(400)
    await away(phone)
    // Unfriended on the laptop, then paired with again there, while the phone was away.
    await laptop.messenger.remove(id, { block: false })
    await flush(400)
    await mika.messenger.remove(laptop.messenger.self, { block: false })
    await flush(400)
    await laptop.messenger.newInvite()
    const invite = decodeInvite(laptop.messenger.inviteLink() ?? '')
    if (!invite.ok) throw new Error('bad invite')
    const opened = await mika.messenger.open(invite.value, never)
    if (!opened.ok) throw new Error(opened.error)
    const confirmed = opened.offer.confirm(never)
    await flush()
    expect(await laptop.messenger.approveAsk(only(laptop.messenger.codeAsks()).key)).toBe(true)
    expect(await confirmed).toBe(true)
    await flush(400)
    const back = await phoneApart()
    await byMail([back, laptop], clock, 4)
    const chat = back.messenger.friend(id)?.log.entries.map((entry) => entry.text) ?? []
    expect(chat).not.toContain('before the unfriend')
  })
})

describe('a farewell and a friend back by card (#295)', () => {
  /** The phone's removal of Mika, left with its farewell owed and no tomb in the log. */
  async function phoneRemovedMika() {
    const world = await rookWithMika()
    const { clock, lighthouse, phone, mika } = world
    const id = mika.messenger.self
    const inc = phone.messenger.friend(id)?.inc
    if (inc === undefined) throw new Error('no incarnation')
    await away(phone)
    const [friend] = (await phone.store.get('friends')) as { id: string; secret: string }[]
    if (friend === undefined) throw new Error('no friend')
    await phone.store.set('friends', [])
    await phone.store.set('farewells', [{ id, inc, secret: friend.secret }])
    const back = await messenger(world.network, 'rook-phone', {
      clock,
      lighthouse,
      store: phone.store,
    })
    return { ...world, id, inc, back }
  }

  const tombs = async (side: Side, inc: string) =>
    ((await side.store.get('shared-log')) as SharedEntry[]).filter((entry) => {
      const op = readOp(entry)
      return op?.kind === 'tomb' && op.inc === inc
    })

  it('ends the friendship on both devices: the farewell writes the tomb the card then meets', async () => {
    const { clock, laptop, back, id, inc } = await phoneRemovedMika()
    await flush(400)
    await byMail([back, laptop], clock, 4)
    expect(back.messenger.friends()).toEqual([])
    expect(laptop.messenger.friends()).toEqual([])
    expect(await tombs(back, inc)).toHaveLength(1)
    expect(await tombs(laptop, inc)).toHaveLength(1)
    expect(await laptop.store.get(`log:${id}`)).toBeUndefined()
  })

  it('is a fresh add when the friend is added again after', async () => {
    const { clock, laptop, back, mika, id, inc } = await phoneRemovedMika()
    await flush(400)
    await byMail([back, laptop], clock, 4)
    expect(laptop.messenger.friends()).toEqual([])
    // Mika heard the farewell; she pairs with the laptop again, which is a new friendship.
    await laptop.messenger.newInvite()
    const invite = decodeInvite(laptop.messenger.inviteLink() ?? '')
    if (!invite.ok) throw new Error('bad invite')
    const opened = await mika.messenger.open(invite.value, never)
    if (!opened.ok) throw new Error(opened.error)
    const confirmed = opened.offer.confirm(never)
    await flush()
    expect(await laptop.messenger.approveAsk(only(laptop.messenger.codeAsks()).key)).toBe(true)
    expect(await confirmed).toBe(true)
    await flush(400)
    await byMail([back, laptop], clock, 4)
    const fresh = laptop.messenger.friend(id)?.inc
    expect(fresh).toBeDefined()
    expect(fresh).not.toBe(inc)
    expect(back.messenger.friend(id)?.inc).toBe(fresh)
    expect(back.messenger.friends()).toHaveLength(1)
    expect(laptop.messenger.friends()).toHaveLength(1)
  })
})
