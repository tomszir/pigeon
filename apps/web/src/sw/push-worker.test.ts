// @vitest-environment node
// The worker's handling of a push with real WebCrypto: the page's sealing key as stored, bells
// sealed and signed as a friend's Pigeon seals them.
import { bindSealingKey, type Ring, sealBell, sealMail, utcDate } from '@pigeon/core'
import { describe, expect, it, vi } from 'vitest'
import { PUSH_KEYS, PUSH_TABLE, type PushTable } from '../apps/messenger/service/push-table.ts'
import {
  createBrowserCrypto,
  generateIdentity,
  signerFor,
} from '../platform/crypto/browser-crypto.ts'
import {
  createWebSealCrypto,
  generateSealingKey,
  sealerFor,
} from '../platform/crypto/seal-crypto.ts'
import { createMemoryStore } from '../platform/storage/memory-storage.ts'
import { handlePush, JUNK_LIMIT, NOTICE, type Notice, WORKER_KEYS } from './push-worker.ts'

const NOW = Date.UTC(2026, 10, 29, 12)
const SPACE = 'pair:toms-and-mika'
const GROUP = 'space:book-club-0001'
const crypto = createBrowserCrypto()
const seal = createWebSealCrypto()

async function setup(options: { visible?: boolean; table?: boolean } = {}) {
  const store = createMemoryStore()
  const mika = signerFor(await generateIdentity())
  const sealing = await generateSealingKey()
  const tomsDevice = signerFor(await generateIdentity())
  const toms = signerFor(await generateIdentity())
  await store.set('sealingKey', sealing)
  const table: PushTable = {
    v: 1,
    to: mika.id,
    names: true,
    spaces: [
      { id: SPACE, name: 'Toms', devices: [tomsDevice.id] },
      // A group (#314): its devices are the members' active ones, each named for its member.
      {
        id: GROUP,
        name: 'Book Club',
        devices: [tomsDevice.id],
        writers: { [tomsDevice.id]: 'Toms' },
      },
    ],
  }
  if (options.table !== false) await store.set(PUSH_TABLE, table)
  const shown: Notice[] = []
  const unsubscribe = vi.fn(async () => undefined)
  let now = NOW
  const deps = {
    store,
    crypto,
    seal,
    now: () => now,
    visible: async () => options.visible === true,
    show: async (notice: Notice) => void shown.push(notice),
    unsubscribe,
  }
  const binding = await bindSealingKey(signerFor(await generateIdentity()), sealerFor(sealing))
  const bell = async (
    ring: Ring = { kind: 'letter', space: SPACE, id: 'letter-0001' },
    signer = tomsDevice,
  ) => {
    const sealed = await sealBell(
      seal,
      signer,
      {
        sender: toms.id,
        to: mika.id,
        id: `bell-${now}`,
        at: now,
        head: { epoch: 0, seq: 1 },
        ring,
      },
      [binding],
    )
    if (!sealed.ok) throw new Error(sealed.error)
    return Uint8Array.from(atob(sealed.value), (c) => c.charCodeAt(0))
  }
  const letter = async () => {
    const sealed = await sealMail(
      seal,
      tomsDevice,
      {
        kind: 'letter',
        sender: toms.id,
        to: mika.id,
        date: utcDate(now),
        id: 'letter-0001',
        head: { epoch: 0, seq: 1 },
        at: now,
        body: { log: SPACE, entries: [] },
      },
      [binding],
    )
    if (!sealed.ok) throw new Error(sealed.error)
    return Uint8Array.from(atob(sealed.value.blob), (c) => c.charCodeAt(0))
  }
  return {
    deps,
    store,
    shown,
    unsubscribe,
    bell,
    letter,
    toms,
    tick: (ms: number) => (now += ms),
  }
}

