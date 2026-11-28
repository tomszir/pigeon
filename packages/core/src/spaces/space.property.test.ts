// Model-based test of a group's space chain and tombs (ADR-0067, Model). Each run plays a random
// history the way an owner, their devices and the members would: adds and re-adds, renames,
// rekeys and close by the owner's list writer; tombs from the owner's devices and the member's;
// backdated tombs from devices since removed; owner recoveries and the new writer's pin; a stolen
// old writer signing after a recovery; and the writer's own forks (a copied profile).
//
// A model follows the same history in ADR-0067's tables, with no signatures: the group is
// `waiting`, `open` or `closed`, and each member `out`, `in` or `closed`. An observer that holds
// everything signed so far has to show what the model says after every step. Then everything
// signed is merged into fresh devices in random orders and pieces, and every step of the way is
// checked against invariants 1 (converges), 2 (only the newest epoch's writer widens), 3 (ends are
// final) and 5 (no secret in an entry). Every key signs with the test fakes, so a run stays fast.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  appendDeviceEntry,
  type DeviceLog,
  deviceState,
  emptyDeviceLog,
  recoverDeviceLog,
  setRecoveryKey,
} from '../devices/device-log.ts'
import { base32Encode, base64Encode, hexEncode, utf8Encode } from '../encoding/bytes.ts'
import type { Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import { fakeCrypto, fakeSigner } from '../testing/testing.ts'
import {
  appendSpaceEntry,
  memberStatus,
  mergeSpace,
  openSpace,
  type Space,
  type SpaceLogs,
  type SpaceView,
  type SpaceWrite,
  secretHolds,
  signSpaceTomb,
  spaceView,
} from './space.ts'
import { type SpaceEntry, type SpaceTomb, secretCheck } from './space-entry.ts'

const crypto = fakeCrypto

// The cast. The owner's first device writes epoch 0; `phone` and `desktop` join it; each
// recovery hands the list to a fresh device. Members have a second device each; `mallory` is no
// one's friend, and only a stolen writer ever names her.
const owner = fakeSigner('owner')
const phone = fakeSigner('owner phone')
const desktop = fakeSigner('owner desktop')
const recoveredWriters = [fakeSigner('owner tablet'), fakeSigner('owner laptop')]
const recoveryKeys = [0, 1, 2, 3].map((index) => fakeSigner(`recovery ${index}`))
const members = ['ann', 'ben', 'cat'].map((name) => ({
  first: fakeSigner(name),
  second: fakeSigner(`${name} phone`),
}))
const mallory = fakeSigner('mallory')
const ownerDevices = [owner, phone, desktop, ...recoveredWriters]

const signerOf = (id: PeerId): Signer => {
  const all = [...ownerDevices, ...members.flatMap((m) => [m.first, m.second]), mallory]
  const signer = all.find((candidate) => candidate.id === id)
  if (signer === undefined) throw new Error('no such device')
  return signer
}
const pick = <T>(list: readonly T[], index: number): T | undefined =>
  list.length === 0 ? undefined : list[index % list.length]

type StolenWhat = 'add-outsider' | 'add-member' | 'name' | 'rekey' | 'close' | 'pin'

type Op =
  | { readonly kind: 'add'; readonly member: number }
  | { readonly kind: 'name' }
  | { readonly kind: 'rekey' }
  | { readonly kind: 'close' }
  | {
      readonly kind: 'tomb'
      readonly member: number
      readonly inc: number
      readonly leave: boolean
      readonly device: number
      readonly upto: readonly number[]
    }
  | {
      readonly kind: 'backdated'
      readonly member: number
      readonly inc: number
      readonly leave: boolean
      readonly device: number
      readonly counts: boolean
    }
  | { readonly kind: 'remove-device'; readonly leave: boolean; readonly member: number }
  | { readonly kind: 'recover' }
  | { readonly kind: 'pin' }
  | { readonly kind: 'stolen'; readonly what: StolenWhat; readonly member: number }
  | { readonly kind: 'fork'; readonly what: 'name' | 'add'; readonly member: number }

/** A chain entry as the model knows it: what it does, and the signature it's settled by. */
interface ModelEntry {
  readonly key: string
  readonly epoch: number
  readonly kind: SpaceEntry['kind']
  readonly member?: PeerId
  readonly inc?: string
  readonly name?: string
  readonly gen?: number
}

interface ModelTomb {
  readonly member: PeerId
  readonly inc: string
  readonly device: PeerId
  readonly at: number
  readonly upto: ReadonlyMap<PeerId, number>
}

/** The history as ADR-0067 says it should read: the counting chain, the owner's epoch, tombs. */
interface Model {
  chain: ModelEntry[]
  epoch: number
  readonly tombs: ModelTomb[]
  /** When each removed device was removed, as the device logs date it. */
  readonly removedAt: Map<PeerId, number>
  /** Every secret the owner's writer made, by `gen`. */
  readonly secrets: Map<number, Uint8Array>
}

interface Expected {
  readonly status: SpaceView['status']
  readonly members: ReadonlyMap<PeerId, readonly string[]>
  readonly name: string
  readonly gen: number
  readonly ended: ReadonlySet<string>
  readonly cuts: ReadonlyMap<PeerId, ReadonlyMap<PeerId, number>>
}

/** What the model's tables say a device holding everything shows. */
function expected(model: Model): Expected {
  const last = model.chain.at(-1)
  const waiting = last === undefined || last.epoch !== model.epoch
  const counting = model.tombs.filter((tomb) => {
    const removed = model.removedAt.get(tomb.device)
    return removed === undefined || tomb.at < removed
  })
  const ended = new Set(counting.map((tomb) => `${tomb.member}/${tomb.inc}`))
  const live = new Map<PeerId, string[]>()
  let name = ''
  let gen = -1
  let closed = false
  if (!waiting) {
    live.set(owner.id, [])
    for (const entry of model.chain) {
      if (entry.name !== undefined && entry.kind !== 'add') name = entry.name
      if (entry.gen !== undefined) gen = entry.gen
      if (entry.kind === 'close') closed = true
      if (entry.kind !== 'add' || entry.member === undefined || entry.inc === undefined) continue
      if (ended.has(`${entry.member}/${entry.inc}`)) continue
      live.set(entry.member, [...(live.get(entry.member) ?? []), entry.inc].sort())
    }
  }
  // The cut, from the tombs alone: lowest `upto` per incarnation and device, then the highest of
  // those over the member's incarnations. Only for members with no live incarnation.
  const cuts = new Map<PeerId, Map<PeerId, number>>()
  for (const member of new Set(counting.map((tomb) => tomb.member))) {
    if (live.has(member)) continue
    const perInc = new Map<string, Map<PeerId, number>>()
    for (const tomb of counting.filter((item) => item.member === member)) {
      const lowest = perInc.get(tomb.inc) ?? new Map<PeerId, number>()
      for (const [device, seq] of tomb.upto)
        lowest.set(device, Math.min(lowest.get(device) ?? Number.POSITIVE_INFINITY, seq))
      perInc.set(tomb.inc, lowest)
    }
    const cut = new Map<PeerId, number>()
    for (const lowest of perInc.values())
      for (const [device, seq] of lowest) cut.set(device, Math.max(cut.get(device) ?? -1, seq))
    cuts.set(member, cut)
  }
  return {
    status: waiting ? 'waiting' : closed ? 'closed' : 'open',
    members: live,
    name: waiting ? '' : name,
    gen: waiting ? -1 : gen,
    ended,
    cuts,
  }
}

const sortedMap = <T>(map: ReadonlyMap<string, T>) =>
  [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

/** A view in the model's terms, so the two compare as plain values. */
function shown(view: SpaceView): Expected {
  return {
    status: view.status,
    members: new Map(
      [...view.members.values()].map((member) => [member.member, [...member.incs].sort()]),
    ),
    name: view.name,
    gen: view.gen,
    ended: view.ended,
    cuts: view.cuts,
  }
}

const plain = (value: Expected) => ({
  status: value.status,
  members: sortedMap(value.members),
  name: value.name,
  gen: value.gen,
  ended: [...value.ended].sort(),
  cuts: sortedMap(value.cuts).map(([member, cut]) => [member, sortedMap(cut)]),
})

/** A stolen writer: a device a recovery took the list from, with what it held then. */
interface Stolen {
  readonly signer: Signer
  held: Space
  readonly logs: SpaceLogs
}

interface World {
  readonly model: Model
  /** Everything signed, in the order it was signed. */
  readonly entries: SpaceEntry[]
  readonly tombs: SpaceTomb[]
  /** Signatures of what stolen writers signed after their recovery. */
  readonly stolen: Set<string>
  /** Every secret anyone made, the stolen writers' too. */
  readonly secrets: Uint8Array[]
  readonly logs: SpaceLogs
  readonly observer: Space
  /** The model's view after each step, and the observer's. */
  readonly steps: readonly { readonly want: Expected; readonly got: Expected }[]
}

const keyOf = (entry: SpaceEntry) => entry.sig

const modelEntry = (entry: SpaceEntry): ModelEntry => ({
  key: keyOf(entry),
  epoch: entry.epoch,
  kind: entry.kind,
  ...(entry.kind === 'add' ? { member: entry.member, inc: entry.inc, name: entry.name } : {}),
  ...(entry.kind === 'name' || entry.kind === 'open' ? { name: entry.name } : {}),
  ...(entry.kind === 'rekey' ? { gen: entry.gen } : {}),
  ...(entry.kind === 'open' ? { gen: 0 } : {}),
})

/** 16 fresh bytes in base32, as an incarnation or nonce is made. */
async function fresh(label: string): Promise<string> {
  return base32Encode((await crypto.sha256(utf8Encode(label))).subarray(0, 16))
}
const secretOf = async (label: string) => crypto.sha256(utf8Encode(`secret ${label}`))

async function setup() {
  let ownerLog = emptyDeviceLog(owner.id)
  ownerLog = (await setRecoveryKey(ownerLog, owner, pickKey(1).id, 1)) ?? ownerLog
  for (const [index, device] of [phone, desktop].entries()) {
    const added = await appendDeviceEntry(
      crypto,
      ownerLog,
      owner,
      { kind: 'add', device: device.id, name: `Device ${index}` },
      2 + index,
    )
    if (!added.ok) throw new Error(added.error)
    ownerLog = added.log
  }
  const logs = new Map<PeerId, DeviceLog>([[owner.id, ownerLog]])
  for (const [index, member] of members.entries()) {
    const added = await appendDeviceEntry(
      crypto,
      emptyDeviceLog(member.first.id),
      member.first,
      { kind: 'add', device: member.second.id, name: 'Phone' },
      5 + index,
    )
    if (!added.ok) throw new Error(added.error)
    logs.set(member.first.id, added.log)
  }
  return logs
}

function pickKey(index: number): Signer {
  const key = recoveryKeys[index]
  if (key === undefined) throw new Error('no such recovery key')
  return key
}

async function play(ops: readonly Op[]): Promise<World> {
  const logs = await setup()
  const secret0 = await secretOf('open')
  const opened = await openSpace(
    crypto,
    logs.get(owner.id) as DeviceLog,
    owner,
    { nonce: await fresh('nonce'), name: 'Book Club', secret: secret0 },
    10,
  )
  if (!opened.ok) throw new Error(opened.error)
  const model: Model = {
    chain: [modelEntry(opened.value.entry)],
    epoch: 0,
    tombs: [],
    removedAt: new Map(),
    secrets: new Map([[0, secret0]]),
  }
  const world = {
    model,
    entries: [opened.value.entry],
    tombs: [] as SpaceTomb[],
    stolen: new Set<string>(),
    secrets: [secret0],
    logs,
    observer: opened.value.space,
    steps: [] as { want: Expected; got: Expected }[],
  }
  let writer: Signer = owner
  /** The writer's own copy: what it signed, and nothing it wasn't sent. */
  let held = opened.value.space
  const stolen: Stolen[] = []
  let recoveries = 0

  const take = async (entries: readonly SpaceEntry[], tombs: readonly SpaceTomb[]) => {
    world.entries.push(...entries)
    world.tombs.push(...tombs)
    world.observer = await mergeSpace(crypto, world.observer, { entries, tombs }, logs)
  }
  const write = async (change: SpaceWrite, at: number) => {
    const result = await appendSpaceEntry(crypto, held, logs, writer, change, at)
    if (!result.ok) return undefined
    held = result.value.space
    await take([result.value.entry], [])
    return result.value.entry
  }
  const logOf = (id: PeerId) => {
    const log = logs.get(id)
    if (log === undefined) throw new Error('no log')
    return log
  }
  const status = () => expected(model).status
  const incsOf = (member: PeerId) =>
    world.entries.flatMap((entry) =>
      entry.kind === 'add' && entry.member === member && !world.stolen.has(entry.sig)
        ? [entry.inc]
        : [],
    )

  for (const [index, op] of ops.entries()) {
    const at = 100 + index * 10
    switch (op.kind) {
      case 'add':
      case 'name':
      case 'rekey':
      case 'close': {
        if (status() !== 'open') break
        const member = pick(members, op.kind === 'add' ? op.member : 0)?.first.id ?? ''
        const change: SpaceWrite =
          op.kind === 'add'
            ? { kind: 'add', member, inc: await fresh(`inc ${at}`), name: `Member ${at}` }
            : op.kind === 'name'
              ? { kind: 'name', name: `Group ${at}` }
              : op.kind === 'rekey'
                ? { kind: 'rekey', secret: await secretOf(`${at}`) }
                : { kind: 'close' }
        const entry = await write(change, at)
        if (entry === undefined) throw new Error(`the writer couldn't ${op.kind}`)
        model.chain.push(modelEntry(entry))
        if (change.kind === 'rekey' && entry.kind === 'rekey') {
          model.secrets.set(entry.gen, change.secret)
          world.secrets.push(change.secret)
        }
        break
      }
      case 'tomb':
      case 'backdated': {
        const target = pick(members, op.member)
        if (target === undefined) break
        const by = op.leave ? target.first.id : owner.id
        const byLog = logOf(by)
        let device: PeerId | undefined
        let tombAt = at
        if (op.kind === 'tomb') {
          device = pick([...deviceState(byLog).active.keys()].sort(), op.device)
        } else {
          const removed = [...deviceState(byLog).removedAt.entries()].sort(([a], [b]) =>
            a < b ? -1 : 1,
          )
          const chosen = pick(removed, op.device)
          if (chosen === undefined) break
          device = chosen[0]
          tombAt = op.counts ? chosen[1] - 1 : chosen[1] + (op.device % 3)
        }
        if (device === undefined) break
        const incs = incsOf(target.first.id)
        const inc = pick(incs, op.inc) ?? (await fresh(`never added ${at}`))
        const devices = [target.first.id, target.second.id]
        const upto = Object.fromEntries(
          (op.kind === 'tomb' ? op.upto : [op.inc % 7]).map((seq, i) => [devices[i % 2], seq]),
        ) as Record<PeerId, number>
        const tomb = await signSpaceTomb(
          signerOf(device),
          held,
          { member: target.first.id, inc, by, upto },
          tombAt,
        )
        if (tomb === undefined) throw new Error('a tomb was refused')
        await take([], [tomb])
        model.tombs.push({
          member: target.first.id,
          inc,
          device,
          at: tombAt,
          upto: new Map(Object.entries(upto)),
        })
        break
      }
      case 'remove-device': {
        const target = pick(members, op.member)
        if (target === undefined) break
        const identity = op.leave ? target.first.id : owner.id
        const log = logOf(identity)
        const state = deviceState(log)
        const device = [...state.active.keys()].sort().find((id) => id !== state.writer)
        if (device === undefined) break
        const removed = await appendDeviceEntry(
          crypto,
          log,
          signerOf(state.writer),
          { kind: 'remove', device },
          at,
        )
        if (!removed.ok) throw new Error(removed.error)
        logs.set(identity, removed.log)
        model.removedAt.set(device, at)
        break
      }
      case 'recover': {
        const next = recoveredWriters[recoveries]
        if (next === undefined) break
        const log = logOf(owner.id)
        const state = deviceState(log)
        const epoch = state.epoch + 1
        const recovered = await recoverDeviceLog(
          owner.id,
          log,
          pickKey(epoch),
          {
            epoch,
            writer: next.id,
            keep: [{ device: next.id, name: 'New' }],
            next: pickKey(epoch + 1).id,
          },
          at,
        )
        if (recovered === undefined) throw new Error('no recovery')
        // The writer it replaces still holds its key and its copy: the thief has both.
        stolen.push({ signer: writer, held, logs: new Map(logs) })
        logs.set(owner.id, recovered)
        for (const device of state.active.keys())
          if (device !== next.id && !model.removedAt.has(device)) model.removedAt.set(device, at)
        model.epoch = epoch
        recoveries += 1
        // The new writer held the group when it signed the recover: it has the old copy.
        writer = next
        break
      }
      case 'pin': {
        if (status() !== 'waiting') break
        const head = model.chain.at(-1)
        if (head === undefined) break
        const entry = await write({ kind: 'pin', after: head.key }, at)
        if (entry === undefined) throw new Error("the new writer couldn't pin")
        model.chain.push(modelEntry(entry))
        break
      }
      case 'stolen': {
        const thief = stolen.at(op.member % Math.max(stolen.length, 1))
        if (thief === undefined) break
        const member = pick(members, op.member)?.first.id ?? ''
        const secret = await secretOf(`stolen ${at}`)
        const change: SpaceWrite =
          op.what === 'add-outsider'
            ? { kind: 'add', member: mallory.id, inc: await fresh(`stolen ${at}`), name: 'M' }
            : op.what === 'add-member'
              ? { kind: 'add', member, inc: await fresh(`stolen ${at}`), name: 'Again' }
              : op.what === 'name'
                ? { kind: 'name', name: `Stolen ${at}` }
                : op.what === 'rekey'
                  ? { kind: 'rekey', secret }
                  : op.what === 'pin'
                    ? { kind: 'pin' }
                    : { kind: 'close' }
        const result = await appendSpaceEntry(
          crypto,
          thief.held,
          thief.logs,
          thief.signer,
          change,
          at,
        )
        if (!result.ok) break
        thief.held = result.value.space
        world.stolen.add(result.value.entry.sig)
        if (change.kind === 'rekey') world.secrets.push(secret)
        await take([result.value.entry], [])
        break
      }
      case 'fork': {
        // A second copy of the writer's key (a copied profile) signs from before the last entry.
        if (status() !== 'open') break
        const last = model.chain.at(-1)
        const before = model.chain.at(-2)
        if (last === undefined || before === undefined) break
        if (last.kind === 'close' || last.kind === 'pin' || last.epoch !== before.epoch) break
        const seq = model.chain.length
        const stale = {
          ...held,
          entries: held.entries.filter((entry) => entry.epoch !== last.epoch || entry.seq < seq),
        }
        const member = pick(members, op.member)?.first.id ?? ''
        const change: SpaceWrite =
          op.what === 'name'
            ? { kind: 'name', name: `Fork ${at}` }
            : { kind: 'add', member, inc: await fresh(`fork ${at}`), name: 'Forked' }
        const result = await appendSpaceEntry(crypto, stale, logs, writer, change, at)
        if (!result.ok) throw new Error(`the fork was refused: ${result.error}`)
        const entry = result.value.entry
        if (entry.seq !== seq) throw new Error('the fork is not at the last entry')
        held = await mergeSpace(crypto, held, { entries: [entry] }, logs)
        await take([entry], [])
        // Within one epoch the lower signature wins, with everything after it.
        if (entry.sig < last.key) model.chain[model.chain.length - 1] = modelEntry(entry)
        break
      }
    }
    world.steps.push({
      want: expected(model),
      got: shown(await spaceView(crypto, world.observer, logs)),
    })
  }
  return world
}

const memberIndex = fc.nat(2)
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('add' as const), member: memberIndex }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('name' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('rekey' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('close' as const) }) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('tomb' as const),
      member: memberIndex,
      inc: fc.nat(),
      leave: fc.boolean(),
      device: fc.nat(),
      upto: fc.array(fc.nat(30), { maxLength: 2 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('backdated' as const),
      member: memberIndex,
      inc: fc.nat(),
      leave: fc.boolean(),
      device: fc.nat(),
      counts: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('remove-device' as const),
      leave: fc.boolean(),
      member: memberIndex,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('recover' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('pin' as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('stolen' as const),
      what: fc.constantFrom<StolenWhat>(
        'add-outsider',
        'add-member',
        'name',
        'rekey',
        'close',
        'pin',
      ),
      member: fc.nat(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('fork' as const),
      what: fc.constantFrom<'name' | 'add'>('name', 'add'),
      member: memberIndex,
    }),
  },
)
const history = fc.array(op, { minLength: 1, maxLength: 30 })

/** How everything signed reaches fresh devices: in which order, and in pieces of what size. */
const delivery = fc.record({
  order: fc.array(fc.nat(), { maxLength: 24 }),
  pieces: fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 8 }),
})
type Delivery = typeof delivery extends fc.Arbitrary<infer T> ? T : never

