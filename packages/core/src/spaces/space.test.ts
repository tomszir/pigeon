// A group space's chain and tombs, rule by rule (ADR-0067). The model-based test in
// space.property.test.ts plays random histories; these pin each rule and cap to one case.
import { describe, expect, it } from 'vitest'
import {
  appendDeviceEntry,
  type DeviceLog,
  emptyDeviceLog,
  recoverDeviceLog,
  setRecoveryKey,
} from '../devices/device-log.ts'
import { base32Encode, utf8Encode } from '../encoding/bytes.ts'
import type { Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import { fakeCrypto, fakeSigner } from '../testing/testing.ts'
import {
  appendSpaceEntry,
  chatCounts,
  memberStatus,
  mergeSpace,
  openSpace,
  type Space,
  type SpaceLogs,
  type SpaceWrite,
  secretHolds,
  signSpaceTomb,
  spaceView,
} from './space.ts'
import {
  MAX_SPACE_ENTRIES,
  MAX_SPACE_MEMBERS,
  MAX_SPACE_TOMBS,
  SPACE_ENTRY_CONTEXT,
  type SpaceChange,
  type SpaceEntry,
  secretCheck,
  signSpaceEntry,
  spaceIdOf,
} from './space-entry.ts'

const crypto = fakeCrypto
const owner = fakeSigner('owner')
const phone = fakeSigner('owner phone')
const tablet = fakeSigner('owner tablet')
const recovery = fakeSigner('recovery')
const ann = fakeSigner('ann')
const annPhone = fakeSigner('ann phone')
const ben = fakeSigner('ben')
const mallory = fakeSigner('mallory')

const bytes16 = async (label: string) =>
  base32Encode((await crypto.sha256(utf8Encode(label))).subarray(0, 16))
const secret = (label: string) => crypto.sha256(utf8Encode(`secret ${label}`))

async function withDevice(log: DeviceLog, writer: Signer, device: Signer, at: number) {
  const added = await appendDeviceEntry(
    crypto,
    log,
    writer,
    { kind: 'add', device: device.id, name: 'Phone' },
    at,
  )
  if (!added.ok) throw new Error(added.error)
  return added.log
}

async function cast() {
  const committed = await setRecoveryKey(emptyDeviceLog(owner.id), owner, recovery.id, 1)
  if (committed === undefined) throw new Error('no recovery key')
  const ownerLog = await withDevice(committed, owner, phone, 2)
  const annLog = await withDevice(emptyDeviceLog(ann.id), ann, annPhone, 3)
  const logs = new Map<PeerId, DeviceLog>([
    [owner.id, ownerLog],
    [ann.id, annLog],
    [ben.id, emptyDeviceLog(ben.id)],
  ])
  const opened = await openSpace(
    crypto,
    ownerLog,
    owner,
    { nonce: await bytes16('nonce'), name: 'Book Club', secret: await secret('0') },
    10,
  )
  if (!opened.ok) throw new Error(opened.error)
  return { logs, space: opened.value.space, open: opened.value.entry }
}

async function write(
  space: Space,
  logs: SpaceLogs,
  change: SpaceWrite,
  at: number,
  signer: Signer = owner,
) {
  const result = await appendSpaceEntry(crypto, space, logs, signer, change, at)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

/** An `add`, which reads the same as a change the writer makes and as a signed entry's. */
const add = async (
  member: Signer,
  label = member.id,
): Promise<{ kind: 'add'; member: PeerId; inc: string; name: string }> => ({
  kind: 'add',
  member: member.id,
  inc: await bytes16(`inc ${label}`),
  name: 'Friend',
})

/** An entry signed by hand onto `after`, for what the writer itself would never sign. */
async function craft(
  signer: Signer,
  space: Space,
  after: SpaceEntry,
  change: SpaceChange,
  epoch = after.epoch,
): Promise<SpaceEntry> {
  return signSpaceEntry(signer, {
    v: SPACE_ENTRY_CONTEXT,
    space: space.space,
    owner: space.owner,
    epoch,
    seq: after.seq + 1,
    prev: after.sig,
    at: 50,
    ...change,
  })
}

/** The owner recovered onto `tablet`, which writes epoch 1 and is the only device kept. */
async function recovered(logs: SpaceLogs, at: number): Promise<Map<PeerId, DeviceLog>> {
  const log = await recoverDeviceLog(
    owner.id,
    logs.get(owner.id),
    recovery,
    { epoch: 1, writer: tablet.id, keep: [{ device: tablet.id, name: 'Tablet' }], next: owner.id },
    at,
  )
  if (log === undefined) throw new Error('no recovery')
  return new Map([...logs, [owner.id, log]])
}

const view = (space: Space, logs: SpaceLogs) => spaceView(crypto, space, logs)
const live = async (space: Space, logs: SpaceLogs) =>
  [...(await view(space, logs)).members.keys()].sort()

describe('a group space', () => {
  it('opens a group named by its owner and nonce, holding the check and not the secret', async () => {
    const { logs, space, open } = await cast()
    expect(space.space).toBe(await spaceIdOf(crypto, owner.id, await bytes16('nonce')))
    const shown = await view(space, logs)
    expect(shown.status).toBe('open')
    expect(shown.name).toBe('Book Club')
    expect(shown.gen).toBe(0)
    expect([...shown.members.keys()]).toEqual([owner.id])
    expect(shown.checks.get(0)).toBe(await secretCheck(crypto, await secret('0')))
    expect(await secretHolds(crypto, shown, 0, await secret('0'))).toBe(true)
    expect(await secretHolds(crypto, shown, 0, await secret('other'))).toBe(false)
    expect(JSON.stringify(open).includes(base32Encode(await secret('0')))).toBe(false)

    // An open under an id that isn't its owner's and nonce's opens nothing.
    const other = { ...space, space: await bytes16('someone else'), entries: [] }
    const forged = await signSpaceEntry(owner, { ...open, space: other.space })
    const held = await mergeSpace(crypto, other, { entries: [forged] }, logs)
    expect(held.entries).toHaveLength(1)
    expect((await view(held, logs)).status).toBe('waiting')
  })

  it('takes entries only from the writer of their own epoch', async () => {
    const { logs, space, open } = await cast()
    const refused = await appendSpaceEntry(crypto, space, logs, phone, await add(ann), 20)
    expect(refused).toEqual({ ok: false, error: 'not-writer' })
    // A device on the owner's list that isn't the writer can't add anyone, signed by hand or not.
    const forged = await craft(phone, space, open, await add(mallory))
    expect(await mergeSpace(crypto, space, { entries: [forged] }, logs)).toBe(space)
    expect(await live({ ...space, entries: [...space.entries, forged] }, logs)).toEqual([owner.id])
  })

  it('adds, renames, rekeys and closes, and takes nothing after the close', async () => {
    const { logs, space } = await cast()
    let held = (await write(space, logs, await add(ann), 20)).space
    held = (await write(held, logs, { kind: 'name', name: 'Book Club 2' }, 21)).space
    held = (await write(held, logs, { kind: 'rekey', secret: await secret('1') }, 22)).space
    const open = await view(held, logs)
    expect(open.members.get(ann.id)?.incs).toEqual([await bytes16(`inc ${ann.id}`)])
    expect(open.name).toBe('Book Club 2')
    expect(open.gen).toBe(1)
    expect(await secretHolds(crypto, open, 1, await secret('1'))).toBe(true)
    expect(memberStatus(open, ann.id)).toBe('in')
    expect(memberStatus(open, ben.id)).toBe('out')

    held = (await write(held, logs, { kind: 'close' }, 23)).space
    const closed = await view(held, logs)
    expect(closed.status).toBe('closed')
    expect(memberStatus(closed, ann.id)).toBe('closed')
    expect(memberStatus(closed, owner.id)).toBe('closed')
    expect(await appendSpaceEntry(crypto, held, logs, owner, await add(ben), 24)).toEqual({
      ok: false,
      error: 'closed',
    })
    const after = await craft(owner, held, closed.chain.at(-1) as SpaceEntry, await add(ben))
    const merged = await mergeSpace(crypto, held, { entries: [after] }, logs)
    expect(merged.entries).toHaveLength(held.entries.length + 1)
    expect((await view(merged, logs)).members.has(ben.id)).toBe(false)
  })

  it('caps live members at 12 for the writer, and receivers take what the writer signed', async () => {
    const { logs, space } = await cast()
    let held = space
    for (let index = 1; index < MAX_SPACE_MEMBERS; index += 1)
      held = (await write(held, logs, await add(fakeSigner(`member ${index}`)), 20 + index)).space
    expect((await view(held, logs)).members.size).toBe(MAX_SPACE_MEMBERS)
    const thirteenth = await appendSpaceEntry(crypto, held, logs, owner, await add(ben), 40)
    expect(thirteenth).toEqual({ ok: false, error: 'too-many-members' })
    // Adding someone already in again (a new incarnation) doesn't count against it.
    const again = await write(held, logs, await add(fakeSigner('member 1'), 'again'), 41)
    expect((await view(again.space, logs)).members.size).toBe(MAX_SPACE_MEMBERS)
    // A device can't know which tombs the writer held, so it takes a 13th the writer signed.
    const last = (await view(held, logs)).chain.at(-1) as SpaceEntry
    const forced = await craft(owner, held, last, await add(ben))
    const merged = await mergeSpace(crypto, held, { entries: [forced] }, logs)
    expect((await view(merged, logs)).members.size).toBe(MAX_SPACE_MEMBERS + 1)
  })

  it('strips names as handles are, at most 32 characters, and refuses a longer one', async () => {
    const { logs, space, open } = await cast()
    const named = await write(space, logs, { kind: 'name', name: ` ‮Re${'a'.repeat(40)}\n` }, 20)
    expect(named.entry.kind === 'name' && named.entry.name).toBe(`Re${'a'.repeat(30)}`)
    // Cut at 32 UTF-16 units, never through a character.
    const emoji = await write(space, logs, { kind: 'name', name: `${'a'.repeat(31)}😀` }, 20)
    expect(emoji.entry.kind === 'name' && emoji.entry.name).toBe('a'.repeat(31))
    const long = await craft(owner, space, open, { kind: 'name', name: 'b'.repeat(33) })
    expect(await mergeSpace(crypto, space, { entries: [long] }, logs)).toBe(space)
    const dirty = await craft(owner, space, open, { kind: 'name', name: 'Ro⁦ok' })
    const merged = await mergeSpace(crypto, space, { entries: [dirty] }, logs)
    expect((await view(merged, logs)).name).toBe('Rook')
  })

  it('numbers no entry past 1,000', async () => {
    const { logs, space, open } = await cast()
    const entries = [open]
    for (let seq = 2; seq <= MAX_SPACE_ENTRIES; seq += 1) {
      const before = entries.at(-1) as SpaceEntry
      entries.push(await craft(owner, space, before, { kind: 'name', name: `Name ${seq}` }))
    }
    const held = await mergeSpace(crypto, space, { entries }, logs)
    expect((await view(held, logs)).chain).toHaveLength(MAX_SPACE_ENTRIES)
    expect(await appendSpaceEntry(crypto, held, logs, owner, { kind: 'close' }, 30)).toEqual({
      ok: false,
      error: 'full',
    })
    const past = await craft(owner, held, entries.at(-1) as SpaceEntry, { kind: 'close' })
    expect(await mergeSpace(crypto, held, { entries: [past] }, logs)).toBe(held)

    // The writer keeps the last two numbers for a close and the pin after it.
    const nearly = await mergeSpace(crypto, space, { entries: entries.slice(0, -2) }, logs)
    expect(await appendSpaceEntry(crypto, nearly, logs, owner, await add(ann), 30)).toEqual({
      ok: false,
      error: 'full',
    })
    const closed = await write(nearly, logs, { kind: 'close' }, 31)
    const after = await recovered(logs, 40)
    const pinned = await write(closed.space, after, { kind: 'pin' }, 41, tablet)
    expect(pinned.entry.seq).toBe(MAX_SPACE_ENTRIES)
    expect((await view(pinned.space, after)).status).toBe('closed')
  })

  it('refuses entries and tombs in any other shape', async () => {
    const { logs, space, open } = await cast()
    const named = await craft(owner, space, open, { kind: 'name', name: 'Other' })
    const tomb = await signSpaceTomb(
      owner,
      space,
      { member: ann.id, inc: await bytes16('inc'), by: owner.id, upto: {} },
      20,
    )
    if (tomb === undefined) throw new Error('no tomb')
    const devices = Array.from({ length: 17 }, (_, index) => [fakeSigner(`d${index}`).id, 1])
    for (const entry of [
      { ...named, extra: 1 },
      { ...named, sig: named.sig.toUpperCase() },
      { ...named, prev: named.prev.toUpperCase() },
      { ...named, kind: '__proto__' },
      { ...named, kind: 'constructor' },
      { ...named, v: 'pigeon/device-entry/v1' },
      { ...named, seq: 1.5 },
      { ...named, member: ann.id },
      JSON.parse(`{"__proto__":{"kind":"name"},${JSON.stringify(named).slice(1)}`),
    ])
      expect(await mergeSpace(crypto, space, { entries: [entry] }, logs)).toBe(space)
    for (const bad of [
      { ...tomb, extra: 1 },
      { ...tomb, sig: tomb.sig.toUpperCase() },
      { ...tomb, v: 'pigeon/space-entry/v1' },
      { ...tomb, upto: Object.fromEntries(devices) },
      { ...tomb, upto: JSON.parse('{"__proto__": 1}') },
      { ...tomb, upto: [] },
      { ...tomb, inc: `${tomb.inc}a` },
    ])
      expect(await mergeSpace(crypto, space, { tombs: [bad] }, logs)).toBe(space)
    expect((await mergeSpace(crypto, space, { tombs: [tomb] }, logs)).tombs).toEqual([tomb])
  })

  it('ends an incarnation for good with a tomb, even one that comes before its add', async () => {
    const { logs, space } = await cast()
    const added = await write(space, logs, await add(ann), 20)
    if (added.entry.kind !== 'add') throw new Error('not an add')
    const leave = await signSpaceTomb(
      annPhone,
      space,
      { member: ann.id, inc: added.entry.inc, by: ann.id, upto: { [annPhone.id]: 4 } },
      21,
    )
    // The tomb first, then the add: she is out either way, and stays out as more arrives.
    let held = await mergeSpace(crypto, space, { tombs: [leave] }, logs)
    expect(held.tombs).toHaveLength(1)
    held = await mergeSpace(crypto, held, { entries: [added.entry] }, logs)
    const out = await view(held, logs)
    expect(memberStatus(out, ann.id)).toBe('out')
    expect(out.ended.has(`${ann.id}/${added.entry.inc}`)).toBe(true)
    // Only a new add, with a new incarnation, brings her back.
    const back = await write(held, logs, await add(ann, 'again'), 22)
    expect(memberStatus(await view(back.space, logs), ann.id)).toBe('in')

    const inc = added.entry.inc
    const tombs = await Promise.all([
      // Naming the owner, by someone who is neither the owner nor the member, or from a device
      // not on the signer's list: each counts for nothing. The last is only held pending, in
      // case that device's log is newer than this one (#322).
      signSpaceTomb(owner, space, { member: owner.id, inc, by: owner.id, upto: {} }, 23),
      signSpaceTomb(ben, space, { member: ann.id, inc, by: ben.id, upto: {} }, 23),
      signSpaceTomb(mallory, space, { member: ann.id, inc, by: owner.id, upto: {} }, 23),
    ])
    expect(tombs.slice(0, 2)).toEqual([undefined, undefined])
    const merged = await mergeSpace(crypto, held, { tombs }, logs)
    expect(merged.tombs).toBe(held.tombs)
    expect(merged.pending?.tombs).toEqual([tombs[2]])
  })

  it("counts a removed device's tombs only from before its removal", async () => {
    const { logs, space } = await cast()
    const added = await write(space, logs, await add(ann), 20)
    if (added.entry.kind !== 'add') throw new Error('not an add')
    const removed = await appendDeviceEntry(
      crypto,
      logs.get(owner.id) as DeviceLog,
      owner,
      { kind: 'remove', device: phone.id },
      30,
    )
    if (!removed.ok) throw new Error(removed.error)
    const after = new Map([...logs, [owner.id, removed.log]])
    const inc = added.entry.inc
    const tombAt = async (at: number) =>
      signSpaceTomb(phone, space, { member: ann.id, inc, by: owner.id, upto: {} }, at)
    const late = await mergeSpace(crypto, added.space, { tombs: [await tombAt(30)] }, after)
    expect(late.tombs).toHaveLength(1)
    expect(memberStatus(await view(late, after), ann.id)).toBe('in')
    // Held, but not among the view's tombs: nothing reads it as a removal.
    expect((await view(late, after)).tombs).toEqual([])
    const early = await mergeSpace(crypto, added.space, { tombs: [await tombAt(29)] }, after)
    expect(memberStatus(await view(early, after), ann.id)).toBe('out')
    expect((await view(early, after)).tombs).toEqual(early.tombs)
  })

  it("cuts a departed member's chat: lowest upto per incarnation, highest over incarnations", async () => {
    const { logs, space } = await cast()
    const first = await write(space, logs, await add(ann), 20)
    const second = await write(first.space, logs, await add(ann, 'again'), 21)
    const [one, two] = [first.entry, second.entry].map((entry) =>
      entry.kind === 'add' ? entry.inc : '',
    )
    const tomb = (
      signer: Signer,
      by: PeerId,
      inc: string | undefined,
      upto: Record<PeerId, number>,
    ) => signSpaceTomb(signer, space, { member: ann.id, inc: inc ?? '', by, upto }, 22)
    const tombs = await Promise.all([
      tomb(owner, owner.id, one, { [ann.id]: 9, [annPhone.id]: 3 }),
      tomb(annPhone, ann.id, one, { [ann.id]: 7 }),
      tomb(ann, ann.id, two, { [ann.id]: 5, [annPhone.id]: 6 }),
    ])
    const held = await mergeSpace(crypto, second.space, { tombs }, logs)
    const shown = await view(held, logs)
    expect(memberStatus(shown, ann.id)).toBe('out')
    expect([...(shown.cuts.get(ann.id) ?? [])].sort()).toEqual(
      [
        [ann.id, 7],
        [annPhone.id, 6],
      ].sort(),
    )
    expect(chatCounts(shown, ann.id, ann.id, 7)).toBe(true)
    expect(chatCounts(shown, ann.id, ann.id, 8)).toBe(false)
    expect(chatCounts(shown, ann.id, fakeSigner('ann tablet').id, 1)).toBe(false)
    expect(chatCounts(shown, owner.id, owner.id, 1_000)).toBe(true)
  })

  it("caps each identity's tombs at 1,000, so a member's own can't crowd out the owner's", async () => {
    const { logs, space } = await cast()
    const added = await write(space, logs, await add(ann), 20)
    const junk = []
    for (let index = 0; index <= MAX_SPACE_TOMBS; index += 1)
      junk.push(
        await signSpaceTomb(
          ann,
          space,
          { member: ann.id, inc: await bytes16(`junk ${index}`), by: ann.id, upto: {} },
          21,
        ),
      )
    const flooded = await mergeSpace(crypto, added.space, { tombs: junk }, logs)
    expect(flooded.tombs).toHaveLength(MAX_SPACE_TOMBS)
    const inc = added.entry.kind === 'add' ? added.entry.inc : ''
    const removal = await signSpaceTomb(
      owner,
      space,
      { member: ann.id, inc, by: owner.id, upto: {} },
      22,
    )
    const held = await mergeSpace(crypto, flooded, { tombs: [removal] }, logs)
    expect(memberStatus(await view(held, logs), ann.id)).toBe('out')
  })

  it("waits after a recovery until the new writer pins, and an old writer's add counts for nothing", async () => {
    const { logs, space } = await cast()
    const before = await write(space, logs, await add(ann), 20)
    const after = await recovered(logs, 30)
    const waiting = await view(before.space, after)
    expect(waiting.status).toBe('waiting')
    expect(waiting.members.size).toBe(0)
    expect(await appendSpaceEntry(crypto, before.space, after, tablet, await add(ben), 31)).toEqual(
      {
        ok: false,
        error: 'waiting',
      },
    )
    // The old writer still has its key: what it signs after the recovery counts for nothing.
    const stolen = await write(before.space, logs, await add(mallory), 32)
    let held = await mergeSpace(crypto, before.space, { entries: [stolen.entry] }, after)
    expect(held.entries).toHaveLength(3)
    expect((await view(held, after)).members.has(mallory.id)).toBe(false)
    expect((await view(held, after)).status).toBe('waiting')

    // The new writer pins onto the head it held when it signed the recover.
    const pinned = await write(held, after, { kind: 'pin', after: before.entry.sig }, 33, tablet)
    held = pinned.space
    let open = await view(held, after)
    expect(open.status).toBe('open')
    expect([...open.members.keys()].sort()).toEqual([owner.id, ann.id].sort())
    // And whatever the old writer signs on, past the pin, still counts for nothing.
    const more = await write(stolen.space, logs, await add(ben), 34)
    held = await mergeSpace(crypto, held, { entries: [more.entry] }, after)
    open = await view(held, after)
    expect(open.members.has(mallory.id) || open.members.has(ben.id)).toBe(false)
    expect(open.chain.at(-1)?.kind).toBe('pin')
    // The new writer goes on from its pin.
    const next = await write(held, after, await add(ben), 35, tablet)
    expect((await view(next.space, after)).members.has(ben.id)).toBe(true)
  })

  it('settles forks: the newer epoch first, then the lower signature with all after it', async () => {
    const { logs, space, open } = await cast()
    const a = await craft(owner, space, open, { kind: 'name', name: 'A' })
    const b = await craft(owner, space, open, { kind: 'name', name: 'B' })
    const [low, high] = a.sig < b.sig ? [a, b] : [b, a]
    const afterHigh = await craft(owner, space, high, await add(ann))
    const held = await mergeSpace(crypto, space, { entries: [afterHigh, high, low] }, logs)
    const shown = await view(held, logs)
    expect(shown.chain.map((entry) => entry.sig)).toEqual([open.sig, low.sig])
    expect(shown.members.has(ann.id)).toBe(false)

    // After a recovery the new writer pins twice, once past an old-epoch entry: at the `seq`
    // they share, its pin wins over the old epoch's entry whatever their signatures.
    const after = await recovered(logs, 30)
    const pinLow = await craft(tablet, held, low, { kind: 'pin' }, 1)
    const old = await craft(owner, held, low, { kind: 'name', name: 'Old' })
    const pinOld = await craft(tablet, held, old, { kind: 'pin' }, 1)
    const forked = await mergeSpace(crypto, held, { entries: [pinLow, old, pinOld] }, after)
    const settled = await view(forked, after)
    expect(settled.chain.map((entry) => entry.sig)).toEqual([open.sig, low.sig, pinLow.sig])
  })

  it('pins a closed group too, so one a recovery made wait is closed again', async () => {
    const { logs, space } = await cast()
    const closed = await write(space, logs, { kind: 'close' }, 20)
    const after = await recovered(logs, 30)
    expect((await view(closed.space, after)).status).toBe('waiting')
    const pinned = await write(closed.space, after, { kind: 'pin' }, 31, tablet)
    expect((await view(pinned.space, after)).status).toBe('closed')
    expect(
      await appendSpaceEntry(crypto, pinned.space, after, tablet, { kind: 'pin' }, 32),
    ).toEqual({
      ok: false,
      error: 'not-allowed',
    })
  })

  it('uses each incarnation once and numbers each secret one past the last', async () => {
    const { logs, space, open } = await cast()
    const added = await write(space, logs, await add(ann), 20)
    const reused = await appendSpaceEntry(
      crypto,
      added.space,
      logs,
      owner,
      await add(ben, ann.id),
      21,
    )
    expect(reused).toEqual({ ok: false, error: 'not-allowed' })
    const check = await secretCheck(crypto, await secret('2'))
    for (const change of [
      { kind: 'add', member: ben.id, inc: await bytes16(`inc ${ann.id}`), name: 'Ben' },
      { kind: 'rekey', gen: 2, check },
      { kind: 'add', member: owner.id, inc: await bytes16('owner'), name: 'Me' },
      { kind: 'pin' },
    ] as const) {
      const entry = await craft(owner, added.space, added.entry, change)
      const held = await mergeSpace(crypto, added.space, { entries: [entry] }, logs)
      expect((await view(held, logs)).chain.map((item) => item.sig)).toEqual([
        open.sig,
        added.entry.sig,
      ])
    }
  })
})
