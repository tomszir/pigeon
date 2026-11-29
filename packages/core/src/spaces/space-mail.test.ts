// `mail:space`, Lighthouse statements and space cards, rule by rule (ADR-0067). The model-based
// test in space-mail.property.test.ts plays random histories; these pin each rule to one case.
import { describe, expect, it } from 'vitest'
import {
  appendDeviceEntry,
  type DeviceLog,
  emptyDeviceLog,
  recoverDeviceLog,
  setRecoveryKey,
} from '../devices/device-log.ts'
import { base32Encode, utf8Decode, utf8Encode } from '../encoding/bytes.ts'
import { canonicalBytes, type Json } from '../encoding/canonical.ts'
import type { Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import type { LighthouseAddress } from '../lighthouse/address.ts'
import { bindSealingKey, openMail, sealMail } from '../mail/mail.ts'
import { fakeCrypto, fakeSealCrypto, fakeSigner } from '../testing/testing.ts'
import {
  type LighthouseStatement,
  newerStatement,
  STATEMENT_AHEAD_MS,
  signLighthouses,
  statementBytes,
  statementCounts,
} from './lighthouses.ts'
import {
  appendSpaceEntry,
  memberStatus,
  mergeSpace,
  openSpace,
  type Space,
  type SpaceWrite,
  signSpaceTomb,
  spaceView,
} from './space.ts'
import { SPACE_CARD_BYTES, spaceCards, takeSpaceCards } from './space-card.ts'
import {
  deviceLogHead,
  heardSpace,
  mergeSpaceLog,
  planSpaceMail,
  putBook,
  readSpaceMailBody,
  SPACE_PADS,
  type SpaceHeld,
  type SpaceMailIn,
  type SpacePeer,
  sealingGen,
  spaceRecipients,
  summarizeSpace,
  takeSpaceMail,
} from './space-mail.ts'

const crypto = fakeCrypto
const seal = fakeSealCrypto(3)
const owner = fakeSigner('owner')
const phone = fakeSigner('owner phone')
const tablet = fakeSigner('owner tablet')
const recovery = fakeSigner('recovery')
const ann = fakeSigner('ann')
const annPhone = fakeSigner('ann phone')
const annTablet = fakeSigner('ann tablet')
const ben = fakeSigner('ben')
const mallory = fakeSigner('mallory')
const NOW = 1_000_000

const bytes16 = async (label: string) =>
  base32Encode((await crypto.sha256(utf8Encode(label))).subarray(0, 16))
const secret = (label: string) => crypto.sha256(utf8Encode(`secret ${label}`))
const address = (n: number): LighthouseAddress => ({
  id: fakeSigner(`lighthouse ${n}`).id,
  name: `Lighthouse ${n}`,
  url: `wss://lighthouse-${n}.example.org`,
})
const self = (identity: Signer, device: Signer = identity) => ({
  identity: identity.id,
  device: device.id,
})

async function withDevice(
  log: DeviceLog,
  writer: Signer,
  device: Signer,
  at: number,
  kind: 'add' | 'remove' = 'add',
) {
  const added = await appendDeviceEntry(
    crypto,
    log,
    writer,
    { kind, device: device.id, ...(kind === 'add' ? { name: 'Phone' } : {}) },
    at,
  )
  if (!added.ok) throw new Error(added.error)
  return added.log
}

/** The owner's group with Ann and Ben in, as the owner's writer holds it. */
async function group() {
  const committed = await setRecoveryKey(emptyDeviceLog(owner.id), owner, recovery.id, 1)
  if (committed === undefined) throw new Error('no recovery key')
  const ownerLog = await withDevice(committed, owner, phone, 2)
  const annLog = await withDevice(emptyDeviceLog(ann.id), ann, annPhone, 3)
  const benLog = emptyDeviceLog(ben.id)
  const s0 = await secret('0')
  const opened = await openSpace(
    crypto,
    ownerLog,
    owner,
    { nonce: await bytes16('nonce'), name: 'Book Club', secret: s0 },
    10,
  )
  if (!opened.ok) throw new Error(opened.error)
  let held: SpaceHeld = {
    space: opened.value.space,
    logs: new Map([[owner.id, ownerLog]]),
    books: new Map(),
    secrets: new Map([[0, s0]]),
  }
  for (const [member, log] of [
    [ann, annLog],
    [ben, benLog],
  ] as const) {
    held = await write(held, {
      kind: 'add',
      member: member.id,
      inc: await bytes16(`inc ${member.id}`),
      name: 'Friend',
    })
    held = await mergeSpaceLog(crypto, held, log)
  }
  return { held, ownerLog, annLog, benLog, s0 }
}

async function write(held: SpaceHeld, change: SpaceWrite, signer: Signer = owner, at = 20) {
  const result = await appendSpaceEntry(crypto, held.space, held.logs, signer, change, at)
  if (!result.ok) throw new Error(result.error)
  return { ...held, space: result.value.space }
}

/** The letter `held` plans for `member`'s devices, as `from` of `sender` sends it. */
async function letterFor(
  held: SpaceHeld,
  sender: Signer,
  from: Signer,
  member: PeerId,
  options: { welcome?: boolean; peers?: ReadonlyMap<PeerId, SpacePeer> } = {},
): Promise<SpaceMailIn> {
  const letters = await planSpaceMail(
    crypto,
    held,
    self(sender, from),
    options.peers ?? new Map(),
    {
      welcome: options.welcome === true ? new Set([member]) : new Set(),
    },
  )
  const planned = letters.find((letter) => letter.member === member)
  if (planned === undefined) throw new Error('no letter due')
  return {
    sender: sender.id,
    from: from.id,
    head: deviceLogHead(held.logs.get(sender.id) as DeviceLog),
    body: planned.body,
  }
}

const take = (held: SpaceHeld | undefined, who: Signer, device: Signer, letters: SpaceMailIn[]) =>
  takeSpaceMail(crypto, held, self(who, device), letters, NOW)

const view = (held: SpaceHeld) => spaceView(crypto, held.space, held.logs)
const tombOf = async (signer: Signer, space: Space, member: Signer, by: Signer, at = 30) => {
  const inc = (await spaceView(crypto, space, new Map())).members.get(member.id)?.incs[0]
  return signSpaceTomb(
    signer,
    space,
    { member: member.id, inc: inc ?? (await bytes16(`inc ${member.id}`)), by: by.id, upto: {} },
    at,
  )
}

describe('mail:space', () => {
  it('welcomes a member only with a chain showing them in', async () => {
    const { held } = await group()
    const welcome = await letterFor(held, owner, owner, ann.id, { welcome: true })
    const taken = await take(undefined, ann, ann, [welcome])
    expect(taken.held).toBeDefined()
    const mine = taken.held as SpaceHeld
    expect(memberStatus(await view(mine), ann.id)).toBe('in')
    expect([...mine.secrets.keys()]).toEqual([0])
    expect(taken.heard.get(owner.id)).toBeDefined()

    // The same group, with Ann removed: what the owner then sends Ben welcomes nobody else.
    const removal = await signSpaceTomb(
      owner,
      held.space,
      { member: ann.id, inc: await bytes16(`inc ${ann.id}`), by: owner.id, upto: {} },
      30,
    )
    const space = await mergeSpace(crypto, held.space, { tombs: [removal] }, held.logs)
    const toBen = await letterFor({ ...held, space }, owner, owner, ben.id, { welcome: true })
    expect((await take(undefined, ann, ann, [toBen])).held).toBeUndefined()
  })

  it('opens device logs first, then chains, tombs, secrets and books', async () => {
    const { held, annLog } = await group()
    // The owner's book, and a rekey: Ben, holding only the open and the adds, takes it all in
    // one letter whose log for Ann is newer than his.
    const ownerKey = await bindSealingKey(owner, seal.sealer('owner'))
    const s1 = await secret('1')
    let mine = await putBook(crypto, held, owner.id, { keys: [ownerKey] }, NOW)
    const annNewer = await withDevice(annLog, ann, annTablet, 40)
    mine = await mergeSpaceLog(crypto, mine, annNewer)
    mine = await write(mine, { kind: 'rekey', secret: s1 })
    mine = { ...mine, secrets: new Map([...mine.secrets, [1, s1]]) }
    const bens: SpaceHeld = { ...held }
    const letter = await letterFor(mine, owner, owner, ben.id, { welcome: true })
    const taken = (await take(bens, ben, ben, [letter])).held as SpaceHeld
    expect(taken.logs.get(ann.id)).toEqual(annNewer)
    expect((await view(taken)).gen).toBe(1)
    expect(taken.secrets.get(1)).toEqual(s1)
    expect(taken.books.get(owner.id)?.keys.get(owner.id)).toEqual(ownerKey)
  })

  it('takes a secret only by the check its gen has in the chain', async () => {
    const { held } = await group()
    const s1 = await secret('1')
    let mine = await write(held, { kind: 'rekey', secret: s1 })
    mine = { ...mine, secrets: new Map([...mine.secrets, [1, s1]]) }
    const letter = await letterFor(mine, owner, owner, ben.id, { welcome: true })
    const body = letter.body as Record<string, Json>
    const forged = {
      ...letter,
      body: { ...body, secret: { gen: 1, secret: base32Encode(await secret('forged')) } },
    }
    const bens = (await take(held, ben, ben, [forged])).held as SpaceHeld
    expect((await view(bens)).gen).toBe(1)
    expect(bens.secrets.has(1)).toBe(false)
    expect(((await take(bens, ben, ben, [letter])).held as SpaceHeld).secrets.get(1)).toEqual(s1)
  })

  it('takes nothing from a device that is not on its sender’s log', async () => {
    const { held } = await group()
    const named = await write(held, { kind: 'name', name: 'Readers' })
    const letter = await letterFor(named, owner, owner, ben.id, { welcome: true })
    const taken = await take(held, ben, ben, [{ ...letter, sender: ann.id, from: mallory.id }])
    expect(taken.held).toBe(held)
    expect(taken.heard.size).toBe(0)
  })

  it('takes only their own tombs from a departed member, so a leave reaches everyone', async () => {
    const { held } = await group()
    const leave = (await tombOf(annPhone, held.space, ann, ann)) as NonNullable<
      Awaited<ReturnType<typeof tombOf>>
    >
    const annKey = await bindSealingKey(ann, seal.sealer('ann'))
    // Ann's phone holds her leave, a rename she was sent, and her key.
    let hers = await write(held, { kind: 'name', name: 'Readers' })
    hers = {
      ...hers,
      space: await mergeSpace(crypto, hers.space, { tombs: [leave] }, hers.logs),
    }
    const letters = await planSpaceMail(crypto, hers, self(ann, annPhone), new Map(), {
      fresh: new Set([`t:${leave.sig}`]),
    })
    const toBen = letters.find((letter) => letter.member === ben.id)
    expect(toBen).toBeDefined()
    // She adds the chain she holds, rename and all, and her key: none of it is hers to say now.
    const withMore = {
      ...(toBen?.body as Record<string, Json>),
      chain: hers.space.entries as unknown as Json,
      books: { [ann.id]: { keys: [annKey] } } as unknown as Json,
    }
    const letter: SpaceMailIn = {
      sender: ann.id,
      from: annPhone.id,
      head: deviceLogHead(hers.logs.get(ann.id) as DeviceLog),
      body: withMore,
    }
    const taken = await take(held, ben, ben, [letter])
    const bens = taken.held as SpaceHeld
    expect(memberStatus(await view(bens), ann.id)).toBe('out')
    expect(bens.space.tombs).toEqual([leave])
    // Nothing else of hers: not the rename she carried, not her book, not her summary.
    expect((await view(bens)).name).toBe('Book Club')
    expect(bens.books.has(ann.id)).toBe(false)
    expect(taken.heard.size).toBe(0)
  })

  it('leaves a letter whose sender’s log is newer than the one held', async () => {
    const { held, annLog } = await group()
    const annNewer = await withDevice(annLog, ann, annTablet, 40)
    const hers = await mergeSpaceLog(crypto, held, annNewer)
    // Her letter names her newer log's head, but a relay left the log out.
    const letter = await letterFor(hers, ann, ann, ben.id)
    const withoutLog = { ...letter, body: { ...(letter.body as object), logs: [] } }
    const taken = await take(held, ben, ben, [withoutLog])
    expect(taken.left).toEqual([withoutLog])
    const later = await mergeSpaceLog(crypto, held, annNewer)
    expect((await take(later, ben, ben, [withoutLog])).left).toEqual([])
  })

  it('reads one body shape, padded to 4, 16 or 40 KB', async () => {
    const { held } = await group()
    const letter = await letterFor(held, owner, owner, ann.id, { welcome: true })
    const size = canonicalBytes(letter.body as Json).length
    expect(SPACE_PADS).toContain(size)
    expect(readSpaceMailBody(letter.body)).toBeDefined()
    const body = letter.body as Record<string, Json>
    expect(readSpaceMailBody({ ...body, extra: 1 })).toBeUndefined()
    expect(readSpaceMailBody({ ...body, pad: 'x' })).toBeUndefined()
    expect(readSpaceMailBody({ ...body, summary: {} })).toBeUndefined()
    expect(readSpaceMailBody({ ...body, secret: { gen: 0, secret: 'abc' } })).toBeUndefined()
  })

  it('pages what doesn’t fit into the next letter, and settles with nothing more due', async () => {
    let { held } = await group()
    for (let n = 0; n < 30; n++) held = await write(held, { kind: 'name', name: `Club ${n}` })
    let peers = new Map<PeerId, SpacePeer>()
    let anns: SpaceHeld | undefined
    let annPeers = new Map<PeerId, SpacePeer>()
    for (let round = 0; round < 10; round++) {
      const letters = await planSpaceMail(crypto, held, self(owner), peers, {
        welcome: new Set([ann.id]),
        bytes: 4000,
      })
      const toAnn = letters.find((letter) => letter.member === ann.id)
      for (const letter of letters) peers = new Map([...peers, ...letter.peers])
      if (toAnn === undefined) break
      const taken = await take(anns, ann, ann, [
        {
          sender: owner.id,
          from: owner.id,
          head: deviceLogHead(held.logs.get(owner.id) as DeviceLog),
          body: toAnn.body,
        },
      ])
      anns = taken.held
      if (anns === undefined) continue
      // Ann answers with her summary: the owner hears it.
      const back = await planSpaceMail(crypto, anns, self(ann), annPeers)
      for (const letter of back) annPeers = new Map([...annPeers, ...letter.peers])
      const toOwner = back.find((letter) => letter.member === owner.id)
      if (toOwner !== undefined) {
        const heard = await take(held, owner, owner, [
          {
            sender: ann.id,
            from: ann.id,
            head: deviceLogHead(anns.logs.get(ann.id) as DeviceLog),
            body: toOwner.body,
          },
        ])
        for (const [device, summary] of heard.heard)
          peers.set(device, heardSpace(peers.get(device), summary))
      }
    }
    expect(anns).toBeDefined()
    const theirs = await view(anns as SpaceHeld)
    expect(theirs.chain.map((entry) => entry.sig)).toEqual(
      (await view(held)).chain.map((entry) => entry.sig),
    )
    expect(theirs.name).toBe('Club 29')
  })

  it('seals to a member under the newest gen all their devices are known to hold', async () => {
    let { held } = await group()
    for (const label of ['1', '2'])
      held = await write(held, { kind: 'rekey', secret: await secret(label) })
    const now = await view(held)
    expect(now.gen).toBe(2)
    const known = (entries: [Signer, number][]) =>
      new Map(entries.map(([device, gen]) => [device.id, gen] as const))
    expect(
      sealingGen(
        now,
        held,
        ann.id,
        known([
          [ann, 2],
          [annPhone, 1],
        ]),
      ),
    ).toBe(1)
    expect(
      sealingGen(
        now,
        held,
        ann.id,
        known([
          [ann, 2],
          [annPhone, 2],
        ]),
      ),
    ).toBe(2)
    // A device not heard from counts as holding what its welcome carried: gen 0 for Ann.
    expect(sealingGen(now, held, ann.id, known([[ann, 2]]))).toBe(0)
    // Nobody's word lifts it past the newest gen.
    expect(
      sealingGen(
        now,
        held,
        ann.id,
        known([
          [ann, 9],
          [annPhone, 9],
        ]),
      ),
    ).toBe(2)
    // Added after a rekey, a member's welcome carried that gen.
    const late = fakeSigner('cat')
    held = await write(held, {
      kind: 'add',
      member: late.id,
      inc: await bytes16('cat'),
      name: 'Cat',
    })
    held = await mergeSpaceLog(crypto, held, emptyDeviceLog(late.id))
    expect(sealingGen(await view(held), held, late.id, new Map())).toBe(2)
    // Every live member is a recipient: the owner too, for their other devices.
    const recipients = spaceRecipients(await view(held), held, self(owner))
    expect([...recipients.keys()].sort()).toEqual([owner.id, ann.id, ben.id, late.id].sort())
    expect(recipients.get(owner.id)).toEqual([phone.id])
  })
})

describe('entries and tombs before their signer’s log (#322)', () => {
  it('counts a leave from a member’s new device once that device’s log arrives', async () => {
    const { held, annLog } = await group()
    const leave = await signSpaceTomb(
      annTablet,
      held.space,
      { member: ann.id, inc: await bytes16(`inc ${ann.id}`), by: ann.id, upto: {} },
      50,
    )
    // Ben holds Ann's log from before she linked her tablet.
    const bens = {
      ...held,
      space: await mergeSpace(crypto, held.space, { tombs: [leave] }, held.logs),
    }
    expect(memberStatus(await view(bens), ann.id)).toBe('in')
    expect(bens.space.pending?.tombs).toHaveLength(1)
    // Her newer log arrives, with nothing else: the leave counts, sent once.
    const later = await mergeSpaceLog(crypto, bens, await withDevice(annLog, ann, annTablet, 40))
    expect(memberStatus(await view(later), ann.id)).toBe('out')
    expect(later.space.pending).toBeUndefined()
  })

  it('counts a pin merged before its recover once the owner’s new epoch arrives', async () => {
    const { held, ownerLog } = await group()
    const recovered = await recoverDeviceLog(
      owner.id,
      ownerLog,
      recovery,
      {
        epoch: 1,
        writer: tablet.id,
        keep: [{ device: tablet.id, name: 'Tablet' }],
        next: owner.id,
      },
      60,
    )
    if (recovered === undefined) throw new Error('no recovery')
    const tablets = await mergeSpaceLog(crypto, held, recovered)
    expect((await view(tablets)).status).toBe('waiting')
    const pinned = await write(tablets, { kind: 'pin' }, tablet, 61)
    const pin = pinned.space.entries.find((entry) => entry.kind === 'pin')
    // Ben gets the pin before the recover.
    const bens = {
      ...held,
      space: await mergeSpace(crypto, held.space, { entries: [pin] }, held.logs),
    }
    expect(bens.space.pending?.entries).toEqual([pin])
    expect((await view(bens)).status).toBe('open')
    const later = await mergeSpaceLog(crypto, bens, recovered)
    const after = await view(later)
    expect(after.status).toBe('open')
    expect(after.epoch).toBe(1)
    expect(after.chain.at(-1)).toEqual(pin)
  })

  it('keeps at most 64 pending, the newest', async () => {
    const { held } = await group()
    const tombs = []
    for (let n = 0; n < 70; n++)
      tombs.push(
        await signSpaceTomb(
          fakeSigner(`stranger ${n}`),
          held.space,
          { member: ann.id, inc: await bytes16(`inc ${ann.id}`), by: ann.id, upto: {} },
          n,
        ),
      )
    const space = await mergeSpace(crypto, held.space, { tombs }, held.logs)
    expect(space.pending?.tombs).toHaveLength(64)
    expect(space.pending?.tombs.at(-1)).toEqual(tombs.at(-1))
  })
})

describe('Lighthouse statements', () => {
  it('count from a device active on the identity’s log, at most a day ahead', async () => {
    const annLog = await withDevice(
      await withDevice(emptyDeviceLog(ann.id), ann, annPhone, 3),
      ann,
      annPhone,
      100,
      'remove',
    )
    const list = [address(1), address(2)]
    const sign = async (signer: Signer, changedAt: number, identity = ann.id) =>
      (await signLighthouses(signer, identity, list, changedAt)) as LighthouseStatement
    const counts = (statement: unknown, log: DeviceLog = annLog) =>
      statementCounts(crypto, statement, log, NOW)
    const fine = await sign(ann, NOW)
    const cases: [string, unknown, boolean][] = [
      ['from her first device', fine, true],
      // A removed device's word counts for nothing, however it's dated: else a stolen phone
      // could keep her mail at its Lighthouse until she happened to sign another.
      ['from her phone, dated before its removal', await sign(annPhone, 99), false],
      ['from her phone, at its removal', await sign(annPhone, 100), false],
      ['from her phone, after its removal', await sign(annPhone, NOW), false],
      ['from a device never on her log', await sign(mallory, NOW), false],
      ['for someone else, by her device', await sign(ann, NOW, ben.id), false],
      ['a day ahead', await sign(ann, NOW + STATEMENT_AHEAD_MS), true],
      ['more than a day ahead', await sign(ann, NOW + STATEMENT_AHEAD_MS + 1), false],
      ['with its list changed', { ...fine, list: [address(3)] }, false],
      ['with a field more', { ...fine, note: 'x' }, false],
      ['with an address field more', { ...fine, list: [{ ...address(1), extra: 1 }] }, false],
      ['untyped', { ...fine, v: 'pigeon/lighthouses' }, false],
    ]
    for (const [label, statement, want] of cases)
      expect([label, await counts(statement)]).toEqual([label, want])
    expect(await signLighthouses(ann, ann.id, [1, 2, 3, 4, 5].map(address), NOW)).toBeUndefined()
    // Typed, for one identity and device: the bytes say what they are.
    expect(utf8Decode(statementBytes(fine))).toEqual({
      ok: true,
      value: expect.stringContaining('"v":"pigeon/lighthouses/v1"'),
    })
  })

  it('keeps the newest, then the lower signature', async () => {
    const a = (await signLighthouses(ann, ann.id, [address(1)], 5)) as LighthouseStatement
    const b = (await signLighthouses(annPhone, ann.id, [address(2)], 6)) as LighthouseStatement
    const c = (await signLighthouses(annPhone, ann.id, [address(3)], 5)) as LighthouseStatement
    expect(newerStatement(a, b)).toBe(b)
    expect(newerStatement(b, a)).toBe(b)
    const lower = a.sig < c.sig ? a : c
    expect(newerStatement(a, c)).toBe(lower)
    expect(newerStatement(c, a)).toBe(lower)
  })

  it('reach a book only through checks, and never from another member', async () => {
    const { held } = await group()
    const own = (await signLighthouses(ann, ann.id, [address(1)], NOW)) as LighthouseStatement
    const bens = (await signLighthouses(ben, ann.id, [address(9)], NOW + 1)) as LighthouseStatement
    let book = await putBook(crypto, held, ann.id, { lighthouses: own }, NOW)
    book = await putBook(crypto, book, ann.id, { lighthouses: bens }, NOW)
    expect(book.books.get(ann.id)?.lighthouses).toEqual(own)
  })
})

describe('the space mail kind', () => {
  it('is sealed only with HPKE, its commitment naming the kind', async () => {
    const key = await bindSealingKey(ann, seal.sealer('ann'))
    const letter = {
      kind: 'space',
      sender: owner.id,
      to: ann.id,
      date: '2026-11-28',
      id: 'space-letter-1',
      head: { epoch: 0, seq: 1 },
      at: 1,
      body: {},
    } as const
    const { hpke: _, ...older } = key
    const refused = await sealMail(seal, owner, letter, [older])
    expect(refused).toEqual({ ok: false, error: 'no-hpke' })
    const sealed = await sealMail(seal, owner, letter, [key])
    if (!sealed.ok) throw new Error(sealed.error)
    const expected = { to: ann.id, dates: ['2026-11-28'] }
    const opened = await openMail(crypto, seal, seal.sealer('ann'), sealed.value.blob, {
      ...expected,
      kinds: ['space'],
    })
    expect(opened.ok).toBe(true)
    const asSync = await openMail(crypto, seal, seal.sealer('ann'), sealed.value.blob, {
      ...expected,
      kinds: ['sync'],
    })
    expect(asSync).toEqual({ ok: false, error: 'unexpected' })
  })
})

describe('space cards', () => {
  const card = async (held: SpaceHeld, who: Signer, bytes?: number) =>
    spaceCards(crypto, held, who.id, bytes)
  const takeCards = async (held: SpaceHeld | undefined, cards: unknown[], who: Signer) =>
    takeSpaceCards(crypto, held, cards, who.id, NOW)

  it('go only while you are in, and bring no group back after you left', async () => {
    const { held } = await group()
    const cards = await card(held, ann)
    expect(cards).toHaveLength(1)
    const taken = (await takeCards(undefined, cards, ann)).held as SpaceHeld
    expect(memberStatus(await view(taken), ann.id)).toBe('in')
    expect([...taken.secrets.keys()]).toEqual([0])
    expect(taken.logs.get(owner.id)).toEqual(held.logs.get(owner.id))

    // Her phone leaves: it sends no card, and the card from before doesn't undo the leave.
    const leave = await signSpaceTomb(
      annPhone,
      held.space,
      { member: ann.id, inc: await bytes16(`inc ${ann.id}`), by: ann.id, upto: {} },
      50,
    )
    const left = {
      ...taken,
      space: await mergeSpace(crypto, taken.space, { tombs: [leave] }, taken.logs),
    }
    expect(await card(left, ann)).toEqual([])
    const again = (await takeCards(left, cards, ann)).held as SpaceHeld
    expect(memberStatus(await view(again), ann.id)).toBe('out')
    // And a card for a group someone isn't in starts nothing.
    expect((await takeCards(undefined, cards, mallory)).held).toBeUndefined()
    // A card with its secret swapped keeps no secret for that gen.
    const swapped = {
      ...(cards[0] as Record<string, Json>),
      secret: base32Encode(await secret('x')),
    }
    const none = (await takeCards(undefined, [swapped], ann)).held as SpaceHeld
    expect(none.secrets.size).toBe(0)
  })

  it('go as pages for a long chain, kept until together they show you in', async () => {
    let { held } = await group()
    for (let n = 0; n < 160; n++) held = await write(held, { kind: 'name', name: `Club ${n}` })
    const cat = fakeSigner('cat')
    held = await write(held, {
      kind: 'add',
      member: cat.id,
      inc: await bytes16('cat'),
      name: 'Cat',
    })
    held = await mergeSpaceLog(crypto, held, emptyDeviceLog(cat.id))
    const pages = await card(held, cat)
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages)
      expect(canonicalBytes(page).length).toBeLessThanOrEqual(SPACE_CARD_BYTES)
    // Each page on its own shows nothing yet: they wait for the rest.
    let taken = await takeCards(undefined, [pages[0]], cat)
    expect(taken.held).toBeUndefined()
    for (const page of pages.slice(1))
      taken = await takeCards(undefined, [...taken.left, page], cat)
    const cats = taken.held as SpaceHeld
    expect(memberStatus(await view(cats), cat.id)).toBe('in')
    expect((await view(cats)).name).toBe('Club 159')
  })

  it('carry only the tombs that decide something', async () => {
    const { held } = await group()
    const inc = await bytes16(`inc ${ann.id}`)
    const leaves = []
    for (let n = 0; n < 40; n++)
      leaves.push(
        await signSpaceTomb(
          annPhone,
          held.space,
          { member: ann.id, inc, by: ann.id, upto: { [annPhone.id]: 100 - n } },
          60 + n,
        ),
      )
    const space = await mergeSpace(crypto, held.space, { tombs: leaves }, held.logs)
    const [page] = await card({ ...held, space }, ben)
    expect((page as { tombs: unknown[] }).tombs).toEqual([leaves.at(-1)])
    const bens = (await takeCards(undefined, [page], ben)).held as SpaceHeld
    expect((await view(bens)).cuts).toEqual((await view({ ...held, space })).cuts)
  })
})

