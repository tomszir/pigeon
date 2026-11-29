// The worker's checks on a push (ADR-0068, What the worker does), one test per row of the
// decision table in bell.ts.
import { describe, expect, it } from 'vitest'
import { base64Decode, base64Encode, utf8Decode, utf8Encode } from '../encoding/bytes.ts'
import type { Signer } from '../identity/crypto.ts'
import { MAX_BELL_BYTES } from '../lighthouse/protocol.ts'
import { fakeCrypto, fakeSealCrypto, fakeSigner } from '../testing/testing.ts'
import {
  type BellContext,
  type BellSpace,
  checkBell,
  MAX_BELL_DEVICES,
  type Ring,
  sealBell,
} from './bell.ts'
import { bindSealingKey, openMail, sealMail } from './mail.ts'
import type { SealCrypto } from './seal-crypto.ts'

const DAY = 24 * 60 * 60 * 1000
const NOON = Date.UTC(2026, 10, 28, 12)

const seal = fakeSealCrypto()
const toms = fakeSigner('toms')
const tomsPhone = fakeSigner('toms-phone')
const mika = fakeSigner('mika')
const mikaPhone = { signer: fakeSigner('mika-phone'), sealer: seal.sealer('mika-phone') }
const ren = fakeSigner('ren')
const renPhone = { signer: fakeSigner('ren-phone'), sealer: seal.sealer('ren-phone') }

const SPACE = 'pair:space-toms-mika'
const ring: Ring = { kind: 'letter', space: SPACE, id: 'letter-0001' }
const spaces = new Map<string, BellSpace>([[SPACE, { name: 'Toms', devices: [tomsPhone.id] }]])

const context = (over: Partial<BellContext> = {}): BellContext => ({
  to: mika.id,
  now: NOON,
  spaces,
  names: true,
  shown: () => false,
  ...over,
})

/** A bell from Toms's phone to Mika's devices, as the push's bytes. */
async function bell(
  options: {
    ring?: Ring
    at?: number
    signer?: Signer
    to?: string
    devices?: Parameters<typeof sealBell>[3]
    seal?: SealCrypto
  } = {},
): Promise<Uint8Array> {
  const sealed = await sealBell(
    options.seal ?? seal,
    options.signer ?? tomsPhone,
    {
      sender: toms.id,
      to: options.to ?? mika.id,
      id: 'bell-0001',
      at: options.at ?? NOON,
      head: { epoch: 0, seq: 1 },
      ring: options.ring ?? ring,
    },
    options.devices ?? [await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)],
  )
  if (!sealed.ok) throw new Error(sealed.error)
  const bytes = base64Decode(sealed.value)
  if (!bytes.ok) throw new Error('bad bell')
  return bytes.value
}

const check = (bytes: Uint8Array, over: Partial<BellContext> = {}, crypto: SealCrypto = seal) =>
  checkBell(fakeCrypto, crypto, mikaPhone.sealer, bytes, context(over))

/** The seal crypto, counting how often a letter's content is opened. */
function counting() {
  let opens = 0
  const counted: SealCrypto = {
    ...seal,
    open: (key, sealed) => {
      opens += 1
      return seal.open(key, sealed)
    },
  }
  return { counted, opens: () => opens }
}

