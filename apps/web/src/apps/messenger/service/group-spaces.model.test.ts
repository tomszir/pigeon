// Model-based test of group spaces in the Messenger (#309, ADR-0067), written before the code.
// Each run plays a random history over a group's member devices, each one a whole
// `createGroupSpaces` with its own store, its own transport on one memory network (space rooms)
// and its mail at one fake Lighthouse: the owner's writer adds, renames and rekeys; any owner
// device removes; members leave; members link and remove devices; the owner recovers, onto a
// device that held the group or onto a new one; devices go offline for minutes or for weeks; and
// a Lighthouse drops puts for a while.
//
// The fake Lighthouse keeps a cursor per device, as a real one does: mail under a tag a device
// didn't ask for when it looked is never listed to it again. A letter is listed only to the
// devices it was sealed to, and kept as long as the mailbox's puts again keep it there.
//
// Checked at every step:
// - A removed member's devices, and devices taken off a member's list, never hold a secret the
//   writer made after it knew of the removal (b).
// - Every `mail:space` letter sealed under a space `gen` goes under one every device of that
//   member the sender has heard from said it holds: its sealing `gen` (c). Letters to a friend
//   with a device not heard from yet, and to your own devices, go under pair and self tags,
//   which every device of theirs reads.
// - A device whose view of the group waits after an owner recovery joins no room for it and
//   sends no chat (d).
// At the end, with everyone online and nothing more happening, every active device of every live
// member holds the group as the writer does: status, chain head, members, name, and the newest
// secret (a).
import {
  appendDeviceEntry,
  base32Encode,
  bindSealingKey,
  type DeviceLog,
  deviceLogHead,
  deviceState,
  emptyDeviceLog,
  heldView,
  type PeerId,
  recoverDeviceLog,
  type SealingKey,
  type Signer,
  type SpaceMailIn,
  setRecoveryKey,
} from '@pigeon/core'
import {
  createMemoryNetwork,
  fakeCrypto,
  fakeSealCrypto,
  fakeSigner,
  flush,
} from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import { fakeClock } from '../testing/messengers.ts'
import { createGroupSpaces, type GroupLetter, type GroupSpaces } from './group-spaces.ts'
import { createRoomPlaces } from './rooms.ts'
import { createSpaces } from './spaces.ts'

const crypto = fakeCrypto
const seal = fakeSealCrypto(3)
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
/**
 * How long a letter can be fetched: the mailbox puts it again every 3 days for 30 days, under
 * the day's tag, and each put lives 30 days (mailbox.ts).
 */
const MAIL_LIVES_MS = 57 * DAY
const LIGHTHOUSE = { id: fakeSigner('lighthouse').id, name: 'Lighthouse', url: 'wss://l.test/' }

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
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T | undefined =>
      list.length === 0 ? undefined : list[Math.floor(next() * list.length)],
    chance: (p: number) => next() < p,
  }
}

interface Sim {
  readonly name: string
  readonly person: Person
  readonly signer: Signer
  readonly key: SealingKey
  readonly engine: GroupSpaces
  readonly transport: ReturnType<ReturnType<typeof createMemoryNetwork>['transport']>
  /** The device logs it holds: its own identity's and its friends'. */
  readonly logs: Map<PeerId, DeviceLog>
  online: boolean
  /** How far it has read at the Lighthouse. */
  cursor: number
}

interface Person {
  readonly name: string
  readonly first: Signer
  /** Their device log, as their writer signed it last. */
  log: DeviceLog
  writer: Signer
  readonly friends: Set<PeerId>
  readonly devices: Sim[]
  recoveries: number
}

interface Put {
  readonly channel: string
  readonly to: PeerId
  readonly devices: readonly PeerId[]
  readonly letter: SpaceMailIn
  readonly at: number
}

const recoveryKey = (person: string, epoch: number) => fakeSigner(`${person} recovery ${epoch}`)

