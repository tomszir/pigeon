// Push for group letters (#314, ADR-0068 and ADR-0067 "Push") through whole Messengers and a real
// Lighthouse in memory, whose `push-add` is answered here: a group joined while Mika's Pigeon is
// closed is named in her worker's table and its tags registered once she opens it, each member's
// blob of a group letter carries its own bell, and a `rekey` moves her registration with it.
import {
  base64Decode,
  checkBell,
  decodeInvite,
  type LighthouseAddress,
  type LighthouseClient,
  type LighthouseRequest,
  openMail,
  type PeerId,
  utcDate,
} from '@pigeon/core'
import { createMemoryNetwork, fakeCrypto, fakeSealCrypto, flush } from '@pigeon/core/testing'
import { describe, expect, it, vi } from 'vitest'
import type { Clock } from '../../../platform/clock/clock.ts'
import type { PushDevice, PushSubscriptionKeys } from '../../../platform/push/push.ts'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import type { Store } from '../../../platform/storage/storage.ts'
import {
  away,
  fakeClock,
  messenger,
  NOON,
  never,
  only,
  type TestLighthouse,
  testLighthouse,
} from '../testing/messengers.ts'
import { bellSpaces, isPushTable, PUSH_TABLE, type PushTable } from './push-table.ts'

type Pigeon = Awaited<ReturnType<typeof messenger>>
type Put = Extract<LighthouseRequest, { type: 'put' }>
type PushAdd = Extract<LighthouseRequest, { type: 'push-add' }>

const seal = fakeSealCrypto()

/** `inner`, with every put recorded and `push-add` taken, as a Lighthouse with push on does. */
function pushLighthouse(inner: TestLighthouse, clock: Clock) {
  const puts: Put[] = []
  const adds: PushAdd[] = []
  const lighthouse: TestLighthouse = {
    ...inner,
    client: (address: LighthouseAddress): LighthouseClient => {
      const real = inner.client(address)
      return {
        ...real,
        request: async (request: Exclude<LighthouseRequest, { type: 'hello' }>) => {
          if (request.type === 'push-add') {
            adds.push(request)
            return {
              ok: true,
              value: { type: 'pushed', until: clock.now() + request.seconds * 1000 },
            }
          }
          if (request.type === 'push-drop') return { ok: true, value: { type: 'pushed', until: 0 } }
          if (request.type === 'put') puts.push(request)
          return real.request(request)
        },
      } as LighthouseClient
    },
  }
  return { lighthouse, puts, adds }
}

/** A browser that grants notifications and subscribes at once. */
function pushBrowser() {
  let subscription: PushSubscriptionKeys | undefined
  let n = 0
  const device = {
    support: () => 'yes' as const,
    granted: () => true,
    ask: vi.fn(async () => true),
    subscribe: vi.fn(async () => {
      n += 1
      subscription = {
        endpoint: `https://jmt17.google.com/fcm/send/mika-${n}`,
        p256dh: 'p256dh',
        auth: 'auth',
      }
      return subscription
    }),
    current: async () => subscription,
    unsubscribe: async () => {
      subscription = undefined
    },
    closeNotifications: vi.fn(async () => undefined),
  } satisfies PushDevice
  // A push key as the browser makes one: its private half can't be read.
  const newKey = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
    ])
    const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
    return { privateKey: pair.privateKey, publicKey }
  }
  return { device, newKey, sign: async () => ['token'] }
}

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

const prints = (add: PushAdd | undefined) => new Set(add?.tags ?? [])
const printOf = (put: Put) => put.tag.slice(0, 12)