describe('the worker’s checks on a bell', () => {
  it('a bell that opens shows the space’s name, tagged by the space', async () => {
    const verdict = await check(await bell())
    expect(verdict).toEqual({
      show: 'name',
      name: 'Toms',
      tag: SPACE,
      key: JSON.stringify([tomsPhone.id, ring.id]),
      repeat: false,
    })
  })

  it('a letter blob relayed as a push is junk, and nothing inside it is opened', async () => {
    const sealed = await sealMail(
      seal,
      tomsPhone,
      {
        kind: 'letter',
        sender: toms.id,
        to: mika.id,
        date: '2026-11-28',
        id: 'letter-0001',
        head: { epoch: 0, seq: 1 },
        at: NOON,
        body: { log: SPACE, entries: [] },
      },
      [await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)],
    )
    if (!sealed.ok) throw new Error(sealed.error)
    const bytes = base64Decode(sealed.value.blob)
    if (!bytes.ok) throw new Error('bad blob')
    const { counted, opens } = counting()
    expect(await check(bytes.value, {}, counted)).toEqual({ show: 'junk', why: 'kind' })
    expect(opens()).toBe(0)
  })

  it('a bell sealed again to someone else is junk', async () => {
    // Toms signs a bell to Mika; Mika seals the same signed letter again to Ren's phone.
    let signature: Uint8Array | undefined
    const recording: Signer = {
      id: tomsPhone.id,
      sign: async (bytes) => {
        signature = await tomsPhone.sign(bytes)
        return signature
      },
    }
    await bell({ signer: recording })
    const replaying: Signer = { id: tomsPhone.id, sign: async () => signature ?? new Uint8Array() }
    const resealed = await bell({
      signer: replaying,
      devices: [await bindSealingKey(renPhone.signer, renPhone.sealer)],
    })
    const verdict = await checkBell(
      fakeCrypto,
      seal,
      renPhone.sealer,
      resealed,
      context({ to: ren.id }),
    )
    expect(verdict).toEqual({ show: 'junk', why: 'to' })
  })

  it('a bell whose values can’t be read is junk, never a throw', async () => {
    // An `at` past the last date a clock can show.
    const late = await sealMail(
      seal,
      tomsPhone,
      {
        kind: 'bell',
        sender: toms.id,
        to: mika.id,
        date: '2026-11-28',
        id: 'bell-0001',
        head: { epoch: 0, seq: 1 },
        at: 9e15,
        body: { ...ring },
      },
      [await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)],
    )
    if (!late.ok) throw new Error(late.error)
    const lateBytes = base64Decode(late.value.blob)
    if (!lateBytes.ok) throw new Error('bad blob')
    expect(await check(lateBytes.value)).toEqual({ show: 'junk', why: 'malformed' })
    // A number past what a double holds, written into the sealed letter.
    const overflowing: SealCrypto = {
      ...seal,
      seal: (key, data) => {
        const text = utf8Decode(data)
        const swapped = text.ok ? utf8Encode(text.value.replace('"huge"', '1e999')) : data
        return seal.seal(key, swapped)
      },
    }
    const huge = await bell({ seal: overflowing, ring: { ...ring, space: 'huge' } })
    expect(await check(huge)).toEqual({ show: 'junk', why: 'malformed' })
  })

  it('a bad signature is junk', async () => {
    const forger: Signer = { id: tomsPhone.id, sign: fakeSigner('forger').sign }
    expect(await check(await bell({ signer: forger }))).toEqual({ show: 'junk', why: 'signature' })
  })

  it('a bell that doesn’t open for this device, or isn’t a bell at all, is junk', async () => {
    const forRen = await bell({ devices: [await bindSealingKey(renPhone.signer, renPhone.sealer)] })
    expect(await check(forRen)).toEqual({ show: 'junk', why: 'unopened' })
    expect(await check(utf8Encode('not a bell'))).toEqual({ show: 'junk', why: 'malformed' })
    expect(await check(new Uint8Array())).toEqual({ show: 'junk', why: 'malformed' })
  })

  it('a bell in the older wrap form is junk: only HPKE names its kind', async () => {
    const { hpke: _, ...older } = await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)
    const sealed = await sealMail(
      seal,
      tomsPhone,
      {
        kind: 'bell',
        sender: toms.id,
        to: mika.id,
        date: '2026-11-28',
        id: 'bell-0001',
        head: { epoch: 0, seq: 1 },
        at: NOON,
        body: { ...ring },
      },
      [older],
    )
    if (!sealed.ok) throw new Error(sealed.error)
    const bytes = base64Decode(sealed.value.blob)
    if (!bytes.ok) throw new Error('bad blob')
    expect(await check(bytes.value)).toEqual({ show: 'junk', why: 'malformed' })
  })

  it('an unknown space or signer shows plain text, never junk', async () => {
    const otherSpace = await bell({ ring: { kind: 'letter', space: 'pair:someone', id: ring.id } })
    expect(await check(otherSpace)).toMatchObject({
      show: 'plain',
      why: 'unknown',
      tag: 'pair:someone',
    })
    // Toms's laptop, linked since the page last wrote the table.
    const laptop = await bell({ signer: fakeSigner('toms-laptop') })
    expect(await check(laptop)).toMatchObject({ show: 'plain', why: 'unknown', tag: SPACE })
    // A space whose name is an object's own property name is still only a key.
    const proto = await bell({ ring: { kind: 'letter', space: 'constructor', id: ring.id } })
    expect(await check(proto)).toMatchObject({ show: 'plain', why: 'unknown' })
  })

  it('a group’s bell names its space and who wrote, by the signing device in the table', async () => {
    const GROUP = 'space:book-club'
    const renLaptop = fakeSigner('ren-laptop')
    const group = new Map<string, BellSpace>([
      [
        GROUP,
        {
          name: 'Book Club',
          devices: [tomsPhone.id, renLaptop.id],
          writers: new Map([
            [tomsPhone.id, 'Toms'],
            [renLaptop.id, ''],
          ]),
        },
      ],
    ])
    const groupRing: Ring = { kind: 'letter', space: GROUP, id: 'letter-0002' }
    expect(await check(await bell({ ring: groupRing }), { spaces: group })).toMatchObject({
      show: 'name',
      name: 'Book Club',
      writer: 'Toms',
      tag: GROUP,
    })
    // A writer the table names no one for: the group's name, and no one's.
    const unnamed = await check(await bell({ ring: groupRing, signer: renLaptop }), {
      spaces: group,
    })
    expect(unnamed).toMatchObject({ show: 'name', name: 'Book Club', writer: '' })
    // A friend's chat names no writer: its name is theirs.
    expect(await check(await bell())).not.toHaveProperty('writer')
    // A device off the group's list, a removed one or a non-member's: plain, whatever it signs.
    const off = await bell({ ring: groupRing, signer: fakeSigner('removed-phone') })
    expect(await check(off, { spaces: group })).toMatchObject({ show: 'plain', why: 'unknown' })
  })

  it('a bell dated more than two days off shows plain text', async () => {
    for (const at of [NOON - 2 * DAY - 1, NOON + 2 * DAY + 1])
      expect(await check(await bell({ at }))).toMatchObject({ show: 'plain', why: 'dated' })
    for (const at of [NOON - 2 * DAY, NOON + 2 * DAY])
      expect(await check(await bell({ at }))).toMatchObject({ show: 'name', name: 'Toms' })
  })

  it('an invite shows plain text, tagged by the asker', async () => {
    const invite = await bell({ ring: { kind: 'invite', id: 'invite-0001' } })
    expect(await check(invite)).toEqual({
      show: 'plain',
      why: 'invite',
      tag: toms.id,
      key: JSON.stringify([tomsPhone.id, 'invite-0001']),
      repeat: false,
    })
  })

  it('a repeat shows what it showed before, marked as a repeat', async () => {
    const bytes = await bell()
    const first = await check(bytes)
    if (first.show !== 'name') throw new Error('not shown')
    const shown = new Set([first.key])
    // Put again: another bell for the same letter, with an id of its own.
    const again = await check(await bell({ at: NOON + 60_000 }), { shown: (key) => shown.has(key) })
    expect(again).toEqual({ ...first, repeat: true })
    // A repeat of a bell that shows plain text is still plain, and still no junk.
    const invite = await bell({ ring: { kind: 'invite', id: 'invite-0001' } })
    expect(await check(invite, { shown: () => true })).toMatchObject({
      show: 'plain',
      why: 'invite',
      repeat: true,
    })
  })

  it('shows plain text with Show Names off', async () => {
    expect(await check(await bell(), { names: false })).toMatchObject({
      show: 'plain',
      why: 'names-off',
      tag: SPACE,
    })
  })

  it('takes one shape of body: an extra field, or a space on an invite, is junk', async () => {
    // Sealed by hand: sealBell makes only the two shapes.
    const odd = async (body: Record<string, unknown>, date = '2026-11-28') => {
      const sealed = await sealMail(
        seal,
        tomsPhone,
        {
          kind: 'bell',
          sender: toms.id,
          to: mika.id,
          date,
          id: 'bell-0001',
          head: { epoch: 0, seq: 1 },
          at: NOON,
          body: body as never,
        },
        [await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)],
      )
      if (!sealed.ok) throw new Error(sealed.error)
      const bytes = base64Decode(sealed.value.blob)
      if (!bytes.ok) throw new Error('bad blob')
      return check(bytes.value)
    }
    const junk = { show: 'junk', why: 'malformed' }
    expect(await odd({ ...ring })).toMatchObject({ show: 'name' })
    expect(await odd({ ...ring, text: 'hi' })).toEqual(junk)
    expect(await odd({ kind: 'invite', space: SPACE, id: ring.id })).toEqual(junk)
    expect(await odd({ kind: 'letter', id: ring.id })).toEqual(junk)
    expect(await odd({ kind: 'receipt', id: ring.id })).toEqual(junk)
    expect(await odd({ ...ring, id: 'short' })).toEqual(junk)
    expect(await odd({ ...ring, space: '' })).toEqual(junk)
    expect(await odd({ ...ring, space: 'x'.repeat(129) })).toEqual(junk)
    // Dated a day other than the one its `at` falls on.
    expect(await odd({ ...ring }, '2026-11-27')).toEqual(junk)
  })
})

