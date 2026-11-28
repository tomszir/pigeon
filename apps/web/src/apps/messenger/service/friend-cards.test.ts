// Friend cards from your other devices: read part by part, taken only for the friendship the log
// shows, and never in place of one this device holds.
import {
  bindSealingKey,
  emptyDeviceLog,
  type Friendship,
  type PeerId,
  type SharedView,
} from '@pigeon/core'
import { fakeCrypto, fakeSealCrypto, fakeSigner } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import {
  type CardPeer,
  cardOf,
  dueCards,
  type FriendCard,
  fateOf,
  knowsOnTake,
  readCard,
  renewsOnTake,
} from './friend-cards.ts'
import type { FriendRecord } from './stored.ts'

const self = fakeSigner('cards:rook').id
const mika = fakeSigner('cards:mika')
const inc = 'aaaaaaaaaaaaaaaaaaaaaaaaaa'
const other = 'bbbbbbbbbbbbbbbbbbbbbbbbbb'
const secret = 'buaaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqca'

const record: FriendRecord = {
  id: mika.id,
  handle: 'Mika',
  addedAt: 1000,
  inc,
  secret,
  sealed: true,
  renew: true,
  begun: secret,
}

async function card(overrides: Partial<FriendRecord> = {}, book?: unknown) {
  const key = await bindSealingKey(mika, fakeSealCrypto().sealer('cards:mika'))
  const value = cardOf(
    { ...record, ...overrides },
    emptyDeviceLog(mika.id),
    (book ?? { keys: { [mika.id]: key }, lighthouses: [] }) as never,
  )
  return { value, key }
}

const view = (shown: readonly Friendship[], ended: readonly string[] = []): SharedView => ({
  friendships: new Map(shown.map((friendship) => [friendship.inc, friendship])),
  shown: new Map(shown.map((friendship) => [friendship.friend, friendship])),
  ended: new Set(ended),
  petnames: new Map(),
  mutes: new Map(),
  blocked: new Map(),
  relay: false,
  said: new Set(),
  decisions: new Map(),
})

describe('a friend card', () => {
  it('carries the friendship and its secret, never what this device must propose', async () => {
    const { value, key } = await card()
    const read = await readCard(fakeCrypto, self, value)
    expect(read?.record).toEqual({
      id: mika.id,
      handle: 'Mika',
      addedAt: 1000,
      inc,
      secret,
      sealed: true,
    })
    expect(read?.book.keys).toEqual({ [mika.id]: key })
    // Even one sent with them takes neither.
    const raw = value as { record: Record<string, unknown> }
    const sent = { ...raw, record: { ...raw.record, renew: true, begun: secret } }
    expect((await readCard(fakeCrypto, self, sent))?.record).not.toHaveProperty('renew')
  })

  it('is refused without a friendship, a secret or the friend’s own device log', async () => {
    const { value } = await card()
    const raw = value as { record: Record<string, unknown>; log: unknown }
    const { secret: _secret, ...noSecret } = raw.record
    const { inc: _inc, ...noInc } = raw.record
    expect(await readCard(fakeCrypto, self, { ...raw, record: noSecret })).toBeUndefined()
    expect(await readCard(fakeCrypto, self, { ...raw, record: noInc })).toBeUndefined()
    expect(
      await readCard(fakeCrypto, self, { ...raw, record: { ...raw.record, inc: 'nope' } }),
    ).toBeUndefined()
    expect(await readCard(fakeCrypto, self, { ...raw, log: emptyDeviceLog(self) })).toBeUndefined()
    // A card for yourself is nobody's.
    expect(await readCard(fakeCrypto, mika.id, value)).toBeUndefined()
    expect(await readCard(fakeCrypto, self, 'card')).toBeUndefined()
  })

  it('keeps only sealing keys their own devices signed', async () => {
    const stranger = fakeSigner('cards:stranger')
    const theirs = await bindSealingKey(mika, fakeSealCrypto().sealer('cards:mika'))
    const forged = {
      ...theirs,
      key: (await bindSealingKey(stranger, fakeSealCrypto().sealer('x'))).key,
    }
    const notOnTheirLog = await bindSealingKey(stranger, fakeSealCrypto().sealer('cards:stranger'))
    const { value } = await card(
      {},
      {
        keys: { [mika.id]: forged, [stranger.id]: notOnTheirLog },
        lighthouses: [{ id: stranger.id, name: 'Theirs', url: 'wss://theirs.example/' }, 7],
      },
    )
    const read = await readCard(fakeCrypto, self, value)
    expect(read?.book.keys).toEqual({})
    expect(read?.book.lighthouses).toHaveLength(1)
  })
})

