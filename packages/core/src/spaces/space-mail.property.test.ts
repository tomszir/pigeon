// Model-based test of `mail:space` (ADR-0067, The space mailbox). Each run plays a random history
// over a group's member devices: the owner's writer adds, removes, renames and rekeys; members
// leave; a member links a device that gets the group as a space card; devices sign Lighthouse
// statements; and every device mails what it plans to the devices it plans for. Deliveries are
// dropped (put again later), reordered and replayed from old letters, and one member's device is a
// relay that withholds and alters what it forwards, signing its letters itself.
//
// After every step, nothing any device holds is other than what its own signer signed: chain
// entries, tombs, device logs, sealing keys, Lighthouse statements and secrets (invariant 4). At
// the end everyone mails honestly until nothing is due, and every honest device of a live member
// holds the same chain, tombs, device logs, books and newest secret `gen` as the owner's writer
// (invariant 1), each member's newest statement, and the writer seals to each member under the
// newest `gen`. Every key signs with the test fakes, so a run stays fast.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { appendDeviceEntry, type DeviceLog, emptyDeviceLog } from '../devices/device-log.ts'
import { base32Encode, utf8Encode } from '../encoding/bytes.ts'
import { canonicalJson, type Json } from '../encoding/canonical.ts'
import type { Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import type { LighthouseAddress } from '../lighthouse/address.ts'
import { bindSealingKey, type SealingKey } from '../mail/mail.ts'
import { fakeCrypto, fakeSealCrypto, fakeSigner } from '../testing/testing.ts'
import { type LighthouseStatement, signLighthouses as signStatement } from './lighthouses.ts'
import {
  appendSpaceEntry,
  mergeSpace,
  openSpace,
  type SpaceView,
  type SpaceWrite,
  signSpaceTomb,
  spaceView,
} from './space.ts'
import { spaceCards, takeSpaceCards } from './space-card.ts'
import { type SpaceEntry, type SpaceTomb, sigKey, signSpaceEntry, signTomb } from './space-entry.ts'
import {
  deviceLogHead,
  heardSpace,
  mergeSpaceLog,
  planSpaceMail,
  putBook,
  type SpaceHeld,
  type SpaceMailIn,
  type SpacePeer,
  sealingGen,
  spaceNews,
  takeSpaceMail,
} from './space-mail.ts'
import type { SpaceSummary } from './space-summary.ts'

const crypto = fakeCrypto
const seal = fakeSealCrypto(7)

interface Device {
  readonly signer: Signer
  readonly identity: PeerId
  readonly key: SealingKey
  held: SpaceHeld | undefined
  peers: Map<PeerId, SpacePeer>
  fresh: Set<string>
  /** Letters put for it and not yet fetched. */
  inbox: SpaceMailIn[]
  /** Every letter it sent, to put again stale. */
  readonly sent: { readonly letter: SpaceMailIn; readonly to: readonly PeerId[] }[]
  /** Space cards from its own devices. */
  cards: Json[]
}

// The cast: the owner (two devices, the first writes their list), Ann (two, and a third she links
// later), Ben (one: the relay that alters what it forwards) and Cat (two). Mallory is no one's.
const NAMES = {
  owner: ['owner', 'owner phone'],
  ann: ['ann', 'ann phone', 'ann tablet'],
  ben: ['ben'],
  cat: ['cat', 'cat phone'],
} as const
const mallory = fakeSigner('mallory')

type Op =
  | { readonly kind: 'add'; readonly member: number }
  | { readonly kind: 'rekey' }
  | { readonly kind: 'name' }
  | { readonly kind: 'remove'; readonly member: number; readonly device: number }
  | { readonly kind: 'leave'; readonly member: number; readonly device: number }
  | { readonly kind: 'link' }
  | { readonly kind: 'statement'; readonly device: number }
  | {
      readonly kind: 'send'
      readonly device: number
      /** Per recipient device, whether this put fails and goes again later. */
      readonly drops: readonly boolean[]
      /** The relay only: what it does to what it forwards. */
      readonly alter: number
      readonly withhold: readonly boolean[]
    }
  | { readonly kind: 'fetch'; readonly device: number; readonly order: readonly number[] }
  | { readonly kind: 'stale'; readonly device: number; readonly pick: number }
  | { readonly kind: 'card' }

const DEVICES = 8
const MEMBERS = 3
const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant('add' as const), member: fc.nat(MEMBERS - 1) }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'rekey' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'name' as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('remove' as const),
      member: fc.nat(MEMBERS - 1),
      device: fc.nat(1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('leave' as const),
      member: fc.nat(MEMBERS - 1),
      device: fc.nat(2),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'link' as const }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('statement' as const), device: fc.nat(DEVICES - 1) }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('send' as const),
      device: fc.nat(DEVICES - 1),
      drops: fc.array(fc.boolean(), { minLength: DEVICES, maxLength: DEVICES }),
      alter: fc.nat(7),
      withhold: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('fetch' as const),
      device: fc.nat(DEVICES - 1),
      order: fc.array(fc.nat(20), { maxLength: 6 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('stale' as const),
      device: fc.nat(DEVICES - 1),
      pick: fc.nat(30),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'card' as const }) },
)