describe('after the review', () => {
  it('lets a secret that holds replace one kept under a gen a recovery reused', async () => {
    const { held, ownerLog } = await group()
    // Ben took gen 1 from the old writer, then the owner recovered and the new writer pinned
    // the head before that rekey and rekeyed gen 1 again.
    const stale = await secret('stale 1')
    const fresh = await secret('fresh 1')
    const old = await write(held, { kind: 'rekey', secret: stale })
    let bens: SpaceHeld = { ...old, secrets: new Map([...old.secrets, [1, stale]]) }
    const recovered = await recoverDeviceLog(
      owner.id,
      ownerLog,
      recovery,
      {
        epoch: 1,
        writer: tablet.id,
        keep: [{ device: tablet.id, name: 'Tablet' }],
        next: owner.id,
      },
      60,
    )
    if (recovered === undefined) throw new Error('no recovery')
    const tablets = await mergeSpaceLog(crypto, held, recovered)
    const before = (await view(held)).chain.at(-1)?.sig
    let next = await write(tablets, { kind: 'pin', after: before as string }, tablet, 61)
    next = await write(next, { kind: 'rekey', secret: fresh }, tablet, 62)
    next = { ...next, secrets: new Map([...next.secrets, [1, fresh]]) }
    const letter = await letterFor(next, owner, tablet, ben.id, { welcome: true })
    bens = (await take(bens, ben, ben, [letter])).held as SpaceHeld
    expect((await view(bens)).epoch).toBe(1)
    expect(bens.secrets.get(1)).toEqual(fresh)
  })

  it('passes a waiting group on, so the new writer gets it to pin', async () => {
    const { held, ownerLog } = await group()
    const recovered = await recoverDeviceLog(
      owner.id,
      ownerLog,
      recovery,
      {
        epoch: 1,
        writer: tablet.id,
        keep: [{ device: tablet.id, name: 'Tablet' }],
        next: owner.id,
      },
      60,
    )
    if (recovered === undefined) throw new Error('no recovery')
    const bens = await mergeSpaceLog(crypto, held, recovered)
    expect((await view(bens)).status).toBe('waiting')
    // Ben's letters still go: to the owner's devices, the new writer's among them, with the secret.
    const letters = await planSpaceMail(crypto, bens, self(ben), new Map(), {
      welcome: new Set([owner.id]),
    })
    const toOwner = letters.find((letter) => letter.member === owner.id)
    expect(toOwner?.devices).toEqual([tablet.id])
    expect((toOwner?.body as { secret?: unknown } | undefined)?.secret).toBeDefined()
    const toAnn = letters.find((letter) => letter.member === ann.id)
    expect(toAnn).toBeDefined()
    expect((toAnn?.body as { secret?: unknown } | undefined)?.secret).toBeUndefined()
    const tablets = (
      await take(undefined, owner, tablet, [
        {
          sender: ben.id,
          from: ben.id,
          head: deviceLogHead(bens.logs.get(ben.id) as DeviceLog),
          body: toOwner?.body,
        },
      ])
    ).held as SpaceHeld
    expect(tablets).toBeDefined()
    const pinned = await write(tablets, { kind: 'pin' }, tablet, 61)
    expect((await view(pinned)).status).toBe('open')
  })

  it('welcomes a member whose welcome takes several letters, fetched apart', async () => {
    let { held } = await group()
    for (let n = 0; n < 160; n++) held = await write(held, { kind: 'name', name: `Club ${n}` })
    const cat = fakeSigner('cat')
    held = await write(held, {
      kind: 'add',
      member: cat.id,
      inc: await bytes16('cat'),
      name: 'Cat',
    })
    held = await mergeSpaceLog(crypto, held, emptyDeviceLog(cat.id))
    let peers = new Map<PeerId, SpacePeer>()
    let cats: SpaceHeld | undefined
    let left: SpaceMailIn[] = []
    let pages = 0
    for (let round = 0; round < 10 && cats === undefined; round++) {
      const letters = await planSpaceMail(crypto, held, self(owner), peers, {
        welcome: new Set([cat.id]),
      })
      const toCat = letters.find((letter) => letter.member === cat.id)
      for (const letter of letters) peers = new Map([...peers, ...letter.peers])
      if (toCat === undefined) break
      pages += 1
      const head = deviceLogHead(held.logs.get(owner.id) as DeviceLog)
      const taken = await take(undefined, cat, cat, [
        ...left,
        { sender: owner.id, from: owner.id, head, body: toCat.body },
      ])
      cats = taken.held
      left = [...taken.left]
    }
    expect(pages).toBeGreaterThan(1)
    expect(memberStatus(await view(cats as SpaceHeld), cat.id)).toBe('in')
  })

  it('names device logs only by the owner’s adds, so made-up leavers take no room', async () => {
    const { held } = await group()
    // As many as one body carries beside the three real logs: enough to fill every log slot.
    const strangers = Array.from({ length: 61 }, (_, n) => fakeSigner(`stranger ${n}`))
    const tombs = []
    for (const stranger of strangers)
      tombs.push(
        await signSpaceTomb(
          stranger,
          held.space,
          { member: stranger.id, inc: await bytes16(stranger.id), by: stranger.id, upto: {} },
          5,
        ),
      )
    const letter = await letterFor(held, ann, ann, ben.id, { welcome: true })
    const body = letter.body as Record<string, Json>
    const junk = {
      ...letter,
      body: {
        ...body,
        tombs: tombs as unknown as Json,
        logs: [
          ...(body['logs'] as Json[]),
          ...strangers.map((stranger) => emptyDeviceLog(stranger.id) as unknown as Json),
        ],
      },
    }
    expect(readSpaceMailBody(junk.body)).toBeDefined()
    const bens = (await take(held, ben, ben, [junk])).held as SpaceHeld
    expect([...bens.logs.keys()].sort()).toEqual([owner.id, ann.id, ben.id].sort())
    expect(bens.space.tombs).toEqual([])
    // Someone the owner adds next still gets a log here.
    const cat = fakeSigner('cat')
    let later = await write(bens, {
      kind: 'add',
      member: cat.id,
      inc: await bytes16('cat'),
      name: 'Cat',
    })
    later = await mergeSpaceLog(crypto, later, emptyDeviceLog(cat.id))
    expect(later.logs.has(cat.id)).toBe(true)
  })

  it('keeps device logs and sealing keys in their own fields only', async () => {
    const { held, annLog } = await group()
    const annKey = await bindSealingKey(ann, seal.sealer('ann'))
    const newer = await withDevice(annLog, ann, annTablet, 40)
    const padded = {
      ...newer,
      junk: 'x'.repeat(100),
      entries: newer.entries.map((entry) => ({ ...entry, junk: 1 })),
    }
    const letter = await letterFor(held, ann, ann, ben.id, { welcome: true })
    const body = letter.body as Record<string, Json>
    const altered = {
      ...letter,
      head: deviceLogHead(newer),
      body: {
        ...body,
        logs: [padded as unknown as Json],
        books: { [ann.id]: { keys: [{ ...annKey, junk: 1 } as unknown as Json] } },
      },
    }
    const bens = (await take(held, ben, ben, [altered])).held as SpaceHeld
    expect(bens.logs.get(ann.id)).toEqual(newer)
    expect(bens.books.get(ann.id)).toBeUndefined()
    // Without the HPKE claim, a key is no use for `mail:space`: not kept either.
    const { hpke: _, ...older } = annKey
    expect(
      (await putBook(crypto, bens, ann.id, { keys: [older] }, NOW)).books.get(ann.id),
    ).toBeUndefined()
    const kept = await putBook(crypto, bens, ann.id, { keys: [annKey] }, NOW)
    expect(kept.books.get(ann.id)?.keys.get(ann.id)).toEqual(annKey)
  })

  it('sends a secret only beside every tomb the member is known to lack, carried or not (#332)', async () => {
    const { held } = await group()
    // Ann's devices last said they hold what the owner holds now.
    const before = await summarizeSpace(crypto, held)
    let peers = new Map<PeerId, SpacePeer>(
      [ann, annPhone].map((device) => [device.id, heardSpace(undefined, before)] as const),
    )
    const removal = await signSpaceTomb(
      owner,
      held.space,
      { member: ben.id, inc: await bytes16(`inc ${ben.id}`), by: owner.id, upto: {} },
      30,
    )
    const removed = {
      ...held,
      space: await mergeSpace(crypto, held.space, { tombs: [removal] }, held.logs),
    }
    const toAnn = async (from: SpaceHeld) => {
      const letters = await planSpaceMail(crypto, from, self(owner), peers)
      for (const letter of letters) peers = new Map([...peers, ...letter.peers])
      return letters.find((letter) => letter.member === ann.id)?.body as
        | { tombs: unknown[]; chain: unknown[]; secret?: unknown }
        | undefined
    }
    // The letter carrying the removal is lost.
    expect((await toAnn(removed))?.tombs).toEqual([removal])
    // A rename alone doesn't carry it again: it was carried, and nothing rides on it.
    const renamed = await write(removed, { kind: 'name', name: 'Readers' })
    expect((await toAnn(renamed))?.tombs).toEqual([])
    // The rekey's secret does: Ann's summary still lacks the removal.
    const s1 = await secret('1')
    let rekeyed = await write(renamed, { kind: 'rekey', secret: s1 })
    rekeyed = { ...rekeyed, secrets: new Map([...rekeyed.secrets, [1, s1]]) }
    const body = await toAnn(rekeyed)
    expect(body?.secret).toBeDefined()
    expect(body?.tombs).toEqual([removal])
  })

  it('sends an add only once every tomb the member lacks has gone', async () => {
    let { held } = await group()
    const tombs = []
    for (let n = 0; n < 30; n++)
      tombs.push(
        await signSpaceTomb(
          owner,
          held.space,
          { member: ben.id, inc: await bytes16(`gone ${n}`), by: owner.id, upto: {} },
          40 + n,
        ),
      )
    held = { ...held, space: await mergeSpace(crypto, held.space, { tombs }, held.logs) }
    held = await write(held, { kind: 'name', name: 'Readers' })
    const [first] = await planSpaceMail(crypto, held, self(owner), new Map(), {
      welcome: new Set([ann.id]),
      bytes: 6000,
    }).then((letters) => letters.filter((letter) => letter.member === ann.id))
    const body = first?.body as { tombs: unknown[]; chain: unknown[]; secret?: unknown }
    expect(body.tombs.length).toBeGreaterThan(0)
    expect(body.tombs.length).toBeLessThan(30)
    expect(body.chain).toEqual([])
    expect(body.secret).toBeUndefined()
  })
})
