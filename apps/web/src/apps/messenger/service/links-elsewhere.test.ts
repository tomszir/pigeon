// Requests through a link another of your devices made: shown on every device, decided on any,
// and carried out by the link's maker alone, once, and only for a device still on its list when
// it acts (0062, option b).
import { readOp, type SharedEntry } from '@pigeon/core'
import { createMemoryNetwork, flush } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import type { Clock } from '../../../platform/clock/clock.ts'
import {
  asks,
  away,
  type fakeClock,
  laptopAndPhone,
  linkDevice,
  made,
  messenger,
  only,
  type TestLighthouse,
} from '../testing/messengers.ts'
import { SYNC_WAIT_MS } from './shared-log.ts'

type Pigeon = Awaited<ReturnType<typeof messenger>>

async function mikaAt(clock: Clock, lighthouse: TestLighthouse) {
  const mika = await messenger(createMemoryNetwork(), 'mika', { clock, lighthouse })
  await mika.messenger.setProfile({ handle: 'Mika', status: 'online', message: '' })
  return mika
}

/** Each side looks for mail, `n` times over, with the waits a letter takes. */
async function rounds(sides: readonly Pigeon[], clock: ReturnType<typeof fakeClock>, n = 3) {
  for (let i = 0; i < n; i++) {
    await clock.tick(SYNC_WAIT_MS)
    await flush(400)
    for (const side of sides) {
      await side.messenger.checkMail()
      await flush(400)
    }
  }
}

/** The phone makes a link, Mika asks through it, and the laptop hears of the request. */
async function askedThroughThePhone() {
  const { network, clock, lighthouse, laptop, phone } = await laptopAndPhone()
  const link = await made(phone)
  await flush(400)
  const mika = await mikaAt(clock, lighthouse)
  await asks(mika, link.url)
  await rounds([phone, laptop], clock)
  const there = only(laptop.messenger.inviteLinksElsewhere())
  const request = only(there.requests)
  return { network, clock, lighthouse, laptop, phone, mika, there, request }
}

describe('a request through a link another of your devices made', () => {
  it('shows there, and the maker adds them once Add is said there', async () => {
    const { clock, laptop, phone, mika, there, request } = await askedThroughThePhone()
    expect(request).toMatchObject({ identity: mika.messenger.self, name: 'Mika', state: 'waiting' })
    expect(there.requests[0]).not.toHaveProperty('replies')
    const { secret } = there
    expect(
      await laptop.messenger.decideElsewhere(secret, request.identity, request.at, 'approve'),
    ).toBe(true)
    expect(laptop.messenger.decisionOn(there.id as string, request.identity, request.at)).toBe(
      'approve',
    )
    await rounds([laptop, phone, mika], clock)
    expect(only(mika.messenger.friends()).id).toBe(laptop.messenger.self)
    expect(phone.messenger.friend(mika.messenger.self)?.handle).toBe('Mika')
    // Answered once: the laptop now hears it's done, and a second decision does nothing.
    const after = only(only(laptop.messenger.inviteLinksElsewhere()).requests)
    expect(after.state).toBe('added')
    expect(
      await laptop.messenger.decideElsewhere(secret, request.identity, request.at, 'decline'),
    ).toBe(false)
  })

  it('is declined by the maker once Decline is said there', async () => {
    const { clock, laptop, phone, mika, there, request } = await askedThroughThePhone()
    await laptop.messenger.decideElsewhere(there.secret, request.identity, request.at, 'decline')
    await rounds([laptop, phone, mika], clock)
    expect(mika.messenger.friends()).toEqual([])
    expect(only(mika.messenger.sentAsks()).state).toBe('declined')
    expect(phone.messenger.friend(mika.messenger.self)).toBeUndefined()
  })

  it('isn’t added on an approval from a device removed before the maker acts', async () => {
    const { network, clock, lighthouse, laptop, phone } = await laptopAndPhone()
    const { device: tablet } = await linkDevice(network, laptop, 'rook-tablet', clock, lighthouse)
    await flush(400)
    // The laptop, which writes the list, makes the link; Mika asks; everyone hears of it.
    const link = await made(laptop)
    await flush(400)
    const mika = await mikaAt(clock, lighthouse)
    await asks(mika, link.url)
    await rounds([laptop, phone, tablet], clock)
    // The laptop closes. The phone approves, and the tablet, beside it, holds the approval.
    await away(laptop)
    const there = only(phone.messenger.inviteLinksElsewhere())
    const request = only(there.requests)
    await phone.messenger.decideElsewhere(there.secret, request.identity, request.at, 'approve')
    await clock.tick(SYNC_WAIT_MS)
    await flush(800)
    // The laptop opens alone, its Lighthouse out of reach, and removes the phone before it hears
    // of the approval. That then reaches it through the tablet: it lapses, and Mika still waits.
    lighthouse.down(true)
    const back = await messenger(createMemoryNetwork(), 'rook', {
      clock,
      lighthouse,
      store: laptop.store,
    })
    await flush(400)
    await back.messenger.removeDevice(phone.messenger.device)
    await flush(400)
    lighthouse.down(false)
    await rounds([tablet, back], clock)
    // The approval did reach it: only the removal stops it, and no device shows it as made.
    const held = (await back.store.get('shared-log')) as SharedEntry[]
    expect(
      held.some(
        (entry) => entry.device === phone.messenger.device && readOp(entry)?.kind === 'approve',
      ),
    ).toBe(true)
    const id = only(tablet.messenger.inviteLinksElsewhere()).id as string
    expect(back.messenger.decisionOn(id, request.identity, request.at)).toBeUndefined()
    const kept = only(back.messenger.inviteLinks())
    expect(only(kept.requests).state).toBe('waiting')
    await mika.messenger.checkMail()
    await flush(400)
    expect(mika.messenger.friends()).toEqual([])
  })
})
