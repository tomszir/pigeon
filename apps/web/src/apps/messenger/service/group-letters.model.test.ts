// Model-based test of who a group letter is sealed to (#311, ADR-0066 Recipients and Events),
// written before the code. Each run plays a random history over one group: members link,
// remove and recover devices; the owner's writer adds and re-adds members and may close the
// group; the owner and members sign tombs; and one member lists another member's identity key
// as a device of their own. Everything signed reaches three copies of one sender device (the
// owner's phone) in its own random order, late, twice, or older after newer, as mail does.
//
// The first copy writes letters through a real mailbox to a Lighthouse that keeps every put,
// puts them again after the wait, and some of its recipients' devices send receipts. Each put
// is opened with every device's sealing key, so what is checked is who can read it, not what
// the code meant to do.
//
// Checked:
// - Invariant 3 (no outsider), at every put, first or again: a blob opens only for a device of
//   a member live in the group as the sender holds it now, active on that member's newest log
//   as held, never one any log it held showed removed, never another member's identity key,
//   never this device, and only for a member the letter was first sealed to. Nothing opens
//   while the group isn't open.
// - Re-puts recompute devices: after a put again, each letter still waiting is sealed to its
//   member's devices active now, those linked since among them, and waits only on those.
// - Invariant 1 (converges): once every copy holds everything, each one's recipients are the
//   same function of the newest member list and device logs: each live member but you, with
//   their devices active on their newest log, this device left out.
import {
  appendDeviceEntry,
  appendSpaceEntry,
  base32Encode,
  bindSealingKey,
  type DeviceLog,
  deviceLogHead,
  deviceState,
  emptyDeviceLog,
  heldView,
  type Json,
  type LighthouseAddress,
  type LighthouseClient,
  mailTag,
  mergeSpace,
  mergeSpaceLog,
  openMail,
  openSpace,
  type PeerId,
  recoverDeviceLog,
  type SealingKey,
  type Signer,
  type SpaceEntry,
  type SpaceHeld,
  type SpaceSelf,
  type SpaceTomb,
  type SpaceView,
  setRecoveryKey,
  signSpaceTomb,
  utcDate,
  utf8Encode,
} from '@pigeon/core'
import { fakeCrypto, fakeSealCrypto, fakeSigner } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import { groupLetterRecipients, groupLetterReput, listOfBody } from './group-letters.ts'
import { createMailbox, RESEND_AFTER_MS } from './mailbox.ts'
import type { Outgoing } from './outbox.ts'

const crypto = fakeCrypto
const seal = fakeSealCrypto(11)
const HOUR = 60 * 60 * 1000
const LIGHTHOUSE: LighthouseAddress = {
  id: fakeSigner('lighthouse').id,
  name: 'Lighthouse',
  url: 'wss://l.test/',
}
const OUTBOX = 'mail-outbox'

/** A small seeded generator, so a failing run says its seed and plays again the same. */
function prng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T | undefined =>
      list.length === 0 ? undefined : list[Math.floor(next() * list.length)],
    chance: (p: number) => next() < p,
    shuffle: <T>(list: readonly T[]): T[] => {
      const out = [...list]
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1))
        ;[out[i], out[j]] = [out[j] as T, out[i] as T]
      }
      return out
    },
  }
}

interface Person {
  readonly name: string
  readonly first: Signer
  writer: Signer
  log: DeviceLog
  recoveries: number
}

type Artifact =
  | { readonly kind: 'log'; readonly log: DeviceLog }
  | { readonly kind: 'entry'; readonly entry: SpaceEntry }
  | { readonly kind: 'tomb'; readonly tomb: SpaceTomb }

/** One copy of the sender device: what it holds, in the order things reached it. */
interface Copy {
  held: SpaceHeld
  view: SpaceView
  /** Per identity, every device any log it held showed off the list. */
  readonly removed: Map<PeerId, Set<PeerId>>
  readonly due: { readonly at: number; readonly artifact: Artifact }[]
}