describe('the service worker on a push', () => {
  it('names the friend a letter is from, tagged by the chat, and remembers it was shown', async () => {
    const { deps, shown, bell, store } = await setup()
    await handlePush(deps, await bell())
    expect(shown).toEqual([
      { title: 'You have a letter from Toms', tag: SPACE, open: SPACE, silent: false },
    ])
    expect(Object.keys((await store.get(WORKER_KEYS.shown)) as object)).toHaveLength(1)
  })

  it('shows a repeat again under the same tag, without sound', async () => {
    const { deps, shown, bell, tick } = await setup()
    await handlePush(deps, await bell())
    tick(60_000)
    await handlePush(deps, await bell())
    expect(shown[1]).toEqual({
      title: 'You have a letter from Toms',
      tag: SPACE,
      open: SPACE,
      silent: true,
    })
  })

  it('shows without sound while a Pigeon window is on screen', async () => {
    const { deps, shown, bell } = await setup({ visible: true })
    await handlePush(deps, await bell())
    expect(shown).toEqual([
      { title: 'You have a letter from Toms', tag: SPACE, open: SPACE, silent: true },
    ])
  })

  it('says someone asked to be friends for an invite, tagged by the asker', async () => {
    const { deps, shown, bell, toms } = await setup()
    await handlePush(deps, await bell({ kind: 'invite', id: 'invite-0001' }))
    expect(shown).toEqual([{ title: NOTICE.invite, tag: toms.id, silent: false }])
  })

  it('shows plain text for a chat not in its table, never counting it as junk', async () => {
    const { deps, shown, bell, store } = await setup()
    await handlePush(
      deps,
      await bell({ kind: 'letter', space: 'pair:someone-new', id: 'x1234567' }),
    )
    expect(shown).toEqual([
      {
        title: NOTICE.plain,
        tag: 'pair:someone-new',
        open: 'pair:someone-new',
        silent: false,
      },
    ])
    expect(await store.get(WORKER_KEYS.junk)).toBeUndefined()
  })

  it('names the group a letter is in, never who wrote it, and opens the group', async () => {
    const { deps, shown, bell } = await setup()
    await handlePush(deps, await bell({ kind: 'letter', space: GROUP, id: 'letter-0002' }))
    expect(shown).toEqual([
      { title: 'New letter in Book Club', tag: GROUP, open: GROUP, silent: false },
    ])
  })

  it('names no one for a group bell from a device off its list, a removed one or a stranger’s', async () => {
    const { deps, shown, bell, store } = await setup()
    const removed = signerFor(await generateIdentity())
    await handlePush(deps, await bell({ kind: 'letter', space: GROUP, id: 'letter-0003' }, removed))
    expect(shown).toEqual([{ title: NOTICE.plain, tag: GROUP, open: GROUP, silent: false }])
    expect(await store.get(WORKER_KEYS.junk)).toBeUndefined()
  })

  it('names no group writer with Show Names off', async () => {
    const { deps, shown, bell, store } = await setup()
    const table = (await store.get(PUSH_TABLE)) as PushTable
    await store.set(PUSH_TABLE, { ...table, names: false })
    await handlePush(deps, await bell({ kind: 'letter', space: GROUP, id: 'letter-0004' }))
    expect(shown).toEqual([{ title: NOTICE.plain, tag: GROUP, open: GROUP, silent: false }])
  })

  it('names the group the same when the table names no writer for the device', async () => {
    const { deps, shown, bell, store } = await setup()
    const table = (await store.get(PUSH_TABLE)) as PushTable
    await store.set(PUSH_TABLE, {
      ...table,
      spaces: table.spaces.map((space) => (space.id === GROUP ? { ...space, writers: {} } : space)),
    })
    await handlePush(deps, await bell({ kind: 'letter', space: GROUP, id: 'letter-0005' }))
    expect(shown).toEqual([
      { title: NOTICE.letterIn('Book Club'), tag: GROUP, open: GROUP, silent: false },
    ])
  })

  it('shows plain text before the page has written its table', async () => {
    const { deps, shown, bell } = await setup({ table: false })
    await handlePush(deps, await bell())
    expect(shown).toEqual([{ title: NOTICE.plain, tag: 'pigeon', silent: false }])
  })

  it('turns push off after five junk pushes in a day, and says so', async () => {
    const { deps, shown, letter, unsubscribe, store } = await setup()
    for (let i = 1; i < JUNK_LIMIT; i++) await handlePush(deps, await letter())
    expect(shown).toHaveLength(JUNK_LIMIT - 1)
    expect(shown.every((notice) => notice.title === NOTICE.plain)).toBe(true)
    expect(unsubscribe).not.toHaveBeenCalled()
    await handlePush(deps, new TextEncoder().encode('not a bell'))
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(await store.get(PUSH_KEYS.junked)).toBe(true)
    expect(shown.at(-1)).toEqual({
      title: NOTICE.off,
      body: NOTICE.offBody,
      tag: 'pigeon-off',
      silent: false,
    })
  })

  it('counts a push with no payload as junk', async () => {
    const { deps, shown, unsubscribe } = await setup()
    for (let i = 0; i < JUNK_LIMIT; i++) await handlePush(deps, undefined)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(shown.at(-1)?.title).toBe(NOTICE.off)
  })

  it('counts only the last day’s junk', async () => {
    const { deps, letter, unsubscribe, tick } = await setup()
    for (let i = 1; i < JUNK_LIMIT; i++) await handlePush(deps, await letter())
    tick(24 * 60 * 60 * 1000 + 1)
    await handlePush(deps, await letter())
    expect(unsubscribe).not.toHaveBeenCalled()
  })
})