describe('what happens to a card', () => {
  const read = async (overrides: Partial<FriendRecord> = {}) =>
    (await readCard(fakeCrypto, self, (await card(overrides)).value)) as FriendCard
  const held = (map: Record<PeerId, string>) => (id: PeerId) => map[id]

  it('is taken for the friendship the log shows, by a device holding none with them', async () => {
    const shown = view([{ friend: mika.id, inc, stamp: 1 }])
    expect(fateOf(await read(), shown, held({}))).toBe('take')
  })

  it('waits for its add, or while this device holds another friendship with them', async () => {
    expect(fateOf(await read(), view([]), held({}))).toBe('wait')
    const newer = view([{ friend: mika.id, inc: other, stamp: 2 }])
    expect(fateOf(await read(), newer, held({}))).toBe('wait')
    const shown = view([{ friend: mika.id, inc, stamp: 1 }])
    expect(fateOf(await read(), shown, held({ [mika.id]: other }))).toBe('wait')
  })

  it('is dropped once its friendship ended, or when this device already holds it', async () => {
    expect(fateOf(await read(), view([], [inc]), held({}))).toBe('drop')
    const shown = view([{ friend: mika.id, inc, stamp: 1 }])
    expect(fateOf(await read(), shown, held({ [mika.id]: inc }))).toBe('drop')
  })
})

describe('a secret taken from a card', () => {
  const stolen = fakeSigner('cards:stolen').id
  const old = fakeSigner('cards:old').id

  it('knows the removals every device on its way had heard of', () => {
    // Straight from the device that made it: what that letter's log said.
    expect(knowsOnTake(record, [old, stolen])).toEqual({
      secret,
      removed: [old, stolen].sort(),
    })
    // Passed on by a device that had heard more than the one it came from.
    const relayed = { ...record, knows: { secret, removed: [old] } }
    expect(knowsOnTake(relayed, [old, stolen])).toEqual({ secret, removed: [old] })
    // What was known about a secret since replaced says nothing.
    const replaced = { ...record, knows: { secret: 'another', removed: [] } }
    expect(knowsOnTake(replaced, [old])).toEqual({ secret, removed: [old] })
  })

  it('is replaced on the writer when some device on its way hadn’t heard of a removal', () => {
    // A friend paired after the stolen device's removal, on a device that hadn't heard yet:
    // its letter was sealed to the stolen device too, whatever the clocks said.
    const fromUnaware = knowsOnTake({ ...record, addedAt: 9_000 }, [old])
    expect(renewsOnTake(fromUnaware, [old, stolen])).toBe(true)
    const fromAware = knowsOnTake(record, [old, stolen])
    expect(renewsOnTake(fromAware, [old, stolen])).toBe(false)
  })
})

describe('the cards due', () => {
  const peer = (
    holds: readonly string[] | undefined,
    carried: readonly string[] = [],
  ): CardPeer => ({
    holds: holds === undefined ? undefined : new Set(holds),
    carried: new Set(carried),
  })

  it('are those a device said it lacks and wasn’t carried, none before it says', () => {
    expect(dueCards([inc, other], [peer(undefined)])).toEqual([])
    expect(dueCards([inc, other], [peer([inc])])).toEqual([other])
    expect(dueCards([inc, other], [peer([], [inc])])).toEqual([other])
    expect(dueCards([inc, other], [peer([inc]), peer([other])])).toEqual([inc, other])
  })
})