const shuffled = <T>(list: readonly T[], order: readonly number[]): T[] => {
  const out = [...list]
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = (order[index % Math.max(order.length, 1)] ?? 0) % (index + 1)
    const swap = out[index] as T
    out[index] = out[other] as T
    out[other] = swap
  }
  return out
}

type Item = { readonly entry: SpaceEntry } | { readonly tomb: SpaceTomb }

/** The views a fresh device shows as everything reaches it in pieces, and what it ends up with. */
async function deliver(world: World, plan: Delivery) {
  const items: Item[] = [
    ...world.entries.map((entry) => ({ entry })),
    ...world.tombs.map((tomb) => ({ tomb })),
  ]
  // Copies a relay could make of them: a signature in capitals is another spelling, refused.
  for (const entry of world.entries.slice(0, 2))
    items.push({ entry: { ...entry, sig: entry.sig.toUpperCase() } })
  const queue = shuffled(items, plan.order)
  let space: Space = { ...world.observer, entries: [], tombs: [] }
  const views: SpaceView[] = []
  let piece = 0
  while (queue.length > 0) {
    const size = plan.pieces[piece % plan.pieces.length] ?? 1
    piece += 1
    const batch = queue.splice(0, size)
    space = await mergeSpace(
      crypto,
      space,
      {
        entries: batch.flatMap((item) => ('entry' in item ? [item.entry] : [])),
        tombs: batch.flatMap((item) => ('tomb' in item ? [item.tomb] : [])),
      },
      world.logs,
    )
    views.push(await spaceView(crypto, space, world.logs))
  }
  return { space, views }
}