describe('sealing a bell', () => {
  it('seals to the first 8 devices that open HPKE, and fits a put', async () => {
    const phones = Array.from({ length: MAX_BELL_DEVICES + 1 }, (_, i) => ({
      signer: fakeSigner(`mika-${i}`),
      sealer: seal.sealer(`mika-${i}`),
    }))
    const { hpke: _, ...older } = await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)
    const keys = [
      older,
      ...(await Promise.all(phones.map((p) => bindSealingKey(p.signer, p.sealer)))),
    ]
    const bytes = await bell({ devices: keys })
    expect(bytes.length).toBeLessThanOrEqual(MAX_BELL_BYTES)
    const text = utf8Decode(bytes)
    if (!text.ok) throw new Error('bad bell')
    const outer = JSON.parse(text.value)
    expect(outer.v).toBe(2)
    expect(outer.wraps).toHaveLength(MAX_BELL_DEVICES)
    const opens = async (sealer: (typeof phones)[number]['sealer']) =>
      (await checkBell(fakeCrypto, seal, sealer, bytes, context())).show
    for (const phone of phones.slice(0, MAX_BELL_DEVICES))
      expect(await opens(phone.sealer)).toBe('name')
    expect(await opens(phones[MAX_BELL_DEVICES]?.sealer ?? mikaPhone.sealer)).toBe('junk')
    expect(await opens(mikaPhone.sealer)).toBe('junk')
  })

  it('seals to no one when no device opens HPKE', async () => {
    const { hpke: _, ...older } = await bindSealingKey(mikaPhone.signer, mikaPhone.sealer)
    const sealed = await sealBell(
      seal,
      tomsPhone,
      { sender: toms.id, to: mika.id, id: 'bell-0001', at: NOON, head: { epoch: 0, seq: 1 }, ring },
      [older],
    )
    expect(sealed).toEqual({ ok: false, error: 'no-devices' })
  })

  it('commits to its kind, so a bell put as mail never opens as a letter', async () => {
    const bytes = await bell()
    const opened = await openMail(fakeCrypto, seal, mikaPhone.sealer, base64Encode(bytes), {
      to: mika.id,
      kinds: ['letter', 'invite'],
      dates: ['2026-11-28'],
    })
    expect(opened).toEqual({ ok: false, error: 'unexpected' })
  })
})
