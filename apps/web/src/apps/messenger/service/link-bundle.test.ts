// A link bundle comes sealed from another of your own devices, which may run a newer Pigeon and
// keep friends in a shape this one can't read. Its friends are read one by one: one this Pigeon
// can't read, or whose name is longer than a name may be, is set aside and counted, and the rest
// come through, with only the fields this Pigeon knows.
import { decodeDeviceLink, MAX_HANDLE_LENGTH } from '@pigeon/core'
import { createMemoryNetwork, fakeSigner, flush } from '@pigeon/core/testing'
import { describe, expect, it, vi } from 'vitest'
import {
  fakeClock,
  linkDevice,
  messenger,
  NOON,
  never,
  pairWith,
  testLighthouse,
} from '../testing/messengers.ts'

// What the bundle's friends become on the way, while a test sets it.
const tamper = vi.hoisted(() => ({
  friends: undefined as ((friends: unknown[]) => unknown[]) | undefined,
  blocked: undefined as ((blocked: unknown[]) => unknown[]) | undefined,
}))
vi.mock('./your-data.ts', async (importOriginal) => {
  const real = (await importOriginal()) as typeof import('./your-data.ts')
  return {
    ...real,
    createYourData: (...args: Parameters<typeof real.createYourData>) => {
      const made = real.createYourData(...args)
      return {
        ...made,
        bundle: () => {
          const bundle = made.bundle() as Record<string, unknown>
          const change = tamper.friends
          const blocked = tamper.blocked
          return {
            ...bundle,
            ...(change === undefined ? {} : { friends: change(bundle['friends'] as unknown[]) }),
            ...(blocked === undefined ? {} : { blocked: blocked(bundle['blocked'] as unknown[]) }),
          } as ReturnType<typeof made.bundle>
        },
      }
    },
  }
})

describe('a link bundle’s friends', () => {
  it('reads them one by one, setting aside and counting each it can’t take', async () => {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const mika = await messenger(network, 'mika', { clock, lighthouse })
    await pairWith(laptop, mika)
    await flush(400)
    // One the phone can't read, as a newer Pigeon might keep it, and one whose name is longer
    // than any name may be, among Mika, with a field this Pigeon doesn't know, and Kit.
    const unreadable = { id: fakeSigner('ghost').id, handle: 'Ghost', addedAt: 'yesterday' }
    const tooLong = {
      id: fakeSigner('long').id,
      handle: 'x'.repeat(MAX_HANDLE_LENGTH + 1),
      addedAt: 1,
    }
    const kit = { id: fakeSigner('kit').id, handle: 'Kit', addedAt: 2 }
    tamper.friends = (friends) => [
      unreadable,
      ...friends.map((friend) => ({ ...(friend as object), nickname: 'from a newer Pigeon' })),
      kit,
      tooLong,
    ]
    const { device: phone } = await linkDevice(network, laptop, 'rook-phone', clock, lighthouse)
    tamper.friends = undefined
    await flush(400)

    expect(
      phone.messenger
        .friends()
        .map((view) => view.handle)
        .sort(),
    ).toEqual(['Kit', 'Mika'])
    const kept = (await phone.store.get('friends')) as Record<string, unknown>[]
    expect(kept.some((record) => 'nickname' in record)).toBe(false)
    expect(await phone.store.get('friends-unreadable')).toEqual([unreadable, tooLong])
    // Each start says how many were set aside.
    await phone.messenger.close()
    const told: number[] = []
    await messenger(createMemoryNetwork(), 'rook-phone', {
      clock,
      store: phone.store,
      events: { onFriendsSetAside: (count) => told.push(count) },
    })
    expect(told).toEqual([2])
  })
})

describe('a link bundle', () => {
  async function laptopWithMika() {
    const network = createMemoryNetwork()
    const clock = fakeClock(NOON)
    const lighthouse = testLighthouse(clock)
    const laptop = await messenger(network, 'rook', { clock, lighthouse })
    await laptop.messenger.setProfile({ handle: 'Rook', status: 'online', message: '' })
    const mika = await messenger(network, 'mika', { clock, lighthouse })
    await pairWith(laptop, mika)
    await flush(400)
    return { network, clock, lighthouse, laptop }
  }

  it('reads blocked people one by one: one it can’t read never refuses the link', async () => {
    const { network, clock, lighthouse, laptop } = await laptopWithMika()
    const eve = { id: fakeSigner('eve').id, handle: 'Eve', at: 1 }
    const broken = { id: fakeSigner('broken').id, handle: 'Broken', at: 'yesterday' }
    tamper.blocked = () => [eve, broken]
    const { device: phone, status } = await linkDevice(
      network,
      laptop,
      'rook-phone',
      clock,
      lighthouse,
    )
    tamper.blocked = undefined
    await flush(400)
    expect(status).toBe('linked')
    expect(phone.messenger.blocked().map((record) => record.handle)).toEqual(['Eve'])
    expect(await phone.store.get('blocked-unreadable')).toEqual([broken])
  })

  it('hands on what was set aside, replacing what the new device set aside before', async () => {
    const { network, clock, lighthouse, laptop } = await laptopWithMika()
    // The laptop keeps a record it can't read, from a newer Pigeon say: set aside at its start.
    const ghost = { id: fakeSigner('ghost').id, handle: 'Ghost', addedAt: 'yesterday' }
    await laptop.messenger.close()
    await flush()
    await laptop.store.set('friends', [
      ...((await laptop.store.get('friends')) as unknown[]),
      ghost,
    ])
    const back = await messenger(network, 'rook', { clock, lighthouse, store: laptop.store })
    await flush(400)
    // The phone set something aside in an earlier life; linking replaces it with the laptop's.
    const phone = await messenger(network, 'rook-phone', { clock, lighthouse })
    await phone.store.set('friends-unreadable', [{ from: 'an earlier life' }])
    await linkDevice(network, back, 'rook-phone', clock, lighthouse, phone)
    await flush(400)
    expect(await phone.store.get('friends-unreadable')).toEqual([ghost])
  })

  it('leaves the linking device able to mail the new one before they ever meet', async () => {
    const { network, clock, lighthouse, laptop } = await laptopWithMika()
    // The new device is linked and goes straight away, never starting as Rook.
    const fresh = await messenger(network, 'rook-phone', { clock, lighthouse })
    const linking = await laptop.messenger.startLink()
    const target = decodeDeviceLink(linking?.link ?? '')
    if (!target.ok) throw new Error('bad link')
    const joined = await fresh.messenger.joinIdentity(target.value, never)
    if (!joined.ok) throw new Error(joined.error)
    const confirmed = joined.offer.confirmed(never)
    await flush()
    expect(await laptop.messenger.confirmLink('Phone')).toBe('linked')
    expect(await confirmed).toBe(true)
    await fresh.messenger.close()
    fresh.transport.disconnect()
    const book = (await laptop.store.get(`mail-book:${laptop.messenger.self}`)) as {
      keys: Record<string, unknown>
    }
    expect(Object.keys(book.keys)).toContain(fresh.messenger.device)
  })
})