/** Everything an honest signer signed: what a device may hold, and nothing else. */
interface Genuine {
  readonly entries: Map<string, string>
  readonly tombs: Map<string, string>
  readonly logs: Map<PeerId, Set<string>>
  readonly keys: Set<string>
  readonly statements: Set<string>
  readonly secrets: Map<number, string>
}

const spell = (value: unknown) => canonicalJson(value as Json)
const signLighthouses = async (
  signer: Signer,
  identity: PeerId,
  list: readonly LighthouseAddress[],
  changedAt: number,
) => (await signStatement(signer, identity, list, changedAt)) as LighthouseStatement
const address = (n: number): LighthouseAddress => ({
  id: fakeSigner(`lighthouse ${n}`).id,
  name: `Lighthouse ${n}`,
  url: `wss://lighthouse-${n}.example.org`,
})

async function play(ops: readonly Op[]) {
  let now = 1_000_000
  const tick = () => {
    now += 1
    return now
  }
  const genuine: Genuine = {
    entries: new Map(),
    tombs: new Map(),
    logs: new Map(),
    keys: new Set(),
    statements: new Set(),
    secrets: new Map(),
  }
  const devices: Device[] = []
  const logs = new Map<PeerId, DeviceLog>()
  const statements = new Map<PeerId, LighthouseStatement[]>()
  const noteLog = (log: DeviceLog) => {
    logs.set(log.identity, log)
    const seen = genuine.logs.get(log.identity) ?? new Set<string>()
    seen.add(spell(log))
    genuine.logs.set(log.identity, seen)
  }
  const identities: PeerId[] = []
  for (const names of Object.values(NAMES)) {
    const first = fakeSigner(names[0])
    identities.push(first.id)
    let log = emptyDeviceLog(first.id)
    // Every device but Ann's tablet is on its list from the start; she links that one later.
    for (const name of names.slice(1, names[0] === 'ann' ? 2 : undefined)) {
      const added = await appendDeviceEntry(
        crypto,
        log,
        first,
        { kind: 'add', device: fakeSigner(name).id, name },
        tick(),
      )
      if (!added.ok) throw new Error(added.error)
      log = added.log
    }
    noteLog(log)
    for (const name of names) {
      const signer = fakeSigner(name)
      const key = await bindSealingKey(signer, seal.sealer(name))
      genuine.keys.add(spell(key))
      devices.push({
        signer,
        identity: first.id,
        key,
        held: undefined,
        peers: new Map(),
        fresh: new Set(),
        inbox: [],
        sent: [],
        cards: [],
      })
    }
    const statement = await signLighthouses(first, first.id, [address(identities.length)], now)
    genuine.statements.add(spell(statement))
    statements.set(first.id, [statement])
  }
  const [ownerId, annId, benId] = identities as [PeerId, PeerId, PeerId, PeerId]
  const memberIds = identities.slice(1)
  const byId = (id: PeerId) => devices.find((device) => device.signer.id === id) as Device
  const writer = devices[0] as Device
  const relay = byId(fakeSigner('ben').id)
  const tablet = byId(fakeSigner('ann tablet').id)
  const deviceAt = (index: number) => devices[index % devices.length] as Device
  const devicesOf = (identity: PeerId) => devices.filter((device) => device.identity === identity)
  let linked = false

  /** A device's copy changed: what's new in it goes to devices not known to hold anything. */
  const change = async (device: Device, after: SpaceHeld) => {
    for (const key of await spaceNews(crypto, device.held, after)) device.fresh.add(key)
    device.held = after
  }

  /**
   * As after taking a welcome or a card: its own member's device log, as its own devices keep it,
   * and its own key and newest statement.
   */
  const settle = async (device: Device) => {
    if (device.held === undefined) return
    const said = statements.get(device.identity)?.at(-1)
    const merged = await mergeSpaceLog(crypto, device.held, logs.get(device.identity) as DeviceLog)
    await change(
      device,
      await putBook(
        crypto,
        merged,
        device.identity,
        { keys: [device.key], ...(said === undefined ? {} : { lighthouses: said }) },
        now,
      ),
    )
  }

  // The owner opens the group; their phone gets it as a space card.
  const secret0 = await crypto.sha256(utf8Encode('secret 0'))
  const opened = await openSpace(
    crypto,
    logs.get(ownerId) as DeviceLog,
    writer.signer,
    { nonce: base32Encode(new Uint8Array(16).fill(3)), name: 'Book Club', secret: secret0 },
    tick(),
  )
  if (!opened.ok) throw new Error(opened.error)
  genuine.entries.set(sigKey(opened.value.entry.sig) as string, spell(opened.value.entry))
  genuine.secrets.set(0, base32Encode(secret0))
  const secrets = [secret0]
  writer.held = {
    space: opened.value.space,
    logs: new Map([[ownerId, logs.get(ownerId) as DeviceLog]]),
    books: new Map(),
    secrets: new Map([[0, secret0]]),
  }
  await settle(writer)
  const phone = devices[1] as Device
  phone.held = (
    await takeSpaceCards(
      crypto,
      undefined,
      await spaceCards(crypto, writer.held as SpaceHeld, ownerId),
      ownerId,
      now,
    )
  ).held
  await settle(phone)
  const welcome = new Set<PeerId>()

  const viewOf = (device: Device) =>
    device.held === undefined ? undefined : spaceView(crypto, device.held.space, device.held.logs)
  const liveInc = async (device: Device, member: PeerId) =>
    (await viewOf(device))?.members.get(member)?.incs[0]

  const write = async (what: SpaceWrite) => {
    const held = writer.held as SpaceHeld
    const result = await appendSpaceEntry(
      crypto,
      held.space,
      held.logs,
      writer.signer,
      what,
      tick(),
    )
    if (!result.ok) return false
    genuine.entries.set(sigKey(result.value.entry.sig) as string, spell(result.value.entry))
    await change(writer, { ...held, space: result.value.space })
    return true
  }

  const tomb = async (device: Device, member: PeerId, by: PeerId) => {
    const held = device.held
    if (held === undefined) return
    const inc = await liveInc(device, member)
    if (inc === undefined) return
    const signed = await signSpaceTomb(
      device.signer,
      held.space,
      { member, inc, by, upto: {} },
      tick(),
    )
    if (signed === undefined) return
    genuine.tombs.set(sigKey(signed.sig) as string, spell(signed))
    const space = await mergeSpace(crypto, held.space, { tombs: [signed] }, held.logs)
    await change(device, { ...held, space })
  }

  const self = (device: Device) => ({ identity: device.identity, device: device.signer.id })

  /** The relay's changes to a body: everything forged or altered, never its own member's word. */
  const alter = async (body: Record<string, unknown>, how: number): Promise<void> => {
    const held = relay.held as SpaceHeld
    const view = await spaceView(crypto, held.space, held.logs)
    const chain = (body['chain'] as SpaceEntry[]) ?? []
    const tombs = (body['tombs'] as SpaceTomb[]) ?? []
    const head = view.chain.at(-1)
    switch (how) {
      case 1: {
        const [first, ...rest] = chain
        if (first !== undefined) body['chain'] = [{ ...first, at: first.at + 1 }, ...rest]
        break
      }
      case 2: {
        if (head === undefined) break
        const forged = await signSpaceEntry(relay.signer, {
          v: 'pigeon/space-entry/v1',
          space: held.space.space,
          owner: ownerId,
          epoch: 0,
          seq: head.seq + 1,
          prev: head.sig,
          kind: 'add',
          member: mallory.id,
          inc: base32Encode(new Uint8Array(16).fill(9)),
          name: 'Mallory',
          at: now,
        })
        body['chain'] = [...chain, forged]
        break
      }
      case 3: {
        const inc = await liveInc(relay, annId)
        const forged =
          inc === undefined
            ? undefined
            : await signTomb(relay.signer, {
                v: 'pigeon/space-tomb/v1',
                space: held.space.space,
                member: annId,
                inc,
                by: ownerId,
                device: relay.signer.id,
                upto: {},
                at: now,
              })
        const changed = tombs
          .filter((item) => item.by !== benId)
          .map((item) => ({ ...item, upto: { [mallory.id]: 7 } }))
        body['tombs'] = [...tombs.filter((item) => item.by === benId), ...changed]
        if (forged !== undefined) (body['tombs'] as SpaceTomb[]).push(forged)
        break
      }
      case 4: {
        const sent = (body['logs'] as DeviceLog[]) ?? []
        const ann = held.logs.get(annId)
        if (ann === undefined) break
        const last = ann.entries.at(-1)
        const forged = {
          ...ann,
          entries: [
            ...ann.entries,
            {
              seq: ann.entries.length + 1,
              prev: last?.sig ?? '',
              kind: 'add' as const,
              device: mallory.id,
              name: 'Mallory',
              at: now,
              sig: base32Encode(await relay.signer.sign(utf8Encode('not this'))),
            },
          ],
        }
        body['logs'] = [...sent.filter((log) => log.identity === benId), forged]
        break
      }
      case 5: {
        const cat = identities[3] as PeerId
        const catFirst = fakeSigner('cat').id
        const books = { ...((body['books'] as Record<string, unknown>) ?? {}) }
        books[cat] = {
          keys: [{ ...relay.key, device: catFirst }],
          lighthouses: await signLighthouses(relay.signer, cat, [address(66)], now),
        }
        body['books'] = books
        break
      }
      case 6:
        body['secret'] = {
          gen: view.gen + (now % 2),
          secret: base32Encode(await crypto.sha256(utf8Encode(`forged ${now}`))),
        }
        break
      default:
        break
    }
  }

  /** What the relay leaves out of what it forwards: its own member's word always goes. */
  const withhold = (body: Record<string, unknown>, which: readonly boolean[]) => {
    if (which[0]) body['chain'] = []
    if (which[1])
      body['tombs'] = ((body['tombs'] as SpaceTomb[]) ?? []).filter((t) => t.by === benId)
    if (which[2])
      body['logs'] = ((body['logs'] as DeviceLog[]) ?? []).filter((l) => l.identity === benId)
    if (which[3]) {
      const books = (body['books'] as Record<string, unknown>) ?? {}
      body['books'] = benId in books ? { [benId]: books[benId] } : {}
    }
    if (which[4]) delete body['secret']
  }

  const delayed: { readonly to: Device; readonly letter: SpaceMailIn }[] = []

  /**
   * #332: a letter carrying a secret carries every tomb its devices are known to lack, whatever
   * earlier letters carried, so drops and reordering never let the secret reach a device before
   * the removal it follows. Checked on what the sender plans, before the relay touches it.
   */
  const secretBesideTombs = (
    held: SpaceHeld,
    body: Json,
    to: readonly PeerId[],
    knew: ReadonlyMap<PeerId, SpaceSummary | undefined>,
    fresh: ReadonlySet<string>,
  ) => {
    const sent = body as unknown as { secret?: unknown; tombs: SpaceTomb[] }
    if (sent.secret === undefined) return
    const carried = new Set(sent.tombs.map((tomb) => sigKey(tomb.sig)))
    const ours = new Map<PeerId, string[]>()
    for (const tomb of held.space.tombs)
      ours.set(tomb.by, [...(ours.get(tomb.by) ?? []), sigKey(tomb.sig) as string])
    const digests = (body as unknown as { summary: SpaceSummary }).summary.tombs
    for (const device of to) {
      const known = knew.get(device)
      for (const [by, keys] of ours)
        for (const key of keys) {
          const lacks =
            known === undefined ? fresh.has(`t:${key}`) : known.tombs[by] !== digests[by]
          if (lacks) expect(carried.has(key)).toBe(true)
        }
    }
  }

  const send = async (
    device: Device,
    how: { drops?: readonly boolean[]; alter?: number; withhold?: readonly boolean[] } = {},
  ) => {
    const held = device.held
    if (held === undefined) return 0
    const knew = new Map([...device.peers].map(([id, peer]) => [id, peer.known] as const))
    const freshBefore = new Set(device.fresh)
    const letters = await planSpaceMail(crypto, held, self(device), device.peers, {
      fresh: device.fresh,
      welcome: device === writer ? welcome : new Set(),
    })
    device.fresh = new Set()
    let count = 0
    for (const planned of letters) {
      secretBesideTombs(held, planned.body, planned.devices, knew, freshBefore)
      for (const [id, peer] of planned.peers) device.peers.set(id, peer)
      const body = JSON.parse(JSON.stringify(planned.body)) as Record<string, unknown>
      if (device === relay) {
        if (how.withhold !== undefined) withhold(body, how.withhold)
        await alter(body, how.alter ?? 0)
      }
      const own = held.logs.get(device.identity) as DeviceLog
      const letter: SpaceMailIn = {
        sender: device.identity,
        from: device.signer.id,
        head: deviceLogHead(own),
        body,
      }
      device.sent.push({ letter, to: planned.devices })
      for (const [index, id] of planned.devices.entries()) {
        const to = byId(id)
        if (how.drops?.[index] === true) delayed.push({ to, letter })
        else to.inbox.push(letter)
        count += 1
      }
    }
    return count
  }

  /** Fetches what was put for it, in `order` first; true when its copy changed. */
  const fetch = async (device: Device, order: readonly number[] = []) => {
    if (device.inbox.length === 0) return false
    const inbox = [...device.inbox]
    const batch: SpaceMailIn[] = []
    for (const index of order) {
      const [taken] = inbox.splice(index % inbox.length, 1)
      if (taken !== undefined) batch.push(taken)
      if (inbox.length === 0) break
    }
    batch.push(...inbox)
    device.inbox = []
    const had = device.held
    const taken = await takeSpaceMail(crypto, device.held, self(device), batch, now)
    device.held = taken.held
    for (const key of taken.fresh) device.fresh.add(key)
    for (const [id, summary] of taken.heard)
      device.peers.set(id, heardSpace(device.peers.get(id), summary))
    device.inbox.push(...taken.left)
    if (had === undefined && device.held !== undefined) await settle(device)
    return device.held !== had
  }

  const takeCards = async () => {
    if (tablet.cards.length === 0) return
    const had = tablet.held
    const taken = await takeSpaceCards(crypto, tablet.held, tablet.cards, tablet.identity, now)
    if (taken.held !== undefined) await change(tablet, taken.held)
    if (had === undefined && tablet.held !== undefined) await settle(tablet)
    tablet.cards = [...taken.left] as Json[]
  }

  /** Nothing any device holds is other than what its signer signed (invariant 4). */
  const nothingAltered = () => {
    for (const device of devices) {
      const held = device.held
      if (held === undefined) continue
      for (const entry of held.space.entries)
        expect(genuine.entries.get(sigKey(entry.sig) as string)).toBe(spell(entry))
      for (const item of held.space.tombs)
        expect(genuine.tombs.get(sigKey(item.sig) as string)).toBe(spell(item))
      for (const log of held.logs.values())
        expect(genuine.logs.get(log.identity)?.has(spell(log))).toBe(true)
      for (const book of held.books.values()) {
        for (const key of book.keys.values()) expect(genuine.keys.has(spell(key))).toBe(true)
        if (book.lighthouses !== undefined)
          expect(genuine.statements.has(spell(book.lighthouses))).toBe(true)
      }
      for (const [gen, secret] of held.secrets)
        expect(genuine.secrets.get(gen)).toBe(base32Encode(secret))
    }
  }

  for (const step of ops) {
    now += 1000
    switch (step.kind) {
      case 'add': {
        const member = memberIds[step.member] as PeerId
        if ((await liveInc(writer, member)) !== undefined) break
        const inc = base32Encode((await crypto.sha256(utf8Encode(`inc ${now}`))).subarray(0, 16))
        if (!(await write({ kind: 'add', member, inc, name: `Member ${step.member}` }))) break
        welcome.add(member)
        // The owner adds only friends, so their writer holds the member's device log.
        await change(
          writer,
          await mergeSpaceLog(crypto, writer.held as SpaceHeld, logs.get(member) as DeviceLog),
        )
        break
      }
      case 'rekey': {
        const secret = await crypto.sha256(utf8Encode(`secret ${secrets.length}`))
        if (await write({ kind: 'rekey', secret })) {
          genuine.secrets.set(secrets.length, base32Encode(secret))
          const held = writer.held as SpaceHeld
          await change(writer, {
            ...held,
            secrets: new Map([...held.secrets, [secrets.length, secret]]),
          })
          secrets.push(secret)
          // The writer sends a new secret at once.
          await send(writer)
        }
        break
      }
      case 'name':
        await write({ kind: 'name', name: `Club ${now}` })
        break
      case 'remove': {
        const device = devicesOf(ownerId)[step.device] as Device
        await tomb(device, memberIds[step.member] as PeerId, ownerId)
        // A new tomb goes at once from the device that signed it.
        await send(device)
        break
      }
      case 'leave': {
        const member = memberIds[step.member] as PeerId
        const own = devicesOf(member)
        const device = own[step.device % own.length] as Device
        await tomb(device, member, member)
        await send(device)
        break
      }
      case 'link': {
        if (linked) break
        const ann = byId(annId)
        const added = await appendDeviceEntry(
          crypto,
          logs.get(annId) as DeviceLog,
          ann.signer,
          { kind: 'add', device: tablet.signer.id, name: 'Tablet' },
          tick(),
        )
        if (!added.ok) throw new Error(added.error)
        noteLog(added.log)
        linked = true
        for (const own of devicesOf(annId))
          if (own.held !== undefined)
            await change(own, await mergeSpaceLog(crypto, own.held, added.log))
        if (ann.held !== undefined) {
          tablet.cards.push(...(await spaceCards(crypto, ann.held, annId)))
        }
        break
      }
      case 'statement': {
        const device = deviceAt(step.device)
        if (device.held === undefined || (device === tablet && !linked)) break
        const statement = await signLighthouses(
          device.signer,
          device.identity,
          [address(now % 5), address(now % 7)],
          now,
        )
        genuine.statements.add(spell(statement))
        statements.set(device.identity, [...(statements.get(device.identity) ?? []), statement])
        await settle(device)
        break
      }
      case 'send':
        await send(deviceAt(step.device), step)
        break
      case 'fetch':
        await fetch(deviceAt(step.device), step.order)
        break
      case 'stale': {
        const device = deviceAt(step.device)
        const old = device.sent[step.pick % Math.max(1, device.sent.length)]
        if (old !== undefined) for (const id of old.to) byId(id).inbox.push(old.letter)
        break
      }
      case 'card':
        await takeCards()
        break
    }
    // The writer stops welcoming a member once it has heard from each of their devices.
    for (const member of welcome) {
      const log = (writer.held as SpaceHeld).logs.get(member)
      const heard =
        log !== undefined &&
        devicesOf(member).every((device) =>
          device === tablet && !linked ? true : writer.peers.get(device.signer.id)?.known,
        )
      if (heard) welcome.delete(member)
    }
    nothingAltered()
  }

  // Everyone mails honestly until nothing is due; the relay keeps altering what it forwards.
  for (let round = 0; round < 40; round++) {
    for (const { to, letter } of delayed.splice(0)) to.inbox.push(letter)
    if (linked) {
      const ann = byId(annId)
      if (tablet.held === undefined && ann.held !== undefined) {
        tablet.cards.push(...(await spaceCards(crypto, ann.held, annId)))
      }
      await takeCards()
    }
    let sent = 0
    for (const device of devices) sent += await send(device, { alter: round % 8 })
    let changed = false
    for (const device of devices) if (await fetch(device)) changed = true
    for (const member of welcome) {
      if (devicesOf(member).every((device) => writer.peers.get(device.signer.id)?.known))
        welcome.delete(member)
    }
    nothingAltered()
    if (sent === 0 && !changed) break
  }
  return { devices, writer, relay, tablet, linked, logs, statements, secrets, viewOf, devicesOf }
}