describe('push for group letters', () => {
  it('names a group joined while closed, rings each member’s blob, and follows a rekey', async () => {
    const clock = fakeClock(NOON)
    const { lighthouse, puts, adds } = pushLighthouse(testLighthouse(clock), clock)
    const network = createMemoryNetwork()
    const stores = new Map<string, Store>()
    const browser = pushBrowser()
    const open = async (name: string, on = network) => {
      const store = stores.get(name) ?? createMemoryStore()
      stores.set(name, store)
      const pigeon = await messenger(on, name, {
        clock,
        lighthouse,
        store,
        ...(name === 'mika' ? { push: browser } : {}),
      })
      await pigeon.messenger.setProfile({
        handle: `${name[0]?.toUpperCase()}${name.slice(1)}`,
        status: 'online',
        message: '',
      })
      return pigeon
    }
    const settle = async (pigeon: Pigeon, rounds = 3) => {
      for (let round = 0; round < rounds; round += 1) {
        await clock.tick(6000)
        await pigeon.messenger.checkMail()
        await flush(400)
      }
    }
    const tableOf = async (): Promise<PushTable> => {
      const table = await (stores.get('mika') as Store).get(PUSH_TABLE)
      if (!isPushTable(table)) throw new Error('no table')
      return table
    }

    let toms = await open('toms')
    let mika = await open('mika')
    const ren = await open('ren')
    await befriend(toms, mika)
    await befriend(toms, ren)
    const mikaId = mika.messenger.self
    const renId = ren.messenger.self

    // Mika turns push on, and her next look registers her friend's tags: no group yet.
    await mika.messenger.push?.turnOn()
    await settle(mika, 1)
    const friendsOnly = adds.at(-1)
    expect(friendsOnly).toBeDefined()
    expect((await tableOf()).spaces.some((space) => space.id.startsWith('space:'))).toBe(false)
    await away(mika)
    await away(ren)

    // Toms makes a group while Mika's Pigeon is closed.
    const made = await toms.messenger.createGroup('Book Club', [mikaId, renId])
    if (!made.ok) throw new Error(made.error)
    const id = made.value
    const key = `space:${id}`
    await settle(toms, 1)

    // Mika opens on her own: the welcome comes, the group is named, its tags are registered.
    mika = await open('mika', createMemoryNetwork())
    await settle(mika)
    const joined = adds.at(-1)
    expect(joined).not.toBe(friendsOnly)
    expect(joined?.tags.length).toBeGreaterThan(friendsOnly?.tags.length ?? 0)
    const space = (await tableOf()).spaces.find((one) => one.id === key)
    expect(space).toMatchObject({ name: 'Book Club' })
    expect(Object.values(space?.writers ?? {}).sort()).toEqual(['Ren', 'Toms'])
    await away(mika)

    // Toms and Mika meet once in the group's rooms, so Toms knows which secret her device holds.
    await away(toms)
    const room = createMemoryNetwork()
    toms = await open('toms', room)
    mika = await open('mika', room)
    await settle(toms, 2)
    await away(mika)

    /** Toms writes while Mika is closed: the bells his write puts for each member. */
    const write = async (text: string) => {
      const before = puts.length
      await toms.messenger.sendGroup(id, text)
      await settle(toms, 2)
      return puts.slice(before).filter((put) => put.bell !== undefined)
    }
    /** Whether `blob` opens with `name`'s device key, as a group letter or a bell to `to`. */
    const opens = async (name: string, to: PeerId, blob: string) =>
      (
        await openMail(fakeCrypto, seal, seal.sealer(name), blob, {
          to,
          kinds: ['letter', 'bell'],
          dates: [utcDate(clock.now())],
        })
      ).ok
    const check = async (put: Put) => {
      const bytes = base64Decode(put.bell as string)
      if (!bytes.ok) throw new Error('bad bell')
      return checkBell(fakeCrypto, seal, seal.sealer('mika'), bytes.value, {
        to: mikaId,
        now: clock.now(),
        spaces: bellSpaces(await tableOf()),
        names: true,
        shown: () => false,
      })
    }

    // One bell per member's blob, sealed to the same devices as it: Mika's and Ren's.
    const rung = await write('hello')
    expect(rung).toHaveLength(2)
    const forMika = rung.filter((put) => prints(joined).has(printOf(put)))
    expect(forMika).toHaveLength(1)
    const mikaPut = forMika[0] as Put
    const renPut = rung.find((put) => put !== mikaPut) as Put
    expect(await opens('mika', mikaId, mikaPut.blob)).toBe(true)
    expect(await opens('mika', mikaId, mikaPut.bell as string)).toBe(true)
    expect(await opens('ren', mikaId, mikaPut.bell as string)).toBe(false)
    expect(await opens('ren', renId, renPut.blob)).toBe(true)
    expect(await opens('ren', renId, renPut.bell as string)).toBe(true)
    expect(await opens('mika', renId, renPut.bell as string)).toBe(false)
    expect(mikaPut.drops).toHaveLength(1)
    // Mika's worker knows who wrote, though its notice names only the group.
    expect(await check(mikaPut)).toMatchObject({
      show: 'name',
      name: 'Book Club',
      writer: 'Toms',
      tag: key,
    })

    // Toms removes Ren: a new secret. Mika takes it when she opens and registers its tags.
    expect((await toms.messenger.removeGroupMember(id, renId)).ok).toBe(true)
    await settle(toms, 2)
    await away(toms)
    mika = await open('mika', createMemoryNetwork())
    await settle(mika)
    const rekeyed = adds.at(-1)
    expect(rekeyed).not.toBe(joined)
    expect(rekeyed?.tags).not.toEqual(joined?.tags)
    await away(mika)

    // Once Toms hears her device holds it, her letters go under the new gen: still registered.
    toms = await open('toms', room)
    mika = await open('mika', room)
    await settle(toms, 2)
    await away(mika)
    const after = await write('after the rekey')
    expect(after).toHaveLength(1)
    const newGen = after[0] as Put
    expect(prints(rekeyed).has(printOf(newGen))).toBe(true)
    expect(prints(joined).has(printOf(newGen))).toBe(false)
    expect(await check(newGen)).toMatchObject({ show: 'name', writer: 'Toms' })
    await away(toms)
  }, 120_000)
})
