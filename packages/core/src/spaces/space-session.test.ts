// A group's space room (ADR-0067, The room and the ephemeral channel): member devices prove each
// connection with a bound hello, catch the chat and the group's state up across all of them, and
// pass presence and typing to live co-members only. A device `accepts` no longer takes is let go
// of at once, and a departed member's device in the room gets its device log and a nonce, nothing
// else. The model-based test at the end plays random histories over six member devices.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { appendMessage, type ChatLog, emptyLog, type LogEntry } from '../chat/chat-log.ts'
import { appendDeviceEntry, type DeviceLog, emptyDeviceLog } from '../devices/device-log.ts'
import { base32Encode, utf8Encode } from '../encoding/bytes.ts'
import { canonicalBytes, type Json } from '../encoding/canonical.ts'
import type { Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import { type Body, openEnvelope, sealEnvelope } from '../messages/envelope.ts'
import {
  createMemoryNetwork,
  fakeCrypto,
  fakeSealCrypto,
  fakeSigner,
  flush,
  type MemoryNetwork,
} from '../testing/testing.ts'
import type { Room, RoomName } from '../transport/transport.ts'
import { appendSpaceEntry, heldView, openSpace, type SpaceWrite } from './space.ts'
import {
  absorbSpaceParts,
  mergeSpaceLog,
  planSpaceMail,
  type SpaceHeld,
  summarizeSpace,
} from './space-mail.ts'
import { spaceChat } from './space-rooms.ts'
import {
  type SpaceAccepted,
  type SpaceSession,
  type SpaceSessionEvent,
  type SpaceSessionOptions,
  type SpaceStateBody,
  startSpaceSession,
} from './space-session.ts'
import { readSpaceState, type SpaceStateParts, type SpaceSummary } from './space-summary.ts'

const crypto = fakeCrypto
const { random } = fakeSealCrypto(7)
const NOW = 1_000_000
const ROOM = 'space:today' as RoomName

const owner = fakeSigner('owner')
const ownerPhone = fakeSigner('owner phone')
const ann = fakeSigner('ann')
const annPhone = fakeSigner('ann phone')
const ben = fakeSigner('ben')

const bytes16 = async (label: string) =>
  base32Encode((await crypto.sha256(utf8Encode(label))).subarray(0, 16))
/** A group with real state: the owner's writer, and Ann and Ben in, as each device holds it. */
async function realGroup() {
  const ownerLog = emptyDeviceLog(owner.id)
  const s0 = await crypto.sha256(utf8Encode('secret 0'))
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
  const write = async (change: SpaceWrite) => {
    const result = await appendSpaceEntry(crypto, held.space, held.logs, owner, change, 20)
    if (!result.ok) throw new Error(result.error)
    held = { ...held, space: result.value.space }
  }
  await write({ kind: 'add', member: ann.id, inc: await bytes16('inc ann'), name: 'Ann' })
  held = await mergeSpaceLog(crypto, held, emptyDeviceLog(ann.id))
  // Ann's device was welcomed here, and heard nothing since.
  const annHeld = held
  await write({ kind: 'add', member: ben.id, inc: await bytes16('inc ben'), name: 'Ben' })
  held = await mergeSpaceLog(crypto, held, emptyDeviceLog(ben.id))
  await write({ kind: 'name', name: 'Night Owls' })
  return {
    ownerHeld: held,
    annHeld,
    rekey: async (secret: Uint8Array) => {
      await write({ kind: 'rekey', secret })
      return { ...held, secrets: new Map([...held.secrets, [1, secret]]) }
    },
  }
}

/** The group every room here is for: the one `realGroup` opens, the same each time. */
const SPACE = (await realGroup()).ownerHeld.space.space
const CHAT = spaceChat(SPACE)
const NOTHING: SpaceSummary = { head: null, tombs: {}, members: {}, gen: -1 }

/** Who is in, as one device holds it: each live member's devices, and the cut of each one gone. */
interface Roster {
  readonly members: Map<PeerId, Set<PeerId>>
  readonly cuts: Map<PeerId, number>
}
const rosterOf = (members: Record<PeerId, readonly Signer[]>): Roster => ({
  members: new Map(
    Object.entries(members).map(([member, devices]) => [
      member,
      new Set(devices.map((device) => device.id)),
    ]),
  ),
  cuts: new Map(),
})
const copyRoster = (roster: Roster): Roster => ({
  members: new Map([...roster.members].map(([member, devices]) => [member, new Set(devices)])),
  cuts: new Map(roster.cuts),
})
const accepting =
  (roster: Roster, identity: PeerId) =>
  (device: PeerId): SpaceAccepted | undefined => {
    for (const [member, devices] of roster.members)
      if (devices.has(device)) return { member, self: member === identity }
    return undefined
  }
/** A live device's entries all count; a device gone, those up to its cut, as a tomb says. */
const counting = (roster: Roster) => (entry: LogEntry) =>
  [...roster.members.values()].some((devices) => devices.has(entry.author)) ||
  entry.seq <= (roster.cuts.get(entry.author) ?? 0)
/** Takes a device out on `roster`, cut at the entries it had signed. */
function removeDevice(roster: Roster, device: PeerId, signed: number) {
  for (const devices of roster.members.values())
    if (devices.delete(device)) roster.cuts.set(device, signed)
}

interface Device {
  readonly signer: Signer
  readonly identity: PeerId
  readonly roster: Roster
  readonly network: MemoryNetwork
  session: SpaceSession
  events: SpaceSessionEvent[]
  log: ChatLog
  /** Every envelope it was sent, across its sessions. */
  readonly heard: Uint8Array[]
  /** What it handed `takeState`, and whom it was asked by in `missingState`. */
  readonly took: { member: PeerId; device: PeerId; state: SpaceStateBody }[]
  readonly asked: { member: PeerId; device: PeerId }[]
  close(): Promise<void>
}

type Extra = Partial<
  Pick<
    SpaceSessionOptions,
    'summary' | 'missingState' | 'takeState' | 'deviceLog' | 'instance' | 'onTwin' | 'presence'
  >
> & { readonly handle?: () => string; readonly log?: ChatLog }

/** A device joining the room on a transport of its own. */
async function join(
  network: MemoryNetwork,
  signer: Signer,
  identity: PeerId,
  roster: Roster,
  extra: Extra = {},
): Promise<Device> {
  const heard: Uint8Array[] = []
  const device: Device = {
    signer,
    identity,
    roster,
    network,
    session: undefined as unknown as SpaceSession,
    events: [],
    log: extra.log ?? emptyLog(CHAT),
    heard,
    took: [],
    asked: [],
    close: async () => undefined,
  }
  await restart(device, extra)
  return device
}

/** Starts the device's session afresh, in the room again, with the log it holds. */
async function restart(device: Device, extra: Extra = {}) {
  const transport = device.network.transport()
  const room = await transport.join(ROOM)
  room.onMessage((_from, bytes) => device.heard.push(bytes))
  device.events = []
  device.session = startSpaceSession({
    crypto,
    signer: device.signer,
    space: SPACE,
    rooms: [room],
    handle: extra.handle ?? (() => device.signer.id.slice(0, 6)),
    presence: extra.presence ?? (() => ({ status: 'online', message: '' })),
    log: extra.log ?? device.log,
    now: () => NOW,
    random,
    onEvent: (event) => {
      device.events.push(event)
      if (event.type === 'log') device.log = event.log
    },
    accepts: accepting(device.roster, device.identity),
    authors: () => counting(device.roster),
    summary: extra.summary ?? (async () => NOTHING),
    missingState: async (member, from, summary) => {
      device.asked.push({ member, device: from })
      return extra.missingState?.(member, from, summary) ?? []
    },
    takeState: async (member, from, state) => {
      device.took.push({ member, device: from, state })
      await extra.takeState?.(member, from, state)
    },
    ...(extra.deviceLog === undefined ? {} : { deviceLog: extra.deviceLog }),
    ...(extra.instance === undefined ? {} : { instance: extra.instance }),
    ...(extra.onTwin === undefined ? {} : { onTwin: extra.onTwin }),
  })
  device.close = async () => {
    await device.session.close()
    transport.disconnect()
  }
}

/** What a device was sent, opened, from whom. */
async function heardBy(device: Device, from = 0): Promise<{ from: PeerId; body: Body }[]> {
  const out: { from: PeerId; body: Body }[] = []
  for (const bytes of device.heard.slice(from)) {
    const opened = await openEnvelope(crypto, CHAT, bytes)
    if (opened.ok) out.push({ from: opened.value.from, body: opened.value.body })
  }
  return out
}

const texts = (device: Device) => device.log.entries.map((entry) => entry.text)
const of = <T extends SpaceSessionEvent['type']>(device: Device, type: T) =>
  device.events.filter(
    (event): event is Extract<SpaceSessionEvent, { type: T }> => event.type === type,
  )

/** The cast: the owner on two devices, Ann on two, Ben on one; everyone holds everyone in. */
const CAST = { [owner.id]: [owner, ownerPhone], [ann.id]: [ann, annPhone], [ben.id]: [ben] }
async function everyone(network = createMemoryNetwork(), extra: Extra = {}) {
  const roster = rosterOf(CAST)
  const start = (signer: Signer, identity: PeerId) =>
    join(network, signer, identity, copyRoster(roster), extra)
  return {
    network,
    o: await start(owner, owner.id),
    op: await start(ownerPhone, owner.id),
    a: await start(ann, ann.id),
    ap: await start(annPhone, ann.id),
    b: await start(ben, ben.id),
  }
}

describe('space sessions', () => {
  it('proves each member device, shows each member online once, and chats across all', async () => {
    const { o, op, a, ap, b } = await everyone()
    await flush()
    // The owner's two devices are one member to Ann: one online, a sighting from each.
    expect(of(a, 'online').map((event) => event.member)).toEqual(
      expect.arrayContaining([owner.id, ben.id]),
    )
    expect(of(a, 'online').filter((event) => event.member === owner.id)).toHaveLength(1)
    expect(
      new Set(of(a, 'seen').flatMap((e) => (e.member === owner.id ? [e.device] : []))),
    ).toEqual(new Set([owner.id, ownerPhone.id]))
    expect(of(a, 'met').filter((event) => event.member === owner.id)).toEqual([
      { type: 'met', member: owner.id, room: ROOM },
    ])
    // Your own other devices aren't co-members: nobody shows themselves online.
    expect([...a.session.online()].sort()).toEqual([owner.id, ben.id].sort())
    expect([...o.session.online()].sort()).toEqual([ann.id, ben.id].sort())
    expect(of(o, 'online').map((event) => event.member)).not.toContain(owner.id)

    await op.session.send('from the phone')
    await flush()
    await a.session.send('hi all')
    await flush()
    for (const device of [o, op, a, ap, b])
      expect(texts(device).sort()).toEqual(['from the phone', 'hi all'])
  })

  it('catches a device up on what was written while it was away', async () => {
    const network = createMemoryNetwork()
    const roster = rosterOf(CAST)
    const o = await join(network, owner, owner.id, copyRoster(roster))
    const b = await join(network, ben, ben.id, copyRoster(roster))
    await flush()
    await o.session.send('one')
    await b.session.send('two')
    await flush()
    const a = await join(network, ann, ann.id, copyRoster(roster))
    await flush()
    expect(texts(a)).toEqual(texts(o))
    expect(texts(a).sort()).toEqual(['one', 'two'])
    // How far it has the chat, per device it heard from.
    expect(of(o, 'has')).toContainEqual({
      type: 'has',
      member: ann.id,
      device: ann.id,
      have: {},
    })
  })

  it('passes presence, typing and bye to co-members only, never your own devices', async () => {
    let status: 'online' | 'away' = 'online'
    const { o, op, a } = await everyone(createMemoryNetwork(), {
      presence: () => ({ status, message: status === 'away' ? 'brb' : '' }),
    })
    await flush()
    const mark = op.heard.length
    o.session.typing(true)
    status = 'away'
    o.session.announce()
    await flush()
    expect(of(a, 'typing')).toContainEqual({
      type: 'typing',
      member: owner.id,
      device: owner.id,
      active: true,
    })
    expect(of(a, 'presence').at(-1)).toEqual({
      type: 'presence',
      member: owner.id,
      device: owner.id,
      presence: { status: 'away', message: 'brb' },
    })
    // The owner's phone hears Ann and Ben, never the owner's other device.
    expect(of(op, 'typing')).toEqual([])
    expect(of(op, 'presence').filter((event) => event.member === owner.id)).toEqual([])

    // A bye takes one device out; the member goes offline with their last.
    o.session.goodbye()
    await flush()
    expect(of(a, 'offline')).toEqual([])
    op.session.goodbye()
    await flush()
    expect(of(a, 'offline')).toEqual([{ type: 'offline', member: owner.id }])
    const fromOwner = (await heardBy(op, mark)).filter(({ from }) => from === owner.id)
    for (const type of ['typing', 'presence', 'bye', 'hello'])
      expect(fromOwner.map(({ body }) => body.type)).not.toContain(type)
  })

  it('answers a nonce it held back once the device is taken in', async () => {
    const network = createMemoryNetwork()
    const roster = rosterOf({ [owner.id]: [owner], [ann.id]: [ann] })
    const o = await join(network, owner, owner.id, copyRoster(roster))
    // Ben knows he's in; the owner's device hasn't heard of his add yet.
    const b = await join(network, ben, ben.id, rosterOf({ [owner.id]: [owner], [ben.id]: [ben] }))
    await flush()
    expect(o.session.online()).toEqual([])
    expect(b.session.online()).toEqual([])
    expect((await heardBy(b)).map(({ body }) => body.type)).toEqual(['nonce'])

    o.roster.members.set(ben.id, new Set([ben.id]))
    o.session.recheck()
    await flush()
    expect(o.session.online()).toEqual([ben.id])
    expect(b.session.online()).toEqual([owner.id])
  })

  it('notices its own key in another run', async () => {
    const network = createMemoryNetwork()
    const roster = rosterOf(CAST)
    const twins: string[] = []
    for (const instance of ['aaaaaaaa', 'bbbbbbbb'])
      await join(network, owner, owner.id, copyRoster(roster), {
        instance,
        onTwin: () => twins.push(instance),
      })
    await join(network, ann, ann.id, copyRoster(roster), { instance: 'aaaaaaaa' })
    await flush()
    expect([...new Set(twins)].sort()).toEqual(['aaaaaaaa', 'bbbbbbbb'])
  })
})

describe('a space room with someone in it who shouldn’t be', () => {
  it('proves nothing from a relay forwarding hellos between two rooms', async () => {
    // Ann and Ben never meet: each is in a room alone with Eve, who passes everything across
    // with one certificate for both sides.
    const network = createMemoryNetwork()
    const eve = network.transport('e'.repeat(64))
    const left = await eve.join('space:left')
    const right = await eve.join('space:right')
    const relayed: Uint8Array[] = []
    const relay = (here: Room, there: Room) =>
      here.onMessage((_from, bytes) => {
        relayed.push(bytes)
        for (const peer of there.peers()) there.send(peer, bytes)
      })
    relay(left, right)
    relay(right, left)
    const roster = rosterOf(CAST)
    const side = async (name: RoomName, signer: Signer) => {
      const events: SpaceSessionEvent[] = []
      let log = emptyLog(CHAT)
      const session = startSpaceSession({
        crypto,
        signer,
        space: SPACE,
        rooms: [await network.transport().join(name)],
        handle: () => 'Someone',
        presence: () => ({ status: 'online', message: '' }),
        log,
        now: () => NOW,
        random,
        onEvent: (event) => {
          events.push(event)
          if (event.type === 'log') log = event.log
        },
        accepts: accepting(copyRoster(roster), signer.id),
        authors: () => counting(roster),
        summary: async () => NOTHING,
        missingState: async () => [],
        takeState: async () => undefined,
      })
      return { session, events, log: () => log }
    }
    const a = await side('space:left', ann)
    const b = await side('space:right', ben)
    await flush()
    expect(a.session.online()).toEqual([])
    expect(b.session.online()).toEqual([])
    await a.session.send('secret plans')
    a.session.typing(true)
    a.session.announceSpace()
    await flush()
    const types = new Set<string>()
    for (const bytes of relayed) {
      const opened = await openEnvelope(crypto, CHAT, bytes)
      if (opened.ok) types.add(opened.value.body.type)
    }
    expect(types).toContain('hello')
    for (const type of ['log-entries', 'log-sync', 'typing', 'presence', 'space-summary'])
      expect(types).not.toContain(type)
    expect(b.log().entries).toEqual([])
    expect(b.events).toEqual([])
  })

  it('ignores replayed hellos and anything else from a connection that never proved', async () => {
    const network = createMemoryNetwork()
    const roster = rosterOf(CAST)
    const o = await join(network, owner, owner.id, copyRoster(roster))
    const a = await join(network, ann, ann.id, copyRoster(roster))
    await flush()
    const before = o.events.length

    // Eve holds envelopes of Ann's: a hello before binding, one bound to another channel, and
    // the rest of what a member says. Her own connection gets the owner's nonce like any other.
    const eveRoom = await network.transport().join(ROOM)
    const nonces: string[] = []
    eveRoom.onMessage(async (_from, bytes) => {
      const opened = await openEnvelope(crypto, CHAT, bytes)
      if (opened.ok && opened.value.body.type === 'nonce') nonces.push(opened.value.body.nonce)
    })
    await flush()
    const later = await appendMessage(emptyLog(CHAT), ann, 'not from Ann', NOW)
    const state: Body = {
      type: 'space-state',
      space: SPACE,
      summary: NOTHING,
      chain: [],
      tombs: [],
      logs: [],
      books: {},
    }
    const kept: Body[] = [
      { type: 'hello', handle: 'Ann' },
      {
        type: 'hello',
        handle: 'Ann',
        binding: { nonce: nonces[0] ?? '', local: 'a'.repeat(64), remote: 'b'.repeat(64) },
      },
      { type: 'typing', active: true },
      { type: 'presence', status: 'busy', message: 'eve' },
      { type: 'log-sync', have: {} },
      { type: 'log-entries', entries: [later.entry] },
      { type: 'space-summary', summary: NOTHING },
      state,
      { type: 'bye' },
    ]
    for (const peer of eveRoom.peers())
      for (const body of kept) eveRoom.send(peer, await sealEnvelope(ann, CHAT, NOW, body))
    await flush()
    expect(o.events.slice(before)).toEqual([])
    expect(o.took).toEqual([])
    expect(o.asked.filter(({ device }) => device === ann.id)).toHaveLength(1)
    expect(texts(o)).toEqual([])

    // The real Ann is still there, and still online.
    expect(o.session.online()).toEqual([ann.id])
    await a.session.send('still here')
    await flush()
    expect(texts(o)).toEqual(['still here'])
  })

  it('gives a departed member’s device its device log and a nonce, then nothing', async () => {
    const network = createMemoryNetwork()
    let ownerLog: DeviceLog = emptyDeviceLog(owner.id)
    const added = await appendDeviceEntry(
      crypto,
      ownerLog,
      owner,
      { kind: 'add', device: ownerPhone.id, name: 'Phone' },
      1,
    )
    if (!added.ok) throw new Error(added.error)
    ownerLog = added.log
    // Ben left; he still holds the old secret, and thinks everyone is in.
    const live = rosterOf({ [owner.id]: [owner, ownerPhone], [ann.id]: [ann] })
    const o = await join(network, owner, owner.id, copyRoster(live), { deviceLog: () => ownerLog })
    const a = await join(network, ann, ann.id, copyRoster(live))
    const b = await join(network, ben, ben.id, rosterOf(CAST))
    await flush()
    await o.session.send('after Ben left')
    o.session.typing(true)
    o.session.announce()
    o.session.announceSpace()
    a.session.typing(true)
    await b.session.send('let me back in')
    await flush()

    const heard = await heardBy(b)
    expect(new Set(heard.map(({ body }) => body.type))).toEqual(new Set(['device-log', 'nonce']))
    expect(heard.filter(({ body }) => body.type === 'nonce')).toHaveLength(2)
    expect(o.session.online()).toEqual([ann.id])
    expect(texts(o)).toEqual(['after Ben left'])
    expect(texts(a)).toEqual(['after Ben left'])
    expect(o.asked.map(({ device }) => device)).not.toContain(ben.id)
    expect(o.took).toEqual([])
    expect(b.events.filter((event) => event.type !== 'log')).toEqual([])
  })

  it('lets go of a removed member at once, and of a removed device without the rest', async () => {
    const { o, op, a, ap, b } = await everyone()
    await flush()
    expect([...o.session.online()].sort()).toEqual([ann.id, ben.id].sort())

    // Ben is removed: every device lets him go as soon as it rechecks, before anything else.
    for (const device of [o, op, a, ap]) {
      removeDevice(device.roster, ben.id, 0)
      device.roster.members.delete(ben.id)
      device.session.recheck()
      expect(of(device, 'offline')).toEqual([{ type: 'offline', member: ben.id }])
    }
    const benMark = b.heard.length
    // Ann's phone is taken off her log: Ann stays online, the phone gets nothing more.
    for (const device of [o, op, a]) {
      removeDevice(device.roster, annPhone.id, 0)
      device.session.recheck()
    }
    const phoneMark = ap.heard.length
    expect(of(o, 'offline')).toEqual([{ type: 'offline', member: ben.id }])
    expect(o.session.online()).toEqual([ann.id])

    await o.session.send('just us')
    o.session.typing(true)
    o.session.announce()
    o.session.announceSpace()
    await a.session.send('yes')
    await b.session.send('ben again')
    await ap.session.send('from the old phone')
    await flush()
    for (const device of [o, op, a]) expect(texts(device).sort()).toEqual(['just us', 'yes'])
    const fromLive = async (device: Device, mark: number) =>
      (await heardBy(device, mark)).filter(({ from }) =>
        [owner.id, ownerPhone.id, ann.id].includes(from),
      )
    expect(await fromLive(b, benMark)).toEqual([])
    expect(await fromLive(ap, phoneMark)).toEqual([])

    // Ann's laptop going takes Ann offline.
    await a.close()
    await flush()
    expect(of(o, 'offline').at(-1)).toEqual({ type: 'offline', member: ann.id })
    expect(o.session.online()).toEqual([])
  })

  it('catches the chat up to the tomb cut, so log-sync settles the same everywhere', async () => {
    const network = createMemoryNetwork()
    const roster = rosterOf({ [owner.id]: [owner], [ann.id]: [ann], [ben.id]: [ben] })
    const o = await join(network, owner, owner.id, copyRoster(roster))
    const b = await join(network, ben, ben.id, copyRoster(roster))
    await flush()
    for (const text of ['b1', 'b2', 'b3']) await b.session.send(text)
    await flush()
    expect(texts(o)).toEqual(['b1', 'b2', 'b3'])

    // Ben's tomb cuts him at 2: the owner still holds his third, which no longer counts.
    removeDevice(o.roster, ben.id, 2)
    o.roster.members.delete(ben.id)
    o.session.recheck()
    const late = copyRoster(o.roster)
    const a = await join(network, ann, ann.id, late)
    await flush()
    expect(texts(a)).toEqual(['b1', 'b2'])
    const sent = (await heardBy(a)).flatMap(({ body }) =>
      body.type === 'log-entries' ? body.entries.map((entry) => entry.text) : [],
    )
    expect(sent).not.toContain('b3')
    const counted = (device: Device) =>
      device.log.entries.filter(counting(device.roster)).map((entry) => entry.text)
    expect(counted(o)).toEqual(counted(a))

    // A letter brings Ben's third and a fourth: neither counts, wherever it comes from.
    const more = await appendMessage(b.log, ben, 'b4', NOW)
    await a.session.takeEntries([...b.log.entries, more.entry])
    expect(texts(a)).toEqual(['b1', 'b2'])
  })
})

/** What `device` lacks of `held`, by its summary: `mail:space`'s plan, less `secret` and `pad`. */
async function stateFor(
  held: SpaceHeld,
  self: Signer,
  identity: PeerId,
  member: PeerId,
  device: PeerId,
  summary: SpaceSummary,
): Promise<SpaceStateBody[]> {
  const letters = await planSpaceMail(
    crypto,
    held,
    { identity, device: self.id },
    new Map([[device, { known: summary, carried: new Set(), told: undefined }]]),
  )
  return letters
    .filter((letter) => letter.member === member && letter.devices.includes(device))
    .map((letter) => {
      const { secret: _secret, pad: _pad, ...rest } = letter.body as Record<string, Json>
      return rest as unknown as SpaceStateBody
    })
    .filter((state) => state.chain.length + state.tombs.length + state.logs.length > 0)
}

const partsOf = (state: SpaceStateBody): SpaceStateParts => {
  const parts = readSpaceState(state)
  if (parts === undefined) throw new Error('malformed state')
  return parts
}

describe('space state in the room', () => {
  it('passes the chain, tombs and logs by summaries, and never a secret', async () => {
    const { ownerHeld, annHeld, rekey } = await realGroup()
    const network = createMemoryNetwork()
    const roster = rosterOf({ [owner.id]: [owner], [ann.id]: [ann], [ben.id]: [ben] })
    const helds = new Map<PeerId, SpaceHeld>([
      [owner.id, ownerHeld],
      [ann.id, annHeld],
    ])
    const devices = new Map<PeerId, Device>()
    const hooks = (signer: Signer): Extra => ({
      summary: () => summarizeSpace(crypto, helds.get(signer.id) as SpaceHeld),
      missingState: (member, device, summary) =>
        stateFor(helds.get(signer.id) as SpaceHeld, signer, signer.id, member, device, summary),
      takeState: async (member, device, state) => {
        const before = await summarizeSpace(crypto, helds.get(signer.id) as SpaceHeld)
        const { held } = await absorbSpaceParts(
          crypto,
          helds.get(signer.id) as SpaceHeld,
          [{ parts: partsOf(state), sender: member, from: device }],
          NOW,
        )
        helds.set(signer.id, held)
        const after = await summarizeSpace(crypto, held)
        if (JSON.stringify(after) !== JSON.stringify(before))
          devices.get(signer.id)?.session.announceSpace()
      },
    })
    for (const signer of [owner, ann])
      devices.set(
        signer.id,
        await join(network, signer, signer.id, copyRoster(roster), hooks(signer)),
      )
    await flush(5000)
    const view = (id: PeerId) => {
      const held = helds.get(id) as SpaceHeld
      return heldView(crypto, held.space, held.logs)
    }
    const annView = await view(ann.id)
    expect(annView.name).toBe('Night Owls')
    expect([...annView.members.keys()].sort()).toEqual([owner.id, ann.id, ben.id].sort())
    expect(annView.chain.map((entry) => entry.sig)).toEqual(
      (await view(owner.id)).chain.map((entry) => entry.sig),
    )
    expect(await summarizeSpace(crypto, helds.get(ann.id) as SpaceHeld)).toEqual(
      await summarizeSpace(crypto, helds.get(owner.id) as SpaceHeld),
    )

    // A rekey reaches Ann as a chain entry: its secret only ever goes sealed, by mail.
    helds.set(owner.id, await rekey(await crypto.sha256(utf8Encode('secret 1'))))
    devices.get(owner.id)?.session.announceSpace()
    await flush(5000)
    expect((await view(ann.id)).gen).toBe(1)
    expect([...(helds.get(ann.id) as SpaceHeld).secrets.keys()]).toEqual([0])

    const a = devices.get(ann.id) as Device
    const states = (await heardBy(a)).filter(({ body }) => body.type === 'space-state')
    expect(states.length).toBeGreaterThan(0)
    for (const { body } of states) {
      expect(Object.keys(body).sort()).toEqual(
        ['books', 'chain', 'logs', 'space', 'summary', 'tombs', 'type'].sort(),
      )
      expect(canonicalBytes(body as unknown as Json).length).toBeLessThanOrEqual(60 * 1024)
    }
    expect(a.took.every(({ member, device }) => member === owner.id && device === owner.id)).toBe(
      true,
    )
  })

  it('sends only the state’s own fields, and nothing too big for an envelope', async () => {
    const network = createMemoryNetwork()
    const roster = rosterOf({ [owner.id]: [owner], [ann.id]: [ann] })
    const small: SpaceStateBody = {
      space: SPACE,
      summary: NOTHING,
      chain: [{ n: 1 }],
      tombs: [],
      logs: [],
      books: {},
    }
    const leaky = { ...small, secret: { gen: 0, secret: 'a'.repeat(52) }, pad: '  ' }
    const huge: SpaceStateBody = { ...small, chain: [{ junk: 'x'.repeat(61 * 1024) }] }
    const other: SpaceStateBody = { ...small, space: await bytes16('another group') }
    await join(network, owner, owner.id, copyRoster(roster), {
      missingState: async () => [huge, leaky as SpaceStateBody, other, small],
    })
    const a = await join(network, ann, ann.id, copyRoster(roster))
    await flush()
    const states = (await heardBy(a)).flatMap(({ body }) =>
      body.type === 'space-state' ? [body] : [],
    )
    expect(states).toEqual([
      { type: 'space-state', ...small },
      { type: 'space-state', ...other },
      { type: 'space-state', ...small },
    ])
    // A state for another group is never taken.
    expect(a.took.map(({ state }) => state)).toEqual([small, small])
  })
})

// The model: six member devices of four members in one room. Each step, a device says something,
// types, leaves or comes back, announces its state, has one of its own devices taken off its log,
// or a member is removed. Removals reach every live device at once, as a tomb or device-log
// removal would, cut at what the removed device had signed; a removed device keeps running with
// what it held, and keeps talking, as a member with an old secret could.
//
// After every step:
// - A removed device has heard nothing from a live device since its removal, besides device logs
//   and nonces.
// - Each live device in the room shows online exactly the live members with a device in the room,
//   and its `online`/`offline` events agree.
// - No live device holds a removed device's entry past its cut.
// At the end, every live device comes back and announces: all of them hold the same chat, with
// every entry a live device wrote.
const MEMBERS = [['owner', 'owner phone'], ['ann', 'ann phone'], ['ben'], ['cat']] as const
const DEVICES = MEMBERS.flatMap((names, member) =>
  names.map((name) => ({ signer: fakeSigner(`m:${name}`), member })),
)
const IDENTITIES = MEMBERS.map((names) => fakeSigner(`m:${names[0]}`).id)

type Op =
  | {
      readonly kind: 'say' | 'type' | 'away' | 'back' | 'announce' | 'drop'
      readonly device: number
    }
  | { readonly kind: 'remove'; readonly member: number }

const op: fc.Arbitrary<Op> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constantFrom('say', 'type', 'away', 'back', 'announce', 'drop'),
      device: fc.nat({ max: DEVICES.length - 1 }),
    }),
    weight: 6,
  },
  // The owner is in until the group closes.
  {
    arbitrary: fc.record({ kind: fc.constant('remove'), member: fc.integer({ min: 1, max: 3 }) }),
    weight: 1,
  },
) as fc.Arbitrary<Op>