const recoveryKey = (name: string, epoch: number) => fakeSigner(`${name} recovery ${epoch}`)
const sorted = (list: Iterable<PeerId>) => [...list].sort()
const plain = (map: ReadonlyMap<PeerId, readonly PeerId[]>) =>
  [...map].map(([member, devices]) => [member, sorted(devices)] as const).sort()

async function play(seed: number, steps: number) {
  const rand = prng(seed)
  let now = Date.parse('2026-11-24T12:00:00Z')
  const failures: string[] = []
  const trace: string[] = []
  const note = (line: string) => trace.push(line)
  let made = 0
  const fresh = async () =>
    base32Encode((await crypto.sha256(utf8Encode(`inc ${seed} ${++made}`))).subarray(0, 16))

  const people = new Map<PeerId, Person>()
  const person = async (name: string, devices: readonly string[] = []) => {
    const first = fakeSigner(name)
    let log = await setRecoveryKey(emptyDeviceLog(first.id), first, recoveryKey(name, 1).id, now)
    if (log === undefined) throw new Error('no recovery key')
    for (const device of devices) {
      const added = await appendDeviceEntry(
        crypto,
        log,
        first,
        { kind: 'add', device: fakeSigner(device).id, name: device },
        now,
      )
      if (!added.ok) throw new Error(added.error)
      log = added.log
    }
    const one: Person = { name, first, writer: first, log, recoveries: 0 }
    people.set(first.id, one)
    return one
  }
  const owner = await person('owner', ['owner phone'])
  const ann = await person('ann', ['ann phone'])
  const ben = await person('ben')
  const cat = await person('cat', ['cat phone'])
  const dan = await person('dan')
  const members = [ann, ben, cat, dan]
  const sender = fakeSigner('owner phone')
  const me: SpaceSelf = { identity: owner.first.id, device: sender.id }

  // Every device that ever exists, an outsider's among them, with its sealing key.
  const devices = new Map<PeerId, string>()
  const keys = new Map<PeerId, SealingKey>()
  const known = async (name: string) => {
    const signer = fakeSigner(name)
    devices.set(signer.id, name)
    keys.set(signer.id, await bindSealingKey(signer, seal.sealer(signer.id)))
    return signer
  }
  for (const name of [
    'owner',
    'owner phone',
    'ann',
    'ann phone',
    'ben',
    'cat',
    'cat phone',
    'dan',
    'mallory',
  ])
    await known(name)
  const nameOf = (device: PeerId) => devices.get(device) ?? device.slice(0, 6)

  // The writer's own copy: everything signed, by everyone.
  const secret = await crypto.sha256(utf8Encode(`secret ${seed}`))
  const secretText = base32Encode(secret)
  const opened = await openSpace(
    crypto,
    owner.log,
    owner.first,
    { nonce: await fresh(), name: 'Book Club', secret },
    now,
  )
  if (!opened.ok) throw new Error(opened.error)
  let space = opened.value.space
  const truthLogs = () => new Map([...people].map(([id, p]) => [id, p.log]))
  const artifacts: Artifact[] = [{ kind: 'entry', entry: opened.value.entry }]

  const add = async (who: Person) => {
    const written = await appendSpaceEntry(
      crypto,
      space,
      truthLogs(),
      owner.writer,
      { kind: 'add', member: who.first.id, inc: await fresh(), name: who.name },
      now,
    )
    if (!written.ok) return undefined
    space = written.value.space
    note(`add ${who.name}`)
    return written.value.entry
  }
  const start: Artifact[] = [...artifacts]
  for (const who of [ann, ben, cat]) {
    const entry = await add(who)
    if (entry !== undefined) start.push({ kind: 'entry', entry })
  }
  artifacts.push(...start.slice(1))

  /** What every copy holds when the run starts: the open, the first adds, and everyone's logs. */
  async function startingCopy(): Promise<Copy> {
    let held: SpaceHeld = {
      space: { space: space.space, owner: space.owner, entries: [], tombs: [] },
      logs: new Map(),
      books: new Map(),
      secrets: new Map([[0, secret]]),
    }
    held = { ...held, logs: new Map([[owner.first.id, owner.log]]) }
    held = {
      ...held,
      space: await mergeSpace(
        crypto,
        held.space,
        { entries: start.flatMap((one) => (one.kind === 'entry' ? [one.entry] : [])) },
        held.logs,
      ),
    }
    for (const who of [ann, ben, cat]) held = await mergeSpaceLog(crypto, held, who.log)
    return {
      held,
      view: await heldView(crypto, held.space, held.logs),
      removed: new Map(),
      due: [],
    }
  }
  const copies = [await startingCopy(), await startingCopy(), await startingCopy()]

  function noteRemoved(copy: Copy) {
    for (const [identity, log] of copy.held.logs) {
      const state = deviceState(log)
      const out = copy.removed.get(identity) ?? new Set<PeerId>()
      for (const device of state.removedAt.keys()) out.add(device)
      copy.removed.set(identity, out)
    }
  }
  async function take(copy: Copy, artifact: Artifact) {
    if (artifact.kind === 'log') copy.held = await mergeSpaceLog(crypto, copy.held, artifact.log)
    else {
      const parts =
        artifact.kind === 'entry' ? { entries: [artifact.entry] } : { tombs: [artifact.tomb] }
      copy.held = {
        ...copy.held,
        space: await mergeSpace(crypto, copy.held.space, parts, copy.held.logs),
      }
    }
    copy.view = await heldView(crypto, copy.held.space, copy.held.logs)
    noteRemoved(copy)
  }
  for (const copy of copies) noteRemoved(copy)

  /** Everything signed goes to each copy at its own time, sometimes twice. */
  let step = 0
  const emit = (artifact: Artifact) => {
    artifacts.push(artifact)
    for (const copy of copies) {
      copy.due.push({ at: step + rand.int(6), artifact })
      if (rand.chance(0.3)) copy.due.push({ at: step + rand.int(16), artifact })
    }
  }
  const emitLog = (who: Person) => emit({ kind: 'log', log: who.log })

  /** Identities the group names: whose identity keys are theirs alone. */
  const roots = (held: SpaceHeld) =>
    new Set<PeerId>([
      held.space.owner,
      ...held.space.entries.flatMap((entry) => (entry.kind === 'add' ? [entry.member] : [])),
    ])

  /** What a blob to `member` may open for, as the first copy holds the group now. */
  function allowed(copy: Copy, member: PeerId, list?: { epoch: number; seq: number }): Set<PeerId> {
    if (copy.view.status !== 'open' || !copy.view.members.has(me.identity)) return new Set()
    if (member === me.identity || !copy.view.members.has(member)) return new Set()
    // Put again: never to a member added again after the list the letter was written under.
    if (list !== undefined) {
      const at = copy.view.chain.findIndex(
        (entry) => entry.epoch === list.epoch && entry.seq === list.seq,
      )
      const incs = copy.view.members.get(member)?.incs ?? []
      const added =
        member === copy.view.owner
          ? -1
          : copy.view.chain.findLastIndex(
              (entry) =>
                entry.kind === 'add' && entry.member === member && incs.includes(entry.inc),
            )
      if (at < 0 || added > at || (member !== copy.view.owner && added < 0)) return new Set()
    }
    const log = copy.held.logs.get(member)
    if (log === undefined) return new Set()
    const named = roots(copy.held)
    const gone = copy.removed.get(member) ?? new Set()
    return new Set(
      [...deviceState(log).active.keys()].filter(
        (device) =>
          device !== me.device && !gone.has(device) && (device === member || !named.has(device)),
      ),
    )
  }

  // The first copy's mailbox, at a Lighthouse that keeps every put.
  const first = copies[0] as Copy
  const sealedFor = new Map<string, Set<PeerId>>()
  const identities = [...people.keys()]
  const client: LighthouseClient = {
    hello: async () => ({ ok: false, error: 'unreachable' }) as never,
    close: () => undefined,
    request: async (request) => {
      if (request.type !== 'put') return { ok: true, value: { type: 'stored' } } as never
      const date = utcDate(now)
      let to: PeerId | undefined
      for (const identity of identities)
        if ((await mailTag(crypto, secret, identity, date)) === request.tag) to = identity
      if (to === undefined) {
        failures.push(`step ${step}: a put under a tag for nobody in the group`)
        return { ok: true, value: { type: 'stored' } } as never
      }
      for (const device of devices.keys()) {
        const open = await openMail(crypto, seal, seal.sealer(device), request.blob, {
          to,
          kinds: ['letter'],
          dates: [date],
        })
        if (!open.ok) continue
        const id = open.value.letter.id
        const may = allowed(first, to, listOfBody(open.value.letter.body))
        if (!may.has(device))
          failures.push(
            `step ${step}: ${nameOf(device)} opens letter ${id} to ${nameOf(to)}, allowed only ${[...may].map(nameOf).join(', ') || 'nobody'}`,
          )
        if (sealedFor.get(id)?.has(to) !== true)
          failures.push(
            `step ${step}: letter ${id} put again to ${nameOf(to)}, not first sealed to them`,
          )
      }
      return { ok: true, value: { type: 'stored' } } as never
    },
  }
  const store = createMemoryStore()
  const mailbox = createMailbox({
    crypto,
    seal,
    sealer: seal.sealer(sender.id),
    signer: sender,
    self: me.identity,
    store,
    now: () => now,
    random: (length) => new Uint8Array(length).fill(++made % 251),
    client: () => client,
    stopped: () => false,
    head: () => deviceLogHead(owner.log),
    listOf: async (letter) => {
      const devicesNow = groupLetterReput(
        first.view,
        first.held,
        me,
        letter.to.identity,
        listOfBody(letter.body),
      )
      if (devicesNow === 'wait') throw new Error('waiting')
      return {
        devices: devicesNow,
        keys: devicesNow.flatMap((device) => {
          const key = keys.get(device)
          return key === undefined ? [] : [key]
        }),
      }
    },
  })

  let letters = 0
  async function write() {
    const recipients = groupLetterRecipients(first.view, first.held, me)
    const id = base32Encode(new Uint8Array(10).fill(++letters))
    sealedFor.set(id, new Set(recipients.keys()))
    note(`write ${id}: ${plain(recipients).map(([m, d]) => `${nameOf(m)}[${d.map(nameOf)}]`)}`)
    for (const [member, list] of recipients) {
      const sealing = list.flatMap((device) => {
        const key = keys.get(device)
        return key === undefined ? [] : [key]
      })
      if (sealing.length === 0) continue
      const head = first.view.chain.at(-1)
      const under = head === undefined ? { epoch: 0, seq: 1 } : { epoch: head.epoch, seq: head.seq }
      const body = { log: `space:${space.space}`, entries: [], list: under }
      await mailbox.send(
        'letter',
        { identity: member, secret: secretText, keys: sealing, lighthouses: [LIGHTHOUSE] },
        body as unknown as Json,
        { id },
      )
    }
  }

  /** After a put again: every letter waiting is sealed to its member's devices as they are now. */
  async function checkResealed() {
    const outbox = ((await store.get(OUTBOX)) ?? []) as Outgoing[]
    for (const letter of outbox) {
      if (letter.putAt + RESEND_AFTER_MS <= now) continue
      if (first.view.status === 'waiting') continue
      // Worked out here, not by the code under test: its active devices as held now.
      const devicesNow = [...allowed(first, letter.to.identity, listOfBody(letter.body))]
      const sealed = sorted(letter.to.keys.map((key) => key.device))
      if (JSON.stringify(sealed) !== JSON.stringify(sorted(devicesNow)))
        failures.push(
          `step ${step}: letter ${letter.id} to ${nameOf(letter.to.identity)} sealed to ${sealed.map(nameOf)}, not ${sorted(devicesNow).map(nameOf)}`,
        )
      for (const device of letter.waiting)
        if (!devicesNow.includes(device))
          failures.push(`step ${step}: letter ${letter.id} still waits on ${nameOf(device)}`)
    }
  }

  async function receipt() {
    const outbox = ((await store.get(OUTBOX)) ?? []) as Outgoing[]
    const letter = rand.pick(outbox)
    const device = letter === undefined ? undefined : rand.pick(letter.waiting)
    if (letter === undefined || device === undefined) return
    note(`receipt ${letter.id} from ${nameOf(device)}`)
    const waiting = letter.waiting.filter((other) => other !== device)
    await store.set(
      OUTBOX,
      outbox.flatMap((other) =>
        other !== letter ? [other] : waiting.length === 0 ? [] : [{ ...other, waiting }],
      ) as unknown as Json,
    )
  }

  let closed = false
  let adversary = false
  for (step = 0; step < steps; step++) {
    now += HOUR
    const roll = rand.int(100)
    const live = (await heldView(crypto, space, truthLogs())).members
    if (closed) {
      // Nothing more is signed.
    } else if (roll < 22) {
      const who = rand.pick([owner, ...members]) as Person
      const device = await known(`${who.name} device ${++made}`)
      const added = await appendDeviceEntry(
        crypto,
        who.log,
        who.writer,
        { kind: 'add', device: device.id, name: 'Device' },
        now,
      )
      if (added.ok) {
        who.log = added.log
        note(`${who.name} links ${nameOf(device.id)}`)
        emitLog(who)
      }
    } else if (roll < 36) {
      const who = rand.pick(members) as Person
      const off = rand.pick(
        [...deviceState(who.log).active.keys()].filter((device) => device !== who.writer.id),
      )
      if (off !== undefined) {
        const removed = await appendDeviceEntry(
          crypto,
          who.log,
          who.writer,
          { kind: 'remove', device: off },
          now,
        )
        if (removed.ok) {
          who.log = removed.log
          note(`${who.name} removes ${nameOf(off)}`)
          emitLog(who)
        }
      }
    } else if (roll < 43) {
      const who = rand.pick(members) as Person
      if (who.recoveries < 2) {
        const epoch = deviceState(who.log).epoch + 1
        const onto = await known(`${who.name} recovered ${++made}`)
        const keep = [...deviceState(who.log).active.keys()].filter(() => rand.chance(0.5))
        const recovered = await recoverDeviceLog(
          who.first.id,
          who.log,
          recoveryKey(who.name, epoch),
          {
            epoch,
            writer: onto.id,
            keep: [onto.id, ...keep].map((device) => ({ device, name: 'Device' })),
            next: recoveryKey(who.name, epoch + 1).id,
          },
          now,
        )
        if (recovered !== undefined) {
          who.log = recovered
          who.writer = onto
          who.recoveries += 1
          note(`${who.name} recovers onto ${nameOf(onto.id)}, keeping ${keep.map(nameOf)}`)
          emitLog(who)
        }
      }
    } else if (roll < 55) {
      const who = rand.pick(members.filter((one) => !live.has(one.first.id)))
      if (who !== undefined) {
        const entry = await add(who)
        if (entry !== undefined) {
          emit({ kind: 'entry', entry })
          emitLog(who)
        }
      }
    } else if (roll < 67) {
      const who = rand.pick(members.filter((one) => live.has(one.first.id)))
      if (who !== undefined) {
        const leave = rand.chance(0.4)
        const by = leave ? who : owner
        const signer =
          rand.pick(
            [...deviceState(by.log).active.keys()].flatMap((device) =>
              devices.has(device) ? [fakeSigner(nameOf(device))] : [],
            ),
          ) ?? by.writer
        for (const inc of live.get(who.first.id)?.incs ?? []) {
          const tomb = await signSpaceTomb(
            signer,
            space,
            { member: who.first.id, inc, by: by.first.id, upto: {} },
            now,
          )
          if (tomb === undefined) continue
          space = await mergeSpace(crypto, space, { tombs: [tomb] }, truthLogs())
          note(
            `${leave ? `${who.name} leaves` : `owner removes ${who.name}`} by ${nameOf(signer.id)}`,
          )
          emit({ kind: 'tomb', tomb })
        }
      }
    } else if (roll < 70 && !adversary) {
      // Ben lists Ann's identity key as a device of his: it's still only Ann's.
      adversary = true
      const added = await appendDeviceEntry(
        crypto,
        ben.log,
        ben.writer,
        { kind: 'add', device: ann.first.id, name: 'Not his' },
        now,
      )
      if (added.ok) {
        ben.log = added.log
        note(`ben lists ann's key`)
        emitLog(ben)
      }
    } else if (roll < 72 && step > steps / 2) {
      const written = await appendSpaceEntry(
        crypto,
        space,
        truthLogs(),
        owner.writer,
        { kind: 'close' },
        now,
      )
      if (written.ok) {
        space = written.value.space
        closed = true
        note('owner closes the group')
        emit({ kind: 'entry', entry: written.value.entry })
      }
    }

    // What's due reaches each copy.
    for (const copy of copies) {
      const ready = copy.due.filter((one) => one.at <= step)
      copy.due.splice(0, copy.due.length, ...copy.due.filter((one) => one.at > step))
      for (const { artifact } of ready) await take(copy, artifact)
    }

    // The first copy writes, puts again what waited long enough, and hears receipts.
    if (rand.chance(0.35)) await write()
    if (rand.chance(0.25)) await receipt()
    if (rand.chance(0.2)) {
      now += RESEND_AFTER_MS + 1
      note('put again')
      await mailbox.resend()
      await checkResealed()
    }
    // No copy ever names someone it couldn't seal to.
    for (const [index, copy] of copies.entries())
      for (const [member, list] of groupLetterRecipients(copy.view, copy.held, me)) {
        const may = allowed(copy, member)
        for (const device of list)
          if (!may.has(device))
            failures.push(
              `step ${step}: copy ${index} names ${nameOf(device)} for ${nameOf(member)}`,
            )
      }
  }

  // Everything reaches every copy, twice, in its own order: then all of them agree, and with
  // what the newest member list and device logs say.
  for (const copy of copies)
    for (const artifact of rand.shuffle([...artifacts, ...artifacts])) await take(copy, artifact)
  const truth: SpaceHeld = {
    space,
    logs: truthLogs(),
    books: new Map(),
    secrets: new Map([[0, secret]]),
  }
  const truthView = await heldView(crypto, space, truth.logs)
  const named = roots(truth)
  const expected = new Map<PeerId, PeerId[]>()
  if (truthView.status === 'open')
    for (const member of truthView.members.keys()) {
      if (member === me.identity) continue
      const log = truth.logs.get(member) as DeviceLog
      const list = [...deviceState(log).active.keys()].filter(
        (device) => device !== me.device && (device === member || !named.has(device)),
      )
      if (list.length > 0) expected.set(member, sorted(list))
    }
  for (const [index, copy] of copies.entries()) {
    const got = plain(groupLetterRecipients(copy.view, copy.held, me))
    if (JSON.stringify(got) !== JSON.stringify(plain(expected)))
      failures.push(
        `end: copy ${index} names ${got.map(([m, d]) => `${nameOf(m)}[${d.map(nameOf)}]`)}, expected ${plain(expected).map(([m, d]) => `${nameOf(m)}[${d.map(nameOf)}]`)}`,
      )
  }
  return { failures, trace }
}

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env
const SEEDS = Number(env?.['GROUP_LETTERS_SEEDS'] ?? 16)
const FROM = Number(env?.['GROUP_LETTERS_FROM'] ?? 1)

describe('group letters: recipients and events (ADR-0066), model-based', () => {
  for (let seed = FROM; seed < FROM + SEEDS; seed++)
    it(`seed ${seed}: only live members' active devices can open a letter, and copies converge`, async () => {
      const { failures, trace } = await play(seed, 60)
      if (failures.length > 0 && env?.['GROUP_LETTERS_TRACE'] !== undefined)
        console.log(trace.join('\n'))
      expect(failures.slice(0, 5)).toEqual([])
    }, 60_000)
})