const sendFrom = (device: number): Op => ({
  kind: 'send',
  device,
  drops: Array.from({ length: DEVICES }, () => false),
  alter: 0,
  withhold: Array.from({ length: 6 }, () => false),
})
const fetchAt = (device: number): Op => ({ kind: 'fetch', device, order: [] })
/**
 * Always run: Ann's devices tell the writer what they hold, the writer removes Ben and rekeys
 * before Ann fetches the removal. The rekey's letter has to carry the removal again (#332).
 */
const REMOVED_THEN_REKEYED: readonly Op[] = [
  { kind: 'add', member: 0 },
  { kind: 'add', member: 1 },
  sendFrom(0),
  fetchAt(2),
  fetchAt(3),
  sendFrom(2),
  sendFrom(3),
  fetchAt(0),
  { kind: 'remove', member: 1, device: 0 },
  { kind: 'rekey' },
]

const chainOf = (view: SpaceView) => view.chain.map((entry) => sigKey(entry.sig))

describe('mail:space between member devices', () => {
  it('converges on what the writer holds, and takes nothing altered', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 4, maxLength: 60 }), async (ops) => {
        const world = await play(ops)
        const { writer, relay, tablet } = world
        const final = (await world.viewOf(writer)) as SpaceView
        const held = writer.held as SpaceHeld
        const live = [...final.members.keys()]
        const honest = world.devices.filter(
          (device) =>
            device !== relay &&
            live.includes(device.identity) &&
            (device !== tablet || world.linked),
        )
        const newest = Math.max(...held.secrets.keys())
        expect(final.gen).toBe(newest)
        for (const device of honest) {
          const mine = device.held
          expect(mine).toBeDefined()
          if (mine === undefined) continue
          const view = (await world.viewOf(device)) as SpaceView
          expect(chainOf(view)).toEqual(chainOf(final))
          expect(mine.space.tombs.map((item) => item.sig).sort()).toEqual(
            held.space.tombs.map((item) => item.sig).sort(),
          )
          expect([...mine.logs.keys()].sort()).toEqual([...held.logs.keys()].sort())
          for (const [identity, log] of mine.logs) expect(log).toEqual(held.logs.get(identity))
          expect(Math.max(...mine.secrets.keys())).toBe(newest)
          for (const member of live) {
            const book = mine.books.get(member)
            // Every device of a live member that holds the group put its key in; the newest
            // statement its devices signed wins.
            const keys = world
              .devicesOf(member)
              .filter((other) => other !== tablet || world.linked)
              .map((other) => other.signer.id)
              .sort()
            expect([...(book?.keys.keys() ?? [])].sort()).toEqual(keys)
            const said = world.statements.get(member) ?? []
            const best = said.reduce((a, b) =>
              b.changedAt > a.changedAt || (b.changedAt === a.changedAt && b.sig < a.sig) ? b : a,
            )
            expect(book?.lighthouses).toEqual(best)
          }
        }
        // The writer has heard every honest device hold the newest secret, so it seals under it.
        for (const member of live) {
          if (member === relay.identity) continue
          const known = new Map(
            [...writer.peers].map(([id, peer]) => [id, peer.known?.gen ?? -1] as const),
          )
          known.set(writer.signer.id, newest)
          expect(sealingGen(final, held, member, known)).toBe(newest)
        }
      }),
      { numRuns: 100, examples: [[REMOVED_THEN_REKEYED]] },
    )
  }, 120_000)
})