describe('a space room, model-based', () => {
  it('lets removed devices go at once and settles every live device on one chat', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 4, maxLength: 14 }), async (ops) => {
        const network = createMemoryNetwork()
        const start = rosterOf(
          Object.fromEntries(
            MEMBERS.map((_, member) => [
              IDENTITIES[member] as PeerId,
              DEVICES.filter((device) => device.member === member).map((device) => device.signer),
            ]),
          ),
        )
        const devices: Device[] = []
        for (const { signer, member } of DEVICES)
          devices.push(await join(network, signer, IDENTITIES[member] as PeerId, copyRoster(start)))
        const present = new Set(devices.map((_, index) => index))
        const removedAt = new Map<number, number>()
        const signed = devices.map(() => 0)
        const written: { device: number; text: string }[] = []
        const live = (index: number) => !removedAt.has(index)
        await flush()

        const remove = (indexes: readonly number[]) => {
          for (const index of indexes) {
            if (!live(index)) continue
            const device = devices[index] as Device
            removedAt.set(index, device.heard.length)
            for (const [other, holder] of devices.entries())
              if (live(other))
                removeDevice(holder.roster, device.signer.id, signed[index] as number)
          }
          for (const [other, holder] of devices.entries()) {
            if (!live(other)) continue
            for (const [member, set] of [...holder.roster.members])
              if (set.size === 0) holder.roster.members.delete(member)
            holder.session.recheck()
          }
        }

        const check = async () => {
          for (const [index, mark] of removedAt) {
            const heard = await heardBy(devices[index] as Device, mark)
            const fromLive = heard.filter(({ from }) =>
              devices.some((device, other) => live(other) && device.signer.id === from),
            )
            for (const { body } of fromLive) expect(['device-log', 'nonce']).toContain(body.type)
          }
          for (const index of present) {
            if (!live(index)) continue
            const device = devices[index] as Device
            const expected = new Set(
              [...present]
                .filter((other) => live(other))
                .map((other) => IDENTITIES[(DEVICES[other] as { member: number }).member])
                .filter((member) => member !== device.identity),
            )
            expect(new Set(device.session.online())).toEqual(expected)
            const shown = new Set<PeerId>()
            for (const event of device.events) {
              if (event.type === 'online') {
                expect(shown.has(event.member)).toBe(false)
                shown.add(event.member)
              }
              if (event.type === 'offline') {
                expect(shown.has(event.member)).toBe(true)
                shown.delete(event.member)
              }
            }
            expect(shown).toEqual(expected)
          }
          for (const [index, device] of devices.entries()) {
            if (!live(index)) continue
            for (const entry of device.log.entries) {
              const author = devices.findIndex((other) => other.signer.id === entry.author)
              if (!live(author))
                expect(entry.seq).toBeLessThanOrEqual(device.roster.cuts.get(entry.author) ?? 0)
            }
          }
        }

        for (const step of ops) {
          if (step.kind === 'remove') {
            remove(DEVICES.flatMap(({ member }, index) => (member === step.member ? [index] : [])))
          } else {
            const index = step.device
            const device = devices[index] as Device
            switch (step.kind) {
              case 'say':
                if (!present.has(index)) break
                signed[index] = (signed[index] as number) + 1
                await device.session.send(`${index}:${signed[index]}`)
                if (live(index)) written.push({ device: index, text: `${index}:${signed[index]}` })
                break
              case 'type':
                if (present.has(index)) device.session.typing(true)
                break
              case 'away':
                if (!present.has(index)) break
                present.delete(index)
                await device.close()
                break
              case 'back':
                if (present.has(index)) break
                present.add(index)
                await restart(device)
                break
              case 'announce':
                if (present.has(index)) device.session.announceSpace()
                break
              case 'drop': {
                // One of a member's devices taken off their log, while another stays.
                const { member } = DEVICES[index] as { member: number }
                const others = DEVICES.filter(
                  (other, at) => other.member === member && at !== index && live(at),
                )
                if (others.length > 0) remove([index])
                break
              }
            }
          }
          await flush()
          await check()
        }

        for (const [index, device] of devices.entries())
          if (live(index) && !present.has(index)) {
            present.add(index)
            await restart(device)
          }
        await flush()
        for (const [index, device] of devices.entries())
          if (live(index)) device.session.announceSpace()
        await flush()
        await check()
        const chats = devices.flatMap((device, index) =>
          live(index)
            ? [device.log.entries.map((entry) => `${entry.author}/${entry.seq}`).sort()]
            : [],
        )
        for (const chat of chats) expect(chat).toEqual(chats[0])
        for (const [index, device] of devices.entries()) {
          if (!live(index)) continue
          for (const { text } of written.filter(({ device: by }) => live(by)))
            expect(texts(device)).toContain(text)
        }
      }),
      { numRuns: 25 },
    )
  })
})