const TIMEOUT = 120_000

describe('a space chain and its tombs, against the model', { timeout: TIMEOUT }, () => {
  it('shows what the model tables say after every step of a history', async () => {
    await fc.assert(
      fc.asyncProperty(history, async (ops) => {
        const world = await play(ops)
        for (const { want, got } of world.steps) expect(plain(got)).toEqual(plain(want))
      }),
      { numRuns: 120 },
    )
  })

  it('converges whatever order and pieces it arrives in (invariant 1)', async () => {
    await fc.assert(
      fc.asyncProperty(history, delivery, delivery, async (ops, first, second) => {
        const world = await play(ops)
        const a = await deliver(world, first)
        const b = await deliver(world, second)
        // Two devices holding the same entries, tombs and device logs hold and show the same.
        expect(a.space).toEqual(world.observer)
        expect(b.space).toEqual(world.observer)
        const want = plain(shown(await spaceView(crypto, world.observer, world.logs)))
        expect(plain(shown(a.views.at(-1) as SpaceView))).toEqual(want)
        expect(plain(shown(b.views.at(-1) as SpaceView))).toEqual(want)
        expect(want).toEqual(plain(expected(world.model)))
      }),
      { numRuns: 80 },
    )
  })

  it('lets only the newest epoch writer widen the group (invariant 2)', async () => {
    await fc.assert(
      fc.asyncProperty(history, delivery, async (ops, plan) => {
        const world = await play(ops)
        const epoch = deviceState(world.logs.get(owner.id) as DeviceLog).epoch
        for (const view of (await deliver(world, plan)).views) {
          // Nothing a stolen writer signed after its recovery ever counts, whatever else is held.
          expect(view.chain.filter((entry) => world.stolen.has(entry.sig))).toEqual([])
          expect(view.members.has(mallory.id)).toBe(false)
          if (view.status !== 'waiting') expect(view.chain.at(-1)?.epoch).toBe(epoch)
          else expect(view.members.size).toBe(0)
          // Everyone live is the owner or added in the counting chain under that incarnation.
          for (const member of view.members.values())
            for (const inc of member.incs)
              expect(
                view.chain.some(
                  (entry) =>
                    entry.kind === 'add' && entry.member === member.member && entry.inc === inc,
                ),
              ).toBe(true)
        }
      }),
      { numRuns: 80 },
    )
  })

  it('keeps every end final as more arrives (invariant 3)', async () => {
    await fc.assert(
      fc.asyncProperty(history, delivery, async (ops, plan) => {
        const world = await play(ops)
        let ended = new Set<string>()
        let closed = false
        for (const view of (await deliver(world, plan)).views) {
          for (const key of ended) expect(view.ended.has(key)).toBe(true)
          for (const member of view.members.values())
            for (const inc of member.incs)
              expect(view.ended.has(`${member.member}/${inc}`)).toBe(false)
          if (closed) expect(view.status).not.toBe('open')
          for (const member of view.members.keys())
            if (view.status === 'closed') expect(memberStatus(view, member)).toBe('closed')
          ended = new Set(view.ended)
          closed ||= view.status === 'closed'
        }
        // The same along the history, as the observer saw it: the model's ends never come back.
        let before: Expected | undefined
        for (const { got } of world.steps) {
          for (const key of before?.ended ?? []) expect(got.ended.has(key)).toBe(true)
          if (before?.status === 'closed') expect(got.status).not.toBe('open')
          before = got
        }
      }),
      { numRuns: 80 },
    )
  })

  it('never puts a secret in an entry or a tomb, only its check (invariant 5)', async () => {
    await fc.assert(
      fc.asyncProperty(history, async (ops) => {
        const world = await play(ops)
        const written = JSON.stringify([world.entries, world.tombs])
        for (const secret of world.secrets)
          for (const spelling of [base32Encode(secret), base64Encode(secret), hexEncode(secret)])
            expect(written.includes(spelling)).toBe(false)
        const view = await spaceView(crypto, world.observer, world.logs)
        if (view.status === 'waiting') return
        const secret = world.model.secrets.get(view.gen)
        if (secret === undefined) throw new Error('no secret for the newest gen')
        expect(view.checks.get(view.gen)).toBe(await secretCheck(crypto, secret))
        expect(await secretHolds(crypto, view, view.gen, secret)).toBe(true)
        const wrong = await secretOf('wrong')
        expect(await secretHolds(crypto, view, view.gen, wrong)).toBe(false)
      }),
      { numRuns: 60 },
    )
  })
})