async function play(seed: number, steps: number) {
  const rand = prng(seed)
  const clock = fakeClock(Date.parse('2026-11-24T12:00:00Z'))
  const network = createMemoryNetwork({ oneJoinPerRoom: true })
  const lighthouse: Put[] = []
  let lighthouseDown = false
  let made = 0
  const people = new Map<PeerId, Person>()
  const sims: Sim[] = []
  // Secrets by their bytes: a recovery's new writer forks the chain, and its `gen` 2 isn't the
  // old writer's.
  /** Per member: secrets the writer made after it knew they were out, until they're back. */
  const forbidden = new Map<PeerId, Set<string>>()
  /** Per removed device: secrets the writer made after it knew of the removal. */
  const forbiddenDevice = new Map<PeerId, Set<string>>()
  const failures: string[] = []
  const trace: string[] = []
  const verbose =
    (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env[
      'GROUP_MODEL_TRACE'
    ] === '2'
  const note = (line: string) => trace.push(line)

  const person = async (name: string, friends: readonly string[] = []): Promise<Person> => {
    const first = fakeSigner(name)
    const committed = await setRecoveryKey(
      emptyDeviceLog(first.id),
      first,
      recoveryKey(name, 1).id,
      clock.now(),
    )
    if (committed === undefined) throw new Error('no recovery key')
    const one: Person = {
      name,
      first,
      log: committed,
      writer: first,
      friends: new Set(friends.map((other) => fakeSigner(other).id)),
      devices: [],
      recoveries: 0,
    }
    people.set(first.id, one)
    return one
  }

  const personOf = (id: PeerId) => people.get(id) as Person
  const simOf = (device: PeerId) => sims.find((sim) => sim.signer.id === device)
  const active = (p: Person) =>
    p.devices.filter((sim) => deviceState(p.log).active.has(sim.signer.id))

  async function device(p: Person, signer: Signer): Promise<Sim> {
    const key = await bindSealingKey(signer, seal.sealer(signer.id))
    const store = createMemoryStore()
    const transport = network.transport()
    const logs = new Map<PeerId, DeviceLog>([[p.first.id, p.log]])
    for (const friend of p.friends) logs.set(friend, personOf(friend).log)
    let sim: Sim
    const rooms = createRoomPlaces({ transport, clock, closed: () => false })
    const spaces = createSpaces({
      crypto,
      now: clock.now,
      rooms,
      options: () => {
        throw new Error('no pair chats here')
      },
      common: () => ({
        crypto,
        signer,
        handle: () => p.name,
        presence: () => ({ status: 'online', message: '' }),
        now: clock.now,
        random: (length) => new Uint8Array(length).fill(++made % 251),
        deviceLog: () => logs.get(p.first.id),
      }),
      onEvent: () => undefined,
      onGroupEvent: (key, event) => engine.heard(key, event),
      wrote: () => undefined,
    })
    const engine: GroupSpaces = await createGroupSpaces({
      crypto,
      signer,
      self: p.first.id,
      store,
      now: clock.now,
      random: (length) => {
        made += 1
        const bytes = new Uint8Array(length).fill(made % 251)
        bytes[0] = made % 256
        bytes[1] = Math.floor(made / 256) % 256
        bytes[2] = seed % 256
        return bytes
      },
      ownLog: () => logs.get(p.first.id) as DeviceLog,
      isWriter: () => deviceState(logs.get(p.first.id) as DeviceLog).writer === signer.id,
      friendLog: (id) => (p.friends.has(id) ? logs.get(id) : undefined),
      isFriend: (id) => p.friends.has(id),
      nameOf: (id) => personOf(id)?.name ?? '',
      handle: () => p.name,
      sealing: () => key,
      lighthouses: () => [LIGHTHOUSE],
      writerName: () => 'First device',
      mail: async (letter) => ((await put(sim, letter)) ? letter.devices : false),
      spaces,
      stopped: () => false,
    })
    await engine.connect()
    sim = {
      name: `${p.name}#${p.devices.length}`,
      person: p,
      signer,
      key,
      engine,
      transport,
      logs,
      online: true,
      cursor: 0,
    }
    p.devices.push(sim)
    sims.push(sim)
    return sim
  }

  /** The fake Lighthouse takes a letter, after checking (c). */
  async function put(from: Sim, letter: GroupLetter): Promise<boolean> {
    if (lighthouseDown || !from.online) return false
    if (letter.under.kind === 'space') {
      const gen = letter.under.gen
      for (const device of letter.devices) {
        const known = from.engine.known(letter.space, device)
        if (known === undefined) continue
        const there = simOf(device)
        const held = there?.engine.held(letter.space)
        if (held === undefined) continue
        // Sealed above what it said it holds: it can't fetch it. Below the lowest it holds, or
        // a gen it jumped over (a newer secret came first), or one a fork since let go, it can't
        // either, but that's ADR-0067's own gap: the sender knows only each device's newest
        // gen, and a device not heard from yet counts as holding the gen of its add.
        if (gen > known.gen)
          failures.push(
            `(c) ${from.name} sealed to ${there?.name} under gen ${gen}, above what it holds (it said ${known.gen})`,
          )
      }
    }
    const carried = (letter.body as { secret?: { gen?: number } }).secret
    const body = letter.body as { chain?: unknown[]; tombs?: unknown[]; logs?: unknown[] }
    if (verbose)
      note(
        `  . ${from.name} -> ${personOf(letter.member)?.name} [${letter.devices.map((d) => simOf(d)?.name).join(' ')}] ${letter.under.kind === 'space' ? `gen ${letter.under.gen}` : 'pair'} chain ${body.chain?.length} tombs ${body.tombs?.length} logs ${body.logs?.length} secret ${carried?.gen}`,
      )
    if (carried !== undefined)
      note(
        `  ${from.name} mails gen ${carried.gen} to ${personOf(letter.member)?.name} [${letter.devices
          .map((device) => simOf(device)?.name ?? device.slice(0, 5))
          .join(' ')}] under ${letter.under.kind === 'space' ? `gen ${letter.under.gen}` : 'pair'}`,
      )
    const channel =
      letter.under.kind === 'space'
        ? `s:${letter.under.secret}`
        : letter.under.kind === 'self'
          ? `m:${letter.member}`
          : `p:${[from.person.first.id, letter.member].sort().join(':')}`
    lighthouse.push({
      channel,
      to: letter.member,
      devices: letter.devices,
      letter: {
        sender: from.person.first.id,
        from: from.signer.id,
        head: deviceLogHead(from.logs.get(from.person.first.id) as DeviceLog),
        body: letter.body,
      },
      at: clock.now(),
    })
    return true
  }

  /** One look at the Lighthouse, under the tags the device asks for now. */
  async function fetch(sim: Sim) {
    if (!sim.online) return
    const me = sim.person.first.id
    const channels = new Set([
      `m:${me}`,
      ...sim.engine.sources().map((source) => `s:${source.secret}`),
      ...[...sim.person.friends].map((friend) => `p:${[me, friend].sort().join(':')}`),
    ])
    const got = lighthouse
      .slice(sim.cursor)
      .filter(
        (one) =>
          one.to === me &&
          channels.has(one.channel) &&
          one.devices.includes(sim.signer.id) &&
          clock.now() - one.at < MAIL_LIVES_MS,
      )
    sim.cursor = lighthouse.length
    if (verbose && got.length > 0)
      note(
        `  . ${sim.name} takes ${got.length}: ${got
          .map((one) => {
            const body = one.letter.body as { chain?: { epoch: number; seq: number }[] }
            return `${simOf(one.letter.from)?.name}@${one.channel.slice(0, 1)}[${(body.chain ?? []).map((entry) => `${entry.epoch}/${entry.seq}`).join(',')}]`
          })
          .join(' ')}`,
      )
    if (got.length > 0) await sim.engine.take(got.map((one) => one.letter))
  }

  /** What a device learns of its own and its friends' logs while online, in its own rooms. */
  async function learnLogs(sim: Sim) {
    if (!sim.online) return
    const ids = [sim.person.first.id, ...sim.person.friends]
    for (const id of ids) {
      const truth = personOf(id).log
      if (sim.logs.get(id) === truth) continue
      sim.logs.set(id, truth)
      await sim.engine.logChanged(truth)
    }
  }

  /** Space cards between a person's own online devices, as `mail:sync` carries them. */
  async function cards(p: Person) {
    const here = active(p).filter((sim) => sim.online)
    for (const from of here)
      for (const to of here) {
        if (from === to) continue
        const holds = new Set(to.engine.holds())
        for (const id of from.engine.sendable()) {
          if (holds.has(id)) continue
          const card = await from.engine.card(id)
          if (card !== undefined) {
            note(`  ${from.name} cards ${to.name} gen ${(card as { gen?: number }).gen}`)
            await to.engine.takeCards([card])
          }
        }
      }
  }

  const writerSim = (owner: Person) => simOf(owner.writer.id)

  /** (b) and (d), after every step. */
  async function check(space: string) {
    // A secret new since the last step is the writer's: who mustn't hold it is marked first.
    const writer = writerSim(owner)
    if (writer !== undefined) await rekeyed(space, writer)
    for (const sim of sims) {
      const held = sim.engine.held(space)
      if (held === undefined) continue
      for (const [gen, secret] of held.secrets) {
        const bytes = base32Encode(secret)
        if (forbidden.get(sim.person.first.id)?.has(bytes) === true)
          failures.push(`(b) ${sim.name}, out of the group, holds gen ${gen}`)
        if (forbiddenDevice.get(sim.signer.id)?.has(bytes) === true)
          failures.push(`(b) ${sim.name}, off its list, holds gen ${gen}`)
      }
      const view = await heldView(crypto, held.space, held.logs)
      if (view.status === 'waiting') {
        if (sim.engine.roomSecret(space) !== undefined)
          failures.push(`(d) ${sim.name} is in a room for a waiting group`)
        if (sim.engine.canChat(space)) failures.push(`(d) ${sim.name} would chat while waiting`)
      }
    }
    noteSeen()
  }

  /** Every secret any device held after the last step, by its bytes. */
  const seen = new Set<string>()
  const noteSeen = () => {
    for (const sim of sims)
      for (const secret of sim.engine.held(space)?.secrets.values() ?? [])
        seen.add(base32Encode(secret))
  }
  /** The writer may have made a new secret: if nobody held it before, mark who mustn't get it. */
  async function rekeyed(space: string, writer: Sim) {
    const held = writer.engine.held(space)
    if (held === undefined) return
    const view = await heldView(crypto, held.space, held.logs)
    const made = held.secrets.get(view.gen)
    if (made === undefined) return
    const secret = base32Encode(made)
    if (seen.has(secret)) return
    for (const p of people.values()) {
      const id = p.first.id
      if (id === held.space.owner || view.members.has(id)) continue
      if (!held.space.entries.some((entry) => entry.kind === 'add' && entry.member === id)) continue
      const set = forbidden.get(id) ?? new Set()
      set.add(secret)
      forbidden.set(id, set)
    }
    for (const member of view.members.keys()) {
      const log = held.logs.get(member)
      if (log === undefined) continue
      const state = deviceState(log)
      for (const sim of personOf(member)?.devices ?? []) {
        if (state.active.has(sim.signer.id) || !deviceState(log).removedAt.has(sim.signer.id))
          continue
        const set = forbiddenDevice.get(sim.signer.id) ?? new Set()
        set.add(secret)
        forbiddenDevice.set(sim.signer.id, set)
      }
    }
  }

  /** Runs every device a turn: logs, mail, cards, then sends what's due. */
  async function turn() {
    for (const sim of sims) await learnLogs(sim)
    for (const p of people.values()) await cards(p)
    for (const sim of sims) await fetch(sim)
    for (const sim of sims) if (sim.online) await sim.engine.tick()
    await flush(400)
  }

  // The cast: the owner (two devices), Ann (two), Ben (one) and Cat (two). The owner is
  // everyone's friend; Ann and Ben are friends too.
  const owner = await person('owner', ['ann', 'ben', 'cat'])
  const ann = await person('ann', ['owner', 'ben'])
  const ben = await person('ben', ['owner', 'ann'])
  const cat = await person('cat', ['owner'])
  const members = [ann, ben, cat]
  const addDevice = async (p: Person, name: string) => {
    const signer = fakeSigner(name)
    const added = await appendDeviceEntry(
      crypto,
      p.log,
      p.writer,
      { kind: 'add', device: signer.id, name },
      clock.now(),
    )
    if (!added.ok) throw new Error(added.error)
    p.log = added.log
    return device(p, signer)
  }
  for (const p of [owner, ann, ben, cat]) await device(p, p.first)
  await addDevice(owner, 'owner phone')
  await addDevice(ann, 'ann phone')
  await addDevice(cat, 'cat phone')
  for (const sim of sims) await learnLogs(sim)

  const opened = await (writerSim(owner) as Sim).engine.create('Book Club', [ann.first.id])
  if (!opened.ok) throw new Error(opened.error)
  const space = opened.value
  await turn()

  let linked = 0
  for (let step = 0; step < steps; step += 1) {
    const roll = rand.int(100)
    const writer = writerSim(owner)
    if (roll < 12) {
      // The writer adds someone who isn't in.
      const who = rand.pick(members)
      if (writer?.online === true && who !== undefined) {
        const added = await writer.engine.add(space, who.first.id)
        note(`${step} ${writer.name} adds ${who.name}: ${added.ok ? 'ok' : added.error}`)
        if (added.ok) forbidden.delete(who.first.id)
      }
    } else if (roll < 20) {
      // Any active owner device removes someone.
      const by = rand.pick(active(owner).filter((sim) => sim.online))
      const who = rand.pick(members)
      if (by !== undefined && who !== undefined) {
        const removed = await by.engine.remove(space, who.first.id)
        note(`${step} ${by.name} removes ${who.name}: ${removed.ok ? 'ok' : removed.error}`)
      }
    } else if (roll < 27) {
      // A member leaves, from any of their devices.
      const who = rand.pick(members)
      const from = who === undefined ? undefined : rand.pick(active(who).filter((s) => s.online))
      if (from !== undefined) {
        const left = await from.engine.leave(space)
        note(`${step} ${from.name} leaves: ${left.ok ? 'ok' : left.error}`)
      }
    } else if (roll < 31) {
      if (writer?.online === true) await writer.engine.rename(space, `Club ${step}`)
    } else if (roll < 35) {
      if (writer?.online === true) await writer.engine.rekey(space)
    } else if (roll < 41) {
      // A member links a device, or takes one off.
      const who = rand.pick(members)
      if (who !== undefined && who.devices.length < 4 && rand.chance(0.6)) {
        linked += 1
        const sim = await addDevice(who, `${who.name} tablet ${linked}`)
        note(`${step} ${who.name} links ${sim.name}`)
      } else if (who !== undefined) {
        const off = rand.pick(active(who).filter((sim) => sim.signer.id !== who.writer.id))
        if (off !== undefined) {
          const removed = await appendDeviceEntry(
            crypto,
            who.log,
            who.writer,
            { kind: 'remove', device: off.signer.id },
            clock.now(),
          )
          if (removed.ok) who.log = removed.log
          note(`${step} ${who.name} takes off ${off.name}`)
        }
      }
    } else if (roll < 45 && owner.recoveries < 3) {
      // The owner recovers: onto a device that holds the group, or onto a new one.
      const epoch = deviceState(owner.log).epoch + 1
      const onto = rand.chance(0.5)
        ? rand.pick(active(owner))
        : await device(owner, fakeSigner(`owner new ${epoch}`))
      if (onto !== undefined) {
        const keep = rand.chance(0.5) ? active(owner).filter((sim) => sim !== onto) : []
        const recovered = await recoverDeviceLog(
          owner.first.id,
          owner.log,
          recoveryKey('owner', epoch),
          {
            epoch,
            writer: onto.signer.id,
            keep: [onto, ...keep].map((sim) => ({ device: sim.signer.id, name: sim.name })),
            next: recoveryKey('owner', epoch + 1).id,
          },
          clock.now(),
        )
        if (recovered !== undefined) {
          owner.log = recovered
          owner.writer = onto.signer
          owner.recoveries += 1
          note(`${step} owner recovers onto ${onto.name}, keeping ${keep.map((k) => k.name)}`)
          // The device that signed it takes it at once.
          onto.online = true
          onto.logs.set(owner.first.id, recovered)
          await onto.engine.logChanged(recovered)
          const held = onto.engine.held(space)
          if (held !== undefined) {
            const view = await heldView(crypto, held.space, held.logs)
            if (view.status === 'waiting' && onto.engine.group(space)?.review === undefined)
              failures.push(`(d) ${onto.name} held the group and didn't pin at once`)
          }
        }
      }
    } else if (roll < 55) {
      // Someone goes offline, or comes back.
      const sim = rand.pick(sims)
      if (sim !== undefined) {
        sim.online = !sim.online
        note(`${step} ${sim.name} ${sim.online ? 'online' : 'offline'}`)
        if (sim.online) await sim.engine.connect()
        else await sim.engine.disconnect()
      }
    } else if (roll < 58) {
      lighthouseDown = !lighthouseDown
      note(`${step} lighthouse ${lighthouseDown ? 'down' : 'up'}`)
    } else if (roll < 62) {
      await clock.tick(rand.chance(0.2) ? 31 * DAY : rand.int(3) * DAY + MINUTE)
    } else {
      await clock.tick(6000)
    }
    // A new writer that holds the group only from a card or a welcome asks the person first:
    // the model says yes, now and then taking out one member it doesn't recognise.
    const now = writerSim(owner)
    const shown = now?.online === true ? now.engine.group(space) : undefined
    const review = shown?.review
    if (now !== undefined && review !== undefined && shown?.reviewHead !== undefined) {
      const out = rand.chance(0.3) ? rand.pick(review) : undefined
      const pinned = await now.engine.pin(
        space,
        out === undefined ? [] : [out.id],
        shown.reviewHead,
      )
      note(`${step} ${now.name} pins, out: ${out?.name ?? '-'}: ${pinned.ok ? 'ok' : pinned.error}`)
    }
    await turn()
    await check(space)
    if (failures.length > 0) break
  }

  // Everyone online, nothing new: mail and rooms until nothing more goes.
  lighthouseDown = false
  for (const sim of sims)
    if (!sim.online) {
      sim.online = true
      await sim.engine.connect()
    }
  for (let round = 0; round < 60 && failures.length === 0; round += 1) {
    const now = writerSim(owner)
    const head = now?.engine.group(space)?.reviewHead
    if (now !== undefined && head !== undefined) await now.engine.pin(space, [], head)
    await turn()
    await clock.tick(round % 10 === 9 ? DAY : 6000)
    await check(space)
  }

  // (a): every active device of every live member holds the group as the writer does.
  const writer = writerSim(owner) as Sim
  const truth = writer.engine.held(space)
  if (truth === undefined) {
    // Fine only when nobody is left to hand it back: no active device holds it, live in it.
    for (const sim of sims) {
      const held = sim.engine.held(space)
      if (held === undefined || !active(sim.person).includes(sim)) continue
      const view = await heldView(crypto, held.space, held.logs)
      if (view.members.has(sim.person.first.id))
        failures.push(`(a) the writer ${writer.name} doesn't hold the group, and ${sim.name} does`)
    }
  } else {
    const view = await heldView(crypto, truth.space, truth.logs)
    const spell = async (sim: Sim) => {
      const held = sim.engine.held(space)
      if (held === undefined) return 'nothing'
      const seen = await heldView(crypto, held.space, held.logs)
      const newest = Math.max(-1, ...held.secrets.keys())
      const secret = held.secrets.get(newest)
      return JSON.stringify({
        status: seen.status,
        head: seen.chain.at(-1)?.sig,
        members: [...seen.members.keys()].sort(),
        name: seen.name,
        gen: newest,
        secret: secret === undefined ? '' : base32Encode(secret),
      })
    }
    const want = await spell(writer)
    if (view.gen !== Math.max(-1, ...truth.secrets.keys()))
      failures.push('(a) the writer lacks its own newest secret')
    for (const member of view.members.keys())
      for (const sim of active(personOf(member))) {
        const got = await spell(sim)
        if (got !== want) failures.push(`(a) ${sim.name} holds ${got}, the writer ${want}`)
        if (got !== want && verbose)
          for (const who of [sim, writer]) {
            const held = who.engine.held(space)
            note(
              `  ${who.name}: owner epoch ${held === undefined ? '-' : deviceState(held.logs.get(owner.first.id) as DeviceLog).epoch} entries ${held?.space.entries.map((entry) => `${entry.epoch}/${entry.seq}/${entry.kind}`).join(' ')} pending ${held?.space.pending?.entries.map((entry) => `${entry.epoch}/${entry.seq}/${entry.kind}`).join(' ')}`,
            )
          }
      }
  }
  for (const sim of sims) await sim.engine.close()
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env
  if (failures.length > 0 && env?.['GROUP_MODEL_TRACE'] !== undefined) console.log(trace.join('\n'))
  return failures
}

describe('group spaces in the Messenger, modelled', () => {
  // More, or others, to look harder: GROUP_MODEL_SEEDS=200 GROUP_MODEL_FROM=1000.
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env
  const seeds = Number(env?.['GROUP_MODEL_SEEDS'] ?? 12)
  const from = Number(env?.['GROUP_MODEL_FROM'] ?? 1)
  for (let seed = from; seed < from + seeds; seed += 1)
    it(`converges and keeps secrets from who's out (seed ${seed})`, async () => {
      expect(await play(seed, 40)).toEqual([])
    }, 120_000)
})
