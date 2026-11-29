// Group spaces on this device (ADR-0067, #309): the groups it holds, what it signs into them, the
// `mail:space` it sends and takes, the space cards your own devices pass each other, and each
// group's space session while it's open. core's spaces/ code decides what counts; this decides
// when to sign, what to send to whom and under which tags, and keeps it all in storage.
//
// Who signs what:
//
// | Change                  | Signed by                                                   |
// | ----------------------- | ----------------------------------------------------------- |
// | open, add, name, rekey  | the owner's device-log writer only                          |
// | pin, close              | the same                                                    |
// | removal tomb            | any active device of the owner                              |
// | leave tomb              | any active device of the member                             |
// | Lighthouse statement    | each member device, for its own identity                    |
//
// Sending:
// - What this device signs goes at once to the live members' devices (and, for a leave, to your
//   other devices). Everything else it took or learned goes 5 seconds after the last change
//   (`SPACE_MAIL_WAIT_MS`), at most `SPACE_LETTERS_PER_DAY` such letters a UTC day per group.
// - A letter to a member goes under the space tags of that member's sealing `gen`. Between
//   friends it goes under their pair tags instead while one of the member's devices hasn't been
//   heard from (it may hold only a newer secret, from a card or a recovery's welcome), for a
//   welcome, and for a member device still on a `gen` 30 days after its successor. A welcome
//   goes from the writer to someone it adds, from any owner device to a friend member never
//   heard from, and from a friend to a member whose devices since are all new (a recovery onto
//   a new device). Letters to your own other devices go under your self mailbox's tags.
// - Mail is fetched under every `gen` from your own sealing `gen` to the newest held, and older
//   ones for 30 days after this device took the next.
//
// The writer replaces the secret when it learns of a tomb, or of a device taken off a live
// member's list, that the newest secret wasn't made after. After an owner recovery the group
// waits: the new writer pins it at once if it held the group when it signed the recover, at the
// head it held then; otherwise the person first checks who the chain adds.
import {
  appendSpaceEntry,
  base32Decode,
  base32Encode,
  type ChatLog,
  type Crypto,
  chatCounts,
  cleanHandle,
  type DeviceLog,
  deviceLogHead,
  deviceState,
  emptyLog,
  err,
  everDevices,
  heardSpace,
  heldChain,
  heldView,
  isSpaceId,
  type Json,
  type Letter,
  type LighthouseAddress,
  type LighthouseStatement,
  type LogEntry,
  type LogHead,
  type LogSummary,
  laterMark,
  MAX_STATEMENT_LIGHTHOUSES,
  MAX_TOMB_DEVICES,
  MAX_WELCOME_PAGES,
  markOf,
  mergeEntries,
  mergeSpace,
  mergeSpaceLog,
  ok,
  openSpace,
  type PeerId,
  planSpaceMail,
  putBook,
  type ReadMark,
  type Result,
  type SealingKey,
  type Signer,
  SPACE_BATCH_BYTES,
  SPACE_LETTERS_PER_DAY,
  SPACE_MAIL_WAIT_MS,
  SPACE_SECRET_BYTES,
  type SpaceBook,
  type SpaceHeld,
  type SpaceLetter,
  type SpaceMailIn,
  type SpacePeer,
  type SpacePresence,
  type SpaceSelf,
  type SpaceSessionEvent,
  type SpaceStateBody,
  type SpaceStatus,
  type SpaceSummary,
  type SpaceTomb,
  type SpaceView,
  type SpaceWriteError,
  sealingGen,
  signLighthouses,
  signSpaceTomb,
  spaceCards,
  spaceChat,
  spaceNews,
  summarizeSpace,
  takeSpaceCards,
  takeSpaceMail,
  unreadAfter,
  utcDate,
} from '@pigeon/core'
import type { Store } from '../../../platform/storage/storage.ts'
import { type GroupEvent, groupEvents } from './group-events.ts'
import {
  groupLetterRecipients,
  groupLetterReput,
  type LetterVerdict,
  type ListHead,
  listOfBody,
} from './group-letters.ts'
import type { GroupSpace, Spaces } from './spaces.ts'
import {
  type DayCount,
  type GroupRecord,
  isChatLog,
  KEYS,
  type StoredSpaceBook,
  type StoredSpacePeer,
  splitGroupRecords,
} from './stored.ts'

export type { GroupEvent } from './group-events.ts'

const DAY = 24 * 60 * 60 * 1000
/** How long an older `gen` is still fetched under after this device took the next. */
export const OLD_GEN_MS = 30 * DAY
/** How long after a `gen`'s successor a device still on it counts as left behind. */
export const LEFT_BEHIND_MS = 30 * DAY
/** Letters waiting for a newer device log, kept per group to take again with the next. */
const MAX_LEFT = 16
/** How long a member's "typing" lasts without a refresh (spaces.ts says how often it's sent). */
export const GROUP_TYPING_MS = 6000

/** A group's chat and session key: `space:<id>`, apart from every friend's id. */
export const groupKey = (id: string): string => spaceChat(id)
/** The group a key names, or undefined for a friend's. */
export const groupIdOf = (key: string): string | undefined => {
  if (!key.startsWith('space:')) return undefined
  const id = key.slice('space:'.length)
  return isSpaceId(id) ? id : undefined
}

/** One `mail:space` letter for the Messenger to seal and put. */
export interface GroupLetter {
  readonly space: string
  /** Whose devices it's sealed to, as one blob. */
  readonly member: PeerId
  readonly devices: readonly PeerId[]
  /**
   * Under the pair tags shared with `member`, your self mailbox's tags for your own devices, or
   * the space tags of one `gen`.
   */
  readonly under:
    | { readonly kind: 'pair' }
    | { readonly kind: 'self' }
    | { readonly kind: 'space'; readonly gen: number; readonly secret: string }
  /** The sealing keys the group's book holds for `devices`; a friend's mail book fills the rest. */
  readonly keys: readonly SealingKey[]
  /** Where their signed statement says to leave mail; empty while none is held. */
  readonly lighthouses: readonly LighthouseAddress[]
  readonly body: Json
}

/** Tags to fetch `mail:space` under: a group's secret for one `gen`. */
export interface GroupSource {
  readonly space: string
  readonly gen: number
  /** The secret, base32, as mail tags are made from it. */
  readonly secret: string
}

export interface GroupMember {
  readonly id: PeerId
  readonly name: string
  readonly owner: boolean
  readonly you: boolean
  readonly online: boolean
  /**
   * Every device ever on their list: whose chat entries are theirs. Never another member's own
   * identity key.
   */
  readonly devices: readonly PeerId[]
  /** Of `devices`, those on their list now. */
  readonly active: readonly PeerId[]
  /** The newest presence one of their devices sent in the group's rooms. */
  readonly presence?: SpacePresence
  /** Typing in the group now. */
  readonly typing?: true
}

/** Someone the chain added who isn't in the group now, as what they wrote still names them. */
export type GroupPast = Pick<GroupMember, 'id' | 'name' | 'devices'>

/**
 * Who wrote a chat entry, by the device that signed it: the member whose identity key it is, else
 * the first member, in the view's order, it's active for now, else the first it ever was; then,
 * the same way, someone no longer in the group.
 */
export function authorOf(view: GroupView, author: PeerId): GroupPast | undefined {
  return (
    view.members.find((member) => member.id === author) ??
    view.members.find((member) => member.active.includes(author)) ??
    view.members.find((member) => member.devices.includes(author)) ??
    view.past.find((member) => member.id === author) ??
    view.past.find((member) => member.devices.includes(author))
  )
}

/** A member the chain adds, as the owner checks them before a pin after a recovery. */
export interface GroupAdded {
  readonly id: PeerId
  readonly name: string
  readonly at: number
}

/** What the Messenger shows of a group. */
export interface GroupView {
  readonly id: string
  /** `space:<id>`: its chat's key. */
  readonly key: string
  readonly name: string
  readonly owner: PeerId
  readonly ownerName: string
  readonly status: SpaceStatus
  /** Live members, the owner first. */
  readonly members: readonly GroupMember[]
  /** You're in it. */
  readonly live: boolean
  readonly isOwner: boolean
  /** This device writes the owner's list: it adds, renames and closes. */
  readonly canWrite: boolean
  /** On another device of the owner's: the device that does. */
  readonly writerDevice?: string
  /** The newest secret's `gen` as the chain says it. */
  readonly gen: number
  /** "<Owner> added you to <Group>", until seen or left. */
  readonly addedBy?: string
  /** After an owner recovery onto a device that took the group from a card: who to check. */
  readonly review?: readonly GroupAdded[]
  /** The head `review` was read from: the pin chains to it, never to one merged since. */
  readonly reviewHead?: string
  readonly log: ChatLog
  readonly unread: number
  readonly mutedUntil?: number
  /** You may write in its chat on this device now. */
  readonly canChat: boolean
  /** Its changes so far, oldest first; none while it waits. */
  readonly events: readonly GroupEvent[]
  /** Everyone the chain adds, in the order first added: after the owner, who takes which colour. */
  readonly added: readonly PeerId[]
  /** Those of `added` no longer in it, for their names and devices on what they wrote. */
  readonly past: readonly GroupPast[]
}

export type GroupError =
  | SpaceWriteError
  | 'unknown'
  | 'not-owner'
  | 'not-friend'
  | 'not-member'
  | 'no-log'

export interface GroupDeps {
  readonly crypto: Crypto
  readonly signer: Signer
  /** Your identity. */
  readonly self: PeerId
  readonly store: Store
  readonly now: () => number
  readonly random: (length: number) => Uint8Array
  /** Your device log as this device keeps it. */
  readonly ownLog: () => DeviceLog
  /** This device writes your device log. */
  readonly isWriter: () => boolean
  /** A friend's device log as kept; undefined for anyone else. */
  readonly friendLog: (id: PeerId) => DeviceLog | undefined
  readonly isFriend: (id: PeerId) => boolean
  /** What you call a friend. */
  readonly nameOf: (id: PeerId) => string
  /** Your own name. */
  readonly handle: () => string
  /** This device's sealing key, bound to it, with its HPKE claim. */
  readonly sealing: () => SealingKey | undefined
  /** Where your mail goes: signed into your Lighthouse statement. */
  readonly lighthouses: () => readonly LighthouseAddress[]
  /** The name of the device that writes your list, for the owner's other devices to point at. */
  readonly writerName: () => string
  /**
   * Seals and puts one letter: the devices it's sealed to once it's on its way. False leaves it
   * for the next send. None when no device of theirs has a key yet: it waits for one.
   */
  readonly mail: (letter: GroupLetter) => Promise<readonly PeerId[] | false>
  /** Runs each open group's space session; without it, groups go by mail alone. */
  readonly spaces?: Spaces | undefined
  /** Calls `tick` after `ms`, for a letter due later. */
  readonly later?: ((ms: number) => void) | undefined
  /** A device log of your own came in a space room. */
  readonly takeOwnLog?: ((log: DeviceLog) => Promise<void>) | undefined
  /** What a group shows changed. */
  readonly onChange?: (() => void) | undefined
  /** Someone else's message arrived in a group's chat. */
  readonly onMessage?: ((group: GroupView, entry: LogEntry) => void) | undefined
  /** A group's chat changed: `wrote`, this device wrote in it. */
  readonly onLog?: ((id: string, wrote: boolean) => void) | undefined
  /** A member's device said in the group's rooms how far it holds the chat. */
  readonly onHas?: ((id: string, member: PeerId, have: LogSummary) => void) | undefined
  /** A member's last proved connection in the group's rooms went. */
  readonly onLeft?: ((id: string, member: PeerId) => void) | undefined
  /** Waits `ms`: for a "typing" to lapse. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined
  readonly stopped: () => boolean
}

interface Group {
  readonly id: string
  held: SpaceHeld
  /** `heldView` of `held`: the counting chain, or the best head held while waiting. */
  view: SpaceView
  peers: Map<PeerId, SpacePeer>
  fresh: Set<string>
  welcome: Set<PeerId>
  heard: Set<PeerId>
  sent: DayCount
  takenAt: Map<number, number>
  keyed?: { readonly ended: readonly string[]; readonly gone: readonly string[] }
  review?: true
  pinAfter?: string
  stated?: string
  addedBy?: PeerId
  read?: ReadMark
  mutedUntil?: number
  readonly joinedAt: number
  log: ChatLog
  left: SpaceMailIn[]
  dueAt?: number
  /** The secret this device's rooms were last placed for. */
  roomSecret?: string
  /** Per member, until when they're typing; and the presence they sent last. */
  readonly typing: Map<PeerId, number>
  readonly presence: Map<PeerId, SpacePresence>
  /**
   * Device-log heads a letter named that were asked for already, as `member/epoch/seq`, and
   * chains a letter was ahead of, as `chain/sender/epoch/seq`.
   */
  readonly asked: Set<string>
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const spaceOfBody = (body: unknown): string | undefined =>
  isObject(body) && isSpaceId(body['space']) ? (body['space'] as string) : undefined

const secretOf = (text: string): Uint8Array | undefined => {
  const bytes = base32Decode(text)
  return bytes.ok && bytes.value.length === SPACE_SECRET_BYTES ? bytes.value : undefined
}

const newestGen = (held: SpaceHeld) => Math.max(-1, ...held.secrets.keys())

const newerHead = (a: LogHead, b: LogHead) =>
  a.epoch > b.epoch || (a.epoch === b.epoch && a.seq > b.seq)

const keyBytes = (id: PeerId): Uint8Array => {
  const bytes = base32Decode(id)
  return bytes.ok ? bytes.value : new Uint8Array()
}

/** Orders two keys by their decoded bytes, as every device does. */
function compareKeys(a: PeerId, b: PeerId): number {
  const x = keyBytes(a)
  const y = keyBytes(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0)
  return x.length - y.length
}

function storedBook(book: SpaceBook): StoredSpaceBook {
  return {
    keys: [...book.keys.values()],
    ...(book.lighthouses === undefined ? {} : { lighthouses: book.lighthouses }),
  }
}

function storedPeer(peer: SpacePeer): StoredSpacePeer {
  return {
    ...(peer.known === undefined ? {} : { known: peer.known }),
    carried: [...peer.carried],
    ...(peer.told === undefined ? {} : { told: peer.told }),
  }
}

function recordOf(group: Group): GroupRecord {
  const { held } = group
  return {
    id: group.id,
    space: held.space,
    logs: [...held.logs.values()],
    books: Object.fromEntries([...held.books].map(([id, book]) => [id, storedBook(book)])),
    secrets: Object.fromEntries(
      [...held.secrets].map(([gen, secret]) => [String(gen), base32Encode(secret)]),
    ),
    takenAt: Object.fromEntries([...group.takenAt].map(([gen, at]) => [String(gen), at])),
    peers: Object.fromEntries([...group.peers].map(([id, peer]) => [id, storedPeer(peer)])),
    fresh: [...group.fresh],
    welcome: [...group.welcome],
    heard: [...group.heard],
    sent: group.sent,
    ...(group.keyed === undefined ? {} : { keyed: group.keyed }),
    ...(group.review === undefined ? {} : { review: group.review }),
    ...(group.pinAfter === undefined ? {} : { pinAfter: group.pinAfter }),
    ...(group.stated === undefined ? {} : { stated: group.stated }),
    ...(group.addedBy === undefined ? {} : { addedBy: group.addedBy }),
    ...(group.read === undefined ? {} : { read: group.read }),
    ...(group.mutedUntil === undefined ? {} : { mutedUntil: group.mutedUntil }),
    joinedAt: group.joinedAt,
  }
}

function heldOf(record: GroupRecord): SpaceHeld {
  const secrets = new Map<number, Uint8Array>()
  for (const [gen, text] of Object.entries(record.secrets)) {
    const secret = secretOf(text)
    if (secret !== undefined) secrets.set(Number(gen), secret)
  }
  return {
    space: record.space,
    logs: new Map(record.logs.map((log) => [log.identity, log])),
    books: new Map(
      Object.entries(record.books).map(([id, book]) => [
        id,
        {
          keys: new Map(book.keys.map((key) => [key.device, key])),
          ...(book.lighthouses === undefined ? {} : { lighthouses: book.lighthouses }),
        },
      ]),
    ),
    secrets,
  }
}

export type GroupSpaces = Awaited<ReturnType<typeof createGroupSpaces>>

export async function createGroupSpaces(deps: GroupDeps) {
  const { crypto, signer, self, store } = deps
  const me: SpaceSelf = { identity: self, device: signer.id }
  const groups = new Map<string, Group>()
  /** Welcome pages, and cards, for a group not held yet: kept to take with the rest. */
  const waitingMail = new Map<string, SpaceMailIn[]>()
  const waitingCards = new Map<string, unknown[]>()
  let connected = false
  let closed = false

  // One change at a time: what's held is read and written by one run, never two.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }
  // Sessions start and stop apart, so a session waiting on what's held never waits on this.
  let sessionQueue: Promise<unknown> = Promise.resolve()

  const today = () => utcDate(deps.now())
  const changed = () => deps.onChange?.()

  // Load what's stored. A record that fails its check is set aside as it was, never written over.
  const { readable, unreadable } = splitGroupRecords(await store.get(KEYS.groups))
  if (unreadable.length > 0) {
    const aside = await store.get(KEYS.unreadableGroups)
    await store.set(KEYS.unreadableGroups, [...(Array.isArray(aside) ? aside : []), ...unreadable])
    await store.set(KEYS.groups, readable)
  }
  for (const record of readable) {
    const held = heldOf(record)
    const key = groupKey(record.id)
    const stored = await store.get(KEYS.log(key))
    const log = isChatLog(stored) && stored.id === key ? stored : emptyLog(key)
    groups.set(record.id, {
      id: record.id,
      held,
      view: await heldView(crypto, held.space, held.logs),
      peers: new Map(
        Object.entries(record.peers).map(([id, peer]) => [
          id,
          { known: peer.known, carried: new Set(peer.carried), told: peer.told },
        ]),
      ),
      fresh: new Set(record.fresh),
      welcome: new Set(record.welcome),
      heard: new Set(record.heard),
      sent: record.sent,
      takenAt: new Map(Object.entries(record.takenAt).map(([gen, at]) => [Number(gen), at])),
      ...(record.keyed === undefined ? {} : { keyed: record.keyed }),
      ...(record.review === undefined ? {} : { review: record.review }),
      ...(record.pinAfter === undefined ? {} : { pinAfter: record.pinAfter }),
      ...(record.stated === undefined ? {} : { stated: record.stated }),
      ...(record.addedBy === undefined ? {} : { addedBy: record.addedBy }),
      ...(record.read === undefined ? {} : { read: record.read }),
      ...(record.mutedUntil === undefined ? {} : { mutedUntil: record.mutedUntil }),
      joinedAt: record.joinedAt,
      log,
      left: [],
      typing: new Map(),
      presence: new Map(),
      asked: new Set(),
    })
  }

  let saving: Promise<unknown> = Promise.resolve()
  function save(): Promise<void> {
    const records = [...groups.values()].map(recordOf)
    const next = saving.then(() => store.set(KEYS.groups, records))
    saving = next.catch(() => undefined)
    return next
  }

  // --- Who's who --------------------------------------------------------------------------

  const isOwner = (group: Group) => group.held.space.owner === self
  const isLive = (group: Group) => group.view.members.has(self)
  const ownActive = (device: PeerId) => deviceState(deps.ownLog()).active.has(device)

  /** Every identity the group names: the owner and each member an `add` names. */
  function rootsOf(group: Group): Set<PeerId> {
    const out = new Set<PeerId>([group.held.space.owner])
    for (const entry of group.held.space.entries) if (entry.kind === 'add') out.add(entry.member)
    return out
  }

  /**
   * Who claims a device: the members whose logs hold it, active or once, in one order on every
   * device whichever log came first: the owner, then by their first `add` in the chain, then by
   * key bytes. An identity key the group names is that identity's alone, whoever else lists it.
   */
  function claimsOf(group: Group): (device: PeerId) => PeerId[] {
    const { held, view } = group
    const roots = rootsOf(group)
    const firstAdd = new Map<PeerId, number>()
    for (const [index, entry] of view.chain.entries())
      if (entry.kind === 'add' && !firstAdd.has(entry.member)) firstAdd.set(entry.member, index)
    const rank = (id: PeerId) =>
      id === held.space.owner ? -1 : (firstAdd.get(id) ?? Number.POSITIVE_INFINITY)
    return (device) => {
      if (roots.has(device)) return held.logs.has(device) ? [device] : []
      return [...held.logs]
        .filter(([member, log]) => roots.has(member) && everDevices(log).has(device))
        .map(([member]) => member)
        .sort((a, b) => rank(a) - rank(b) || compareKeys(a, b))
    }
  }

  /** Whether `device` is on `member`'s list now: your own as this device keeps it. */
  function activeFor(group: Group, member: PeerId, device: PeerId): boolean {
    if (member === self) return ownActive(device)
    const log = group.held.logs.get(member)
    return log !== undefined && deviceState(log).active.has(device)
  }

  /** The member `device` is on the list of now, by `claimsOf`'s order, you first; else the first it ever was. */
  function memberOf(group: Group, device: PeerId): PeerId | undefined {
    const claims = claimsOf(group)(device)
    const active = claims.filter((member) => activeFor(group, member, device))
    if (active.includes(self)) return self
    return active[0] ?? claims[0]
  }

  /** Devices taken off live members' lists, as `member/device`. */
  function goneOf(group: Group): string[] {
    const out: string[] = []
    for (const member of group.view.members.keys()) {
      const log = group.held.logs.get(member)
      if (log === undefined) continue
      const { active } = deviceState(log)
      for (const device of everDevices(log))
        if (!active.has(device)) out.push(`${member}/${device}`)
    }
    return out.sort()
  }

  /** The newest `gen` each member device is known to hold, from its summary. */
  function knownGens(group: Group): Map<PeerId, number> {
    const out = new Map<PeerId, number>()
    for (const [device, peer] of group.peers)
      if (peer.known !== undefined) out.set(device, peer.known.gen)
    return out
  }

  /**
   * Each `gen` of `group` this device fetches, in three ranks (ADR-0067, Replacing a group's
   * secret): the newest it holds and its member's sealing `gen` (this device counted at its
   * newest), then the floor `gen` a sender who never heard from this device still uses, then the
   * rest, newest first. A `gen` below the sealing one goes once 30 days pass after its successor.
   */
  function gensByRank(group: Group): [GroupSource[], GroupSource[], GroupSource[]] {
    const gens = [...group.held.secrets.keys()].sort((a, b) => b - a)
    const newest = gens[0]
    const known = knownGens(group)
    if (newest !== undefined) known.set(signer.id, newest)
    const own = sealingGen(group.view, group.held, self, known)
    const floor = sealingGen(group.view, group.held, self, new Map())
    const ranks: [GroupSource[], GroupSource[], GroupSource[]] = [[], [], []]
    for (const [index, gen] of gens.entries()) {
      const next = gens[index - 1]
      const after = next === undefined ? undefined : group.takenAt.get(next)
      const recent = after === undefined || deps.now() - after < OLD_GEN_MS
      if (gen < own && gen !== newest && !recent) continue
      const secret = group.held.secrets.get(gen) as Uint8Array
      const rank = gen === newest || gen === own ? 0 : gen === floor ? 1 : 2
      ranks[rank].push({ space: group.id, gen, secret: base32Encode(secret) })
    }
    return ranks
  }

  /**
   * The `gen`s of each group `pick` takes: every group's first rank, then every group's second,
   * then the rest a group at a time in turn, so no older `gen` comes before any group's current
   * one.
   */
  function rankedSources(pick: (group: Group) => boolean): GroupSource[] {
    const ranked = [...groups.values()].filter(pick).map(gensByRank)
    const rest = ranked.map(([, , older]) => older)
    const turns: GroupSource[] = []
    for (let turn = 0; rest.some((older) => turn < older.length); turn += 1)
      for (const older of rest) {
        const source = older[turn]
        if (source !== undefined) turns.push(source)
      }
    return [
      ...ranked.flatMap(([first]) => first),
      ...ranked.flatMap(([, floor]) => floor),
      ...turns,
    ]
  }

  /** Per device of `member`, the highest chat `seq` of theirs this device holds. */
  function uptoOf(group: Group, member: PeerId): Record<PeerId, number> {
    const log = group.held.logs.get(member)
    const theirs = log === undefined ? new Set<PeerId>() : everDevices(log)
    const highest = new Map<PeerId, number>()
    for (const entry of group.log.entries)
      if (theirs.has(entry.author))
        highest.set(entry.author, Math.max(highest.get(entry.author) ?? 0, entry.seq))
    return Object.fromEntries([...highest].sort((a, b) => b[1] - a[1]).slice(0, MAX_TOMB_DEVICES))
  }

  function memberName(group: Group, id: PeerId): string {
    if (id === self) return deps.handle() || 'You'
    if (deps.isFriend(id)) return deps.nameOf(id)
    if (id === group.held.space.owner) return 'The owner'
    const live = group.view.members.get(id)?.name
    if (live !== undefined) return live
    // Someone no longer in it keeps the name the owner last added them under.
    const added = group.view.chain.findLast((entry) => entry.kind === 'add' && entry.member === id)
    return added?.kind === 'add' ? cleanHandle(added.name) || 'Friend' : 'Member'
  }

  /** Members the chain adds, newest first, as the owner checks them before pinning. */
  function addedOf(group: Group): GroupAdded[] {
    const out: GroupAdded[] = []
    for (const entry of [...group.view.chain].reverse()) {
      if (entry.kind !== 'add' || !group.view.members.has(entry.member)) continue
      if (out.some((one) => one.id === entry.member)) continue
      out.push({ id: entry.member, name: memberName(group, entry.member), at: entry.at })
    }
    return out
  }

  function viewOf(group: Group): GroupView {
    const { view } = group
    const key = groupKey(group.id)
    const online = new Set(deps.spaces?.members(key) ?? [])
    // A member's devices never include another identity the group names.
    const roots = rootsOf(group)
    const theirs = (id: PeerId, devices: Iterable<PeerId>) =>
      [...devices].filter((device) => device === id || !roots.has(device))
    const devicesOf = (id: PeerId) => {
      const log = id === self ? deps.ownLog() : group.held.logs.get(id)
      if (log === undefined) return { devices: [], active: [] }
      return {
        devices: theirs(id, everDevices(log)),
        active: theirs(id, deviceState(log).active.keys()),
      }
    }
    const members = [...view.members.keys()]
      .sort((a, b) => Number(b === view.owner) - Number(a === view.owner))
      .map((id) => ({
        id,
        name: memberName(group, id),
        owner: id === view.owner,
        you: id === self,
        online: id === self || online.has(id),
        ...(id !== self && (group.typing.get(id) ?? 0) > deps.now()
          ? { typing: true as const }
          : {}),
        ...((presence) => (presence === undefined || id === self ? {} : { presence }))(
          group.presence.get(id),
        ),
        ...devicesOf(id),
      }))
    const added: PeerId[] = []
    for (const entry of view.chain)
      if (entry.kind === 'add' && !added.includes(entry.member)) added.push(entry.member)
    const owner = isOwner(group)
    const writer = owner && deps.isWriter()
    const mine = (author: PeerId) => author === signer.id || everDevices(deps.ownLog()).has(author)
    return {
      id: group.id,
      key,
      name: view.name || 'Group',
      owner: view.owner,
      ownerName: memberName(group, view.owner),
      status: view.status,
      members,
      live: isLive(group),
      isOwner: owner,
      canWrite: writer,
      ...(owner && !writer ? { writerDevice: deps.writerName() } : {}),
      gen: view.gen,
      ...(group.addedBy === undefined ? {} : { addedBy: memberName(group, group.addedBy) }),
      ...(group.review === true ? { review: addedOf(group) } : {}),
      ...(() => {
        const head = view.chain.at(-1)
        return group.review === true && head !== undefined ? { reviewHead: head.sig } : {}
      })(),
      log: group.log,
      unread: unreadAfter(group.log, group.read, mine),
      ...(group.mutedUntil === undefined ? {} : { mutedUntil: group.mutedUntil }),
      canChat: roomSecretOf(group) !== undefined && ownActive(signer.id),
      events: groupEvents(view, (id) => memberName(group, id)),
      added,
      past: added
        .filter((id) => id !== self && !view.members.has(id))
        .map((id) => ({ id, name: memberName(group, id), devices: devicesOf(id).devices })),
    }
  }

  /**
   * A group's chat as it is now: kept, and whoever's told of what's new. A message brought by a
   * page from another of your devices is no news.
   */
  function setLog(group: Group, log: ChatLog) {
    if (log === group.log) return
    const key = groupKey(group.id)
    const before = new Set(group.log.entries.map((entry) => entry.sig))
    group.log = log
    void store.set(KEYS.log(key), log).catch(() => undefined)
    const view = viewOf(group)
    let wrote = false
    for (const entry of log.entries) {
      if (before.has(entry.sig)) continue
      if (entry.author === signer.id) wrote = true
      const who = memberOf(group, entry.author)
      if (who !== undefined) group.typing.delete(who)
      if (who !== self && deps.spaces?.paged(entry) !== true) deps.onMessage?.(view, entry)
    }
    deps.onLog?.(group.id, wrote)
    changed()
  }

  /**
   * A letter named a newer device log of `member`'s than this device holds: their devices are
   * told this device's summary again, which says which log it holds, so the newer one comes.
   * Once per head.
   */
  function askLog(group: Group, member: PeerId, head: LogHead) {
    const mark = `${member}/${head.epoch}/${head.seq}`
    if (group.asked.has(mark)) return
    group.asked.add(mark)
    const log = group.held.logs.get(member)
    for (const device of log === undefined ? [] : deviceState(log).active.keys()) {
      const peer = group.peers.get(device)
      group.peers.set(device, {
        known: peer?.known,
        carried: peer?.carried ?? new Set(),
        told: undefined,
      })
    }
    schedule(group)
  }

  /**
   * A letter came from a sender, or under a list, this device's chain doesn't hold, or while
   * you aren't in the group as held here: the owner's devices, and the sender's, are told this
   * device's summary again, so the space they hold comes. Once per sender and chain head.
   */
  function askSummary(group: Group, sender: PeerId) {
    const head = group.view.chain.at(-1)
    const mark = `chain/${sender}/${head?.epoch ?? -1}/${head?.seq ?? 0}`
    if (group.asked.has(mark)) return
    group.asked.add(mark)
    for (const member of new Set([group.held.space.owner, sender])) {
      const log = member === self ? undefined : group.held.logs.get(member)
      for (const device of log === undefined ? [] : deviceState(log).active.keys()) {
        const peer = group.peers.get(device)
        group.peers.set(device, {
          known: peer?.known,
          carried: peer?.carried ?? new Set(),
          told: undefined,
        })
      }
    }
    schedule(group)
  }

  // --- Rooms ------------------------------------------------------------------------------

  /** The newest secret held, while the group is open and you're in it: the rooms' secret. */
  function roomSecretOf(group: Group): Uint8Array | undefined {
    if (group.view.status !== 'open' || !isLive(group)) return undefined
    return group.held.secrets.get(newestGen(group.held))
  }

  /**
   * Whose device a room peer is: yours while on your list, else the first live member, by
   * `claimsOf`'s order, whose list it's on now.
   */
  function accepts(group: Group, device: PeerId) {
    if (device === signer.id) return undefined
    const claims = claimsOf(group)(device)
    const roots = rootsOf(group)
    if (ownActive(device) && (device === self || !roots.has(device)))
      return { member: self, self: true }
    for (const member of claims) {
      if (member === self || !group.view.members.has(member)) continue
      if (activeFor(group, member, device)) return { member, self: false }
    }
    return undefined
  }

  /** Whether `member`'s log counts `entry`: on their list now, removed after it, or to their cut. */
  function countsFor(group: Group, member: PeerId, entry: LogEntry): boolean {
    const log = group.held.logs.get(member)
    if (log === undefined) return false
    if (!group.view.members.has(member))
      return chatCounts(group.view, member, entry.author, entry.seq)
    const state = deviceState(log)
    if (state.active.has(entry.author)) return true
    const removed = state.removedAt.get(entry.author)
    return removed !== undefined && entry.at <= removed
  }

  /**
   * Whose chat entries count: live members' devices, removed ones' before then, the departed to
   * the cut. One any claimant's log counts, counts: a member who lists another's device and takes
   * it off again can't hide what it wrote.
   */
  const counts = (group: Group) => {
    const claims = claimsOf(group)
    return (entry: LogEntry) => {
      if (entry.author === signer.id) return true
      return claims(entry.author).some((member) => countsFor(group, member, entry))
    }
  }

  /** What a proved device in the room lacks, by its summary: `mail:space`'s body, less the secret. */
  async function missingState(
    group: Group,
    member: PeerId,
    device: PeerId,
    summary: SpaceSummary,
  ): Promise<readonly SpaceStateBody[]> {
    const peers = new Map<PeerId, SpacePeer>([
      [device, { known: summary, carried: new Set(), told: undefined }],
    ])
    const letters = await planSpaceMail(crypto, group.held, me, peers, { bytes: SPACE_BATCH_BYTES })
    const letter = letters.find((one) => one.member === member && one.devices.includes(device))
    if (letter === undefined || !isObject(letter.body)) return []
    const { secret: _, pad: __, ...state } = letter.body as Record<string, Json>
    return [state as unknown as SpaceStateBody]
  }

  function groupSpaceOf(group: Group): GroupSpace {
    const id = group.id
    const current = () => groups.get(id) ?? group
    return {
      kind: 'group',
      key: groupKey(id),
      id: () => id,
      log: group.log,
      secret: () => roomSecretOf(current()),
      parts: {
        accepts: (device) => accepts(current(), device),
        authors: () => counts(current()),
        summary: () => summarizeSpace(crypto, current().held),
        missingState: (member, device, summary) => missingState(current(), member, device, summary),
        takeState: (member, device, state) =>
          serial(async () => {
            const held = current().held
            const log = held.logs.get(member)
            await takeFor(id, [
              {
                sender: member,
                from: device,
                head: log === undefined ? { epoch: 0, seq: 0 } : deviceLogHead(log),
                body: { ...state, pad: '' },
              },
            ])
          }),
        onDeviceLog: async (log) => {
          if (log.identity === self) await deps.takeOwnLog?.(log)
          await serial(async () => {
            const now = groups.get(id)
            if (now === undefined) return
            const held = await mergeSpaceLog(crypto, now.held, log)
            if (held === now.held) return
            await absorb(now, held, new Map())
          })
        },
      },
    }
  }

  /**
   * Starts, moves or stops a group's session to match what it is now; never waits on one. With
   * `announce`, what's held changed: the room is told. Never otherwise, so a peer whose state
   * changes nothing here isn't answered again and again.
   */
  function syncSession(id: string, announce = false) {
    const spaces = deps.spaces
    if (spaces === undefined) return
    sessionQueue = sessionQueue
      .then(async () => {
        const group = groups.get(id)
        const key = groupKey(id)
        const secret = group === undefined ? undefined : roomSecretOf(group)
        if (!connected || closed || group === undefined || secret === undefined) {
          if (spaces.has(key)) await spaces.stop(key)
          if (group !== undefined) delete group.roomSecret
          return
        }
        const spelled = base32Encode(secret)
        if (!spaces.has(key)) {
          group.roomSecret = spelled
          await spaces.start(groupSpaceOf(group))
          return
        }
        spaces.recheck(key)
        if (group.roomSecret !== spelled) {
          group.roomSecret = spelled
          await spaces.sync(key)
        }
        if (announce) spaces.announceSpace(key)
      })
      .catch(() => undefined)
  }

  // --- What's held ------------------------------------------------------------------------

  /** Your device log and your friends' in the group, and your own book: key and statement. */
  async function ensureOwn(group: Group): Promise<void> {
    let held = await mergeSpaceLog(crypto, group.held, deps.ownLog())
    const named = new Set<PeerId>([held.space.owner])
    for (const entry of held.space.entries) if (entry.kind === 'add') named.add(entry.member)
    for (const id of named) {
      if (id === self || !deps.isFriend(id)) continue
      const log = deps.friendLog(id)
      if (log !== undefined && log.identity === id) held = await mergeSpaceLog(crypto, held, log)
    }
    const view = await heldView(crypto, held.space, held.logs)
    if (view.members.has(self)) {
      const list = deps.lighthouses().slice(0, MAX_STATEMENT_LIGHTHOUSES)
      const spelled = JSON.stringify(list)
      let lighthouses: LighthouseStatement | undefined
      if (group.stated !== spelled || held.books.get(self)?.lighthouses === undefined) {
        lighthouses = await signLighthouses(signer, self, list, deps.now())
        if (lighthouses !== undefined) group.stated = spelled
      }
      const sealing = deps.sealing()
      held = await putBook(
        crypto,
        held,
        self,
        { keys: sealing === undefined ? [] : [sealing], lighthouses },
        deps.now(),
      )
    }
    if (held === group.held) return
    for (const key of await spaceNews(crypto, group.held, held)) group.fresh.add(key)
    group.held = held
    group.view = await heldView(crypto, held.space, held.logs)
  }

  function noteGens(group: Group) {
    for (const gen of group.held.secrets.keys())
      if (!group.takenAt.has(gen)) group.takenAt.set(gen, deps.now())
  }

  async function write(group: Group, held: SpaceHeld) {
    for (const key of await spaceNews(crypto, group.held, held)) group.fresh.add(key)
    group.held = held
    group.view = await heldView(crypto, held.space, held.logs)
    noteGens(group)
  }

  /**
   * Incarnations tombs end that the chain adds, as `member/inc`: a tomb for one never added ends
   * nobody, so it asks for no new secret.
   */
  function endedOf(group: Group): string[] {
    const added = new Set<string>()
    for (const entry of group.view.chain)
      if (entry.kind === 'add') added.add(`${entry.member}/${entry.inc}`)
    return [...group.view.ended].filter((end) => added.has(end)).sort()
  }

  /** On the writer: a new secret after a tomb or a device removal the newest wasn't made after. */
  async function maybeRekey(group: Group): Promise<boolean> {
    if (!isOwner(group) || !deps.isWriter() || group.view.status !== 'open') return false
    const keyed = group.keyed ?? { ended: [], gone: [] }
    const ended = endedOf(group)
    const gone = goneOf(group)
    const news =
      ended.some((end) => !keyed.ended.includes(end)) ||
      gone.some((device) => !keyed.gone.includes(device))
    return news && rekeyNow(group)
  }

  async function rekeyNow(group: Group): Promise<boolean> {
    const secret = deps.random(SPACE_SECRET_BYTES)
    const written = await appendSpaceEntry(
      crypto,
      group.held.space,
      group.held.logs,
      signer,
      { kind: 'rekey', secret },
      deps.now(),
    )
    if (!written.ok || written.value.entry.kind !== 'rekey') return false
    const gen = written.value.entry.gen
    await write(group, {
      ...group.held,
      space: written.value.space,
      secrets: new Map([...group.held.secrets, [gen, secret]]),
    })
    group.keyed = { ended: endedOf(group), gone: goneOf(group) }
    return true
  }

  /** On the writer after an owner recovery: the pin, unless the person checks the members first. */
  async function maybePin(group: Group): Promise<boolean> {
    if (!isOwner(group) || !deps.isWriter() || group.review === true) return false
    if (group.view.status !== 'waiting' || group.view.chain.length === 0) return false
    const { space, logs } = group.held
    let written =
      group.pinAfter === undefined
        ? undefined
        : await appendSpaceEntry(
            crypto,
            space,
            logs,
            signer,
            { kind: 'pin', after: group.pinAfter },
            deps.now(),
          )
    if (written?.ok !== true)
      written = await appendSpaceEntry(crypto, space, logs, signer, { kind: 'pin' }, deps.now())
    if (!written.ok) return false
    delete group.pinAfter
    await write(group, { ...group.held, space: written.value.space })
    return true
  }

  /**
   * After any change: your own log and book in it, a pin or a new secret if due, then what's
   * shown, the session, and mail, at once for what this device signed, else after the wait.
   */
  async function settled(
    group: Group,
    options: { readonly now?: boolean; readonly news?: boolean; readonly quiet?: boolean },
  ) {
    const before = group.held
    await ensureOwn(group)
    noteGens(group)
    const pinned = await maybePin(group)
    const rekeyed = await maybeRekey(group)
    if (options.now === true || pinned || rekeyed) await sendLetters(group)
    else if (options.news === true || group.fresh.size > 0) schedule(group)
    await save()
    syncSession(group.id, options.quiet !== true || group.held !== before)
    changed()
  }

  /** Takes what came, as it's merged: summaries heard, items new here. */
  async function absorb(group: Group, held: SpaceHeld, heard: ReadonlyMap<PeerId, SpaceSummary>) {
    const same = held === group.held
    if (!same) await write(group, held)
    for (const [device, summary] of heard) {
      group.peers.set(device, heardSpace(group.peers.get(device), summary))
      const member = memberOf(group, device)
      if (member !== undefined) group.heard.add(member)
    }
    await settled(group, { news: heard.size > 0, quiet: same })
  }

  async function newGroup(
    held: SpaceHeld,
    how: 'welcome' | 'card',
    senders: readonly PeerId[] = [],
  ): Promise<Group> {
    const id = held.space.space
    const key = groupKey(id)
    const stored = await store.get(KEYS.log(key))
    const group: Group = {
      id,
      held,
      view: await heldView(crypto, held.space, held.logs),
      peers: new Map(),
      fresh: new Set(),
      welcome: new Set(),
      heard: new Set(),
      sent: { day: today(), count: 0 },
      takenAt: new Map(),
      joinedAt: deps.now(),
      log: isChatLog(stored) && stored.id === key ? stored : emptyLog(key),
      left: [],
      typing: new Map(),
      presence: new Map(),
      asked: new Set(),
    }
    groups.set(id, group)
    await ensureOwn(group)
    noteGens(group)
    const owner = held.space.owner
    // A new writer that never held the group asks the person before it pins (ADR-0067).
    if (owner === self && deps.isWriter() && group.view.status === 'waiting') group.review = true
    if (how === 'welcome' && owner !== self && senders.includes(owner)) group.addedBy = owner
    return group
  }

  /**
   * `mail:space` letters (or a room's state) for one group; those of `letters` left to take again
   * (waiting on a newer device log, or on a welcome's other pages).
   */
  async function takeFor(
    id: string,
    letters: readonly SpaceMailIn[],
  ): Promise<ReadonlySet<SpaceMailIn>> {
    const ofThese = (left: readonly SpaceMailIn[]) => {
      const set = new Set(left)
      return new Set(letters.filter((letter) => set.has(letter)))
    }
    const group = groups.get(id)
    if (group === undefined) {
      const pages = [...(waitingMail.get(id) ?? []), ...letters]
      const taken = await takeSpaceMail(crypto, undefined, me, pages, deps.now())
      if (taken.held === undefined) {
        waitingMail.set(id, [...taken.left].slice(-MAX_WELCOME_PAGES))
        return ofThese(taken.left)
      }
      waitingMail.delete(id)
      const made = await newGroup(
        taken.held,
        'welcome',
        pages.map((letter) => letter.sender),
      )
      made.left = [...taken.left].slice(-MAX_LEFT)
      for (const [device, summary] of taken.heard) {
        made.peers.set(device, heardSpace(undefined, summary))
        const member = memberOf(made, device)
        if (member !== undefined) made.heard.add(member)
      }
      await settled(made, { news: true })
      return ofThese(taken.left)
    }
    const taken = await takeSpaceMail(
      crypto,
      group.held,
      me,
      [...group.left, ...letters],
      deps.now(),
    )
    group.left = [...taken.left].slice(-MAX_LEFT)
    await absorb(group, taken.held ?? group.held, taken.heard)
    return ofThese(taken.left)
  }

  // --- Mail -------------------------------------------------------------------------------

  /**
   * Members owed a welcome: the writer's adds; on the owner's devices, any friend member none of
   * whose devices was heard from; on a friend's, one heard from before whose devices since all
   * are new (a recovery onto a new device).
   */
  function welcomeOf(group: Group): Set<PeerId> {
    const out = new Set(group.welcome)
    for (const member of group.view.members.keys()) {
      if (member === self || !deps.isFriend(member)) continue
      // The owner's devices welcome anyone never heard from; a friend, someone heard from before.
      if (!isOwner(group) && !group.heard.has(member)) continue
      const log = group.held.logs.get(member)
      if (log === undefined) continue
      const devices = [...deviceState(log).active.keys()]
      if (devices.every((device) => group.peers.get(device)?.known === undefined)) out.add(member)
    }
    return out
  }

  /** Whether a member on `gen` is left behind: 30 days past its successor. */
  function leftBehind(group: Group, gen: number): boolean {
    if (gen >= group.view.gen) return false
    const next = group.view.chain.find((entry) => entry.kind === 'rekey' && entry.gen === gen + 1)
    const at = next?.at ?? group.takenAt.get(gen + 1)
    return at !== undefined && deps.now() - at > LEFT_BEHIND_MS
  }

  function tagsFor(
    group: Group,
    letter: SpaceLetter,
    welcome: ReadonlySet<PeerId>,
  ): GroupLetter['under'] | undefined {
    const { member } = letter
    const friend = member !== self && deps.isFriend(member)
    // Your own devices all read your self mailbox, whichever secrets each holds.
    if (member === self) return { kind: 'self' }
    if (welcome.has(member)) return friend ? { kind: 'pair' } : undefined
    // A device not heard from yet may hold only a newer secret than the gen of its add (a card,
    // or a recovery's welcome): a friend's devices all read the pair tags.
    if (friend && letter.devices.some((device) => group.peers.get(device)?.known === undefined))
      return { kind: 'pair' }
    const gen = sealingGen(group.view, group.held, member, knownGens(group))
    if (friend && leftBehind(group, gen)) return { kind: 'pair' }
    const space = (at: number) => {
      const secret = group.held.secrets.get(at)
      return secret === undefined
        ? undefined
        : ({ kind: 'space', gen: at, secret: base32Encode(secret) } as const)
    }
    const exact = space(gen)
    if (exact !== undefined) return exact
    if (friend) return { kind: 'pair' }
    const above = [...group.held.secrets.keys()].sort((a, b) => a - b).find((at) => at > gen)
    return above === undefined ? undefined : space(above)
  }

  /** Plans and sends what's due for a group; a letter that can't go waits for the next. */
  async function sendLetters(group: Group): Promise<void> {
    if (deps.stopped() || closed || !ownActive(signer.id)) return
    const welcome = welcomeOf(group)
    const letters = await planSpaceMail(crypto, group.held, me, group.peers, {
      fresh: group.fresh,
      welcome,
    })
    let failed = false
    let blocked = false
    let more = false
    let sent = false
    for (const letter of letters) {
      const under = tagsFor(group, letter, welcome)
      if (under === undefined) {
        blocked = true
        continue
      }
      const book = group.held.books.get(letter.member)
      const keys = letter.devices.flatMap((device) => {
        const key = book?.keys.get(device)
        return key === undefined ? [] : [key]
      })
      const sealed = await deps.mail({
        space: group.id,
        member: letter.member,
        devices: letter.devices,
        under,
        keys,
        lighthouses: book?.lighthouses?.list ?? [],
        body: letter.body,
      })
      if (sealed === false) {
        failed = true
        continue
      }
      // A device with no key yet got nothing: it waits for its key, and isn't tried every wait.
      if (sealed.length < letter.devices.length) blocked = true
      if (sealed.length === 0) continue
      sent = true
      for (const [device, peer] of letter.peers)
        if (sealed.includes(device)) group.peers.set(device, peer)
      group.welcome.delete(letter.member)
      if (letter.more) more = true
    }
    if (sent)
      group.sent =
        group.sent.day === today()
          ? { day: group.sent.day, count: group.sent.count + 1 }
          : { day: today(), count: 1 }
    if (!failed && !blocked) group.fresh = new Set()
    delete group.dueAt
    if (failed || more) schedule(group)
  }

  function schedule(group: Group) {
    group.dueAt = deps.now() + SPACE_MAIL_WAIT_MS
    deps.later?.(SPACE_MAIL_WAIT_MS)
  }

  // --- Changes ----------------------------------------------------------------------------

  const known = (id: string) => groups.get(id)

  async function addMember(group: Group, friend: PeerId): Promise<Result<void, GroupError>> {
    if (!isOwner(group)) return err('not-owner')
    if (!deps.isWriter()) return err('not-writer')
    if (!deps.isFriend(friend) || friend === self) return err('not-friend')
    if (group.view.members.has(friend)) return ok(undefined)
    const log = deps.friendLog(friend)
    if (log === undefined || log.identity !== friend) return err('no-log')
    const written = await appendSpaceEntry(
      crypto,
      group.held.space,
      group.held.logs,
      signer,
      {
        kind: 'add',
        member: friend,
        inc: base32Encode(deps.random(16)),
        name: deps.nameOf(friend),
      },
      deps.now(),
    )
    if (!written.ok) return err(written.error)
    const held = await mergeSpaceLog(crypto, { ...group.held, space: written.value.space }, log)
    await write(group, held)
    // Devices already off their list never held this secret.
    const keyed = group.keyed ?? { ended: endedOf(group), gone: [] }
    group.keyed = {
      ended: keyed.ended,
      gone: [...new Set([...keyed.gone, ...goneOf(group)])].sort(),
    }
    // A welcome carries everything: what went to their devices before (while they were out, say,
    // and fetched nothing) may never have arrived.
    for (const device of deviceState(log).active.keys()) group.peers.delete(device)
    group.welcome.add(friend)
    return ok(undefined)
  }

  async function tombs(group: Group, member: PeerId, by: PeerId): Promise<readonly SpaceTomb[]> {
    const incs = group.view.members.get(member)?.incs ?? []
    const out: SpaceTomb[] = []
    for (const inc of incs) {
      const tomb = await signSpaceTomb(
        signer,
        group.held.space,
        { member, inc, by, upto: uptoOf(group, member) },
        deps.now(),
      )
      if (tomb !== undefined) out.push(tomb)
    }
    return out
  }

  async function bury(group: Group, signed: readonly SpaceTomb[]) {
    const space = await mergeSpace(crypto, group.held.space, { tombs: signed }, group.held.logs)
    await write(group, { ...group.held, space })
  }

  async function create(
    name: string,
    friends: readonly PeerId[] = [],
  ): Promise<Result<string, GroupError>> {
    if (!deps.isWriter()) return err('not-writer')
    const log = deps.ownLog()
    const secret = deps.random(SPACE_SECRET_BYTES)
    const opened = await openSpace(
      crypto,
      log,
      signer,
      { nonce: base32Encode(deps.random(16)), name, secret },
      deps.now(),
    )
    if (!opened.ok) return err(opened.error)
    const held: SpaceHeld = {
      space: opened.value.space,
      logs: new Map([[self, log]]),
      books: new Map(),
      secrets: new Map([[0, secret]]),
    }
    const group = await newGroup(held, 'card')
    group.keyed = { ended: [], gone: goneOf(group) }
    for (const friend of friends) await addMember(group, friend)
    await settled(group, { now: true })
    return ok(group.id)
  }

  return {
    /** The groups this device shows: those you're in, and closed ones. */
    list(): readonly GroupView[] {
      return [...groups.values()]
        .filter((group) => isLive(group) || group.view.status !== 'open' || group.review === true)
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map(viewOf)
    },
    group(id: string): GroupView | undefined {
      const group = known(id)
      return group === undefined ? undefined : viewOf(group)
    },
    /** What this device holds of a group, as core reads it. */
    held: (id: string): SpaceHeld | undefined => known(id)?.held,
    /** A group's chat as this device holds it now. */
    log: (id: string): ChatLog | undefined => known(id)?.log,
    /**
     * Where a member's mail goes by the group's book: the keys of their active devices and their
     * statement's Lighthouses, for a receipt to one of their letters. None for a member who's out,
     * unless `departed` (a leave's receipt).
     */
    recipientOf(id: string, member: PeerId, departed = true) {
      const group = known(id)
      const log = group?.held.logs.get(member)
      if (group === undefined || log === undefined) return undefined
      if (!departed && !group.view.members.has(member)) return undefined
      const book = group.held.books.get(member)
      const devices = [...deviceState(log).active.keys()]
      const keys = devices.flatMap((device) => {
        const key = book?.keys.get(device)
        return key === undefined ? [] : [key]
      })
      return { devices, keys, lighthouses: book?.lighthouses?.list ?? [] }
    },
    /** The summary a member device last sent this one. */
    known: (id: string, device: PeerId): SpaceSummary | undefined =>
      known(id)?.peers.get(device)?.known,
    /** Starts a group as its owner's writer, adding `friends`. */
    create: (name: string, friends: readonly PeerId[] = []) => serial(() => create(name, friends)),
    add: (id: string, friend: PeerId) =>
      serial(async (): Promise<Result<void, GroupError>> => {
        const group = known(id)
        if (group === undefined) return err('unknown')
        const added = await addMember(group, friend)
        if (added.ok) await settled(group, { now: true })
        return added
      }),
    rename: (id: string, name: string) =>
      serial(async (): Promise<Result<void, GroupError>> => {
        const group = known(id)
        if (group === undefined) return err('unknown')
        if (!isOwner(group)) return err('not-owner')
        const written = await appendSpaceEntry(
          crypto,
          group.held.space,
          group.held.logs,
          signer,
          { kind: 'name', name },
          deps.now(),
        )
        if (!written.ok) return err(written.error)
        await write(group, { ...group.held, space: written.value.space })
        await settled(group, { now: true })
        return ok(undefined)
      }),
    /** Takes a member out, from any of the owner's devices. */
    remove: (id: string, member: PeerId) =>
      serial(async (): Promise<Result<void, GroupError>> => {
        const group = known(id)
        if (group === undefined) return err('unknown')
        if (!isOwner(group)) return err('not-owner')
        if (member === self || !group.view.members.has(member)) return err('not-member')
        await bury(group, await tombs(group, member, self))
        group.welcome.delete(member)
        await settled(group, { now: true })
        return ok(undefined)
      }),
    /** Leaves, from any of your devices; the owner closes the group instead. */
    leave: (id: string) =>
      serial(async (): Promise<Result<void, GroupError>> => {
        const group = known(id)
        if (group === undefined) return err('unknown')
        delete group.addedBy
        if (isOwner(group)) {
          if (!deps.isWriter()) return err('not-writer')
          const written = await appendSpaceEntry(
            crypto,
            group.held.space,
            group.held.logs,
            signer,
            { kind: 'close' },
            deps.now(),
          )
          if (!written.ok) return err(written.error)
          await write(group, { ...group.held, space: written.value.space })
        } else {
          if (!isLive(group)) return err('not-member')
          await bury(group, await tombs(group, self, self))
        }
        await settled(group, { now: true })
        return ok(undefined)
      }),
    /** A new secret now, as the writer. */
    rekey: (id: string) =>
      serial(async () => {
        const group = known(id)
        if (group === undefined || !isOwner(group) || !deps.isWriter()) return false
        if (group.view.status !== 'open' || !(await rekeyNow(group))) return false
        await settled(group, { now: true })
        return true
      }),
    /**
     * After an owner recovery onto a device that took the group from a card or a welcome: tombs
     * for `remove`, the members the person didn't recognise, then the pin, in one letter.
     */
    pin: (id: string, remove: readonly PeerId[], head: string) =>
      serial(async (): Promise<Result<void, GroupError>> => {
        const group = known(id)
        if (group === undefined) return err('unknown')
        if (!isOwner(group)) return err('not-owner')
        if (!deps.isWriter()) return err('not-writer')
        if (group.view.status !== 'waiting') return err('not-allowed')
        // The pin chains to the head the person checked: an add merged since never counts.
        const written = await appendSpaceEntry(
          crypto,
          group.held.space,
          group.held.logs,
          signer,
          { kind: 'pin', after: head },
          deps.now(),
        )
        if (!written.ok) return err(written.error)
        const out: SpaceTomb[] = []
        for (const member of remove)
          if (member !== self && group.view.members.has(member))
            out.push(...(await tombs(group, member, self)))
        await write(group, { ...group.held, space: written.value.space })
        if (out.length > 0) await bury(group, out)
        delete group.review
        delete group.pinAfter
        await settled(group, { now: true })
        return ok(undefined)
      }),
    mute: (id: string, until: number | undefined) =>
      serial(async () => {
        const group = known(id)
        if (group === undefined) return
        if (until === undefined) delete group.mutedUntil
        else group.mutedUntil = until
        await save()
        changed()
      }),
    /** The chat is read to its newest message from someone else. */
    markRead: (id: string) =>
      serial(async () => {
        const group = known(id)
        if (group === undefined) return
        const mine = (author: PeerId) =>
          author === signer.id || everDevices(deps.ownLog()).has(author)
        const last = [...group.log.entries].reverse().find((entry) => !mine(entry.author))
        if (last === undefined) return
        const read = laterMark(group.read, markOf(last)) ?? markOf(last)
        if (read === group.read) return
        group.read = read
        await save()
        // Your other devices are told, as a pair chat's read mark is.
        deps.onLog?.(group.id, false)
        changed()
      }),
    /** "<Owner> added you": seen. */
    dismiss: (id: string) =>
      serial(async () => {
        const group = known(id)
        if (group?.addedBy === undefined) return
        delete group.addedBy
        await save()
        changed()
      }),

    // Mail.
    /** The space tags to fetch `mail:space` and letters under: every live group's, by rank. */
    sources: (): readonly GroupSource[] => rankedSources(isLive),
    /**
     * The space tags a bell can come under (ADR-0068): each live, open group's, by rank, so a
     * push registration's 512 tags name every group's current `gen` before any older one. A
     * closed or waiting group's letters don't ring.
     */
    ringingSources: (): readonly GroupSource[] =>
      rankedSources((group) => isLive(group) && group.view.status === 'open'),
    /**
     * Each group whose letters ring, for the worker's table (ADR-0068, #314): live and open, by
     * its chat key (a bell's `space`), with its name and every device a member's letter can come
     * from. Those are the devices active on each other live member's newest log, each its first
     * claimant's (#309), named for that member: a device a member listed and took off, or one
     * another member claims too, rings as no one else.
     */
    pushSpaces(): readonly {
      readonly id: string
      readonly name: string
      readonly devices: readonly PeerId[]
      readonly writers: Readonly<Record<PeerId, string>>
    }[] {
      const out = []
      for (const group of groups.values()) {
        if (!isLive(group) || group.view.status !== 'open') continue
        const writers: Record<PeerId, string> = {}
        for (const [member, devices] of groupLetterRecipients(group.view, group.held, me)) {
          const name = memberName(group, member)
          for (const device of devices) writers[device] = name
        }
        out.push({
          id: groupKey(group.id),
          name: group.view.name || 'Group',
          devices: Object.keys(writers).sort() as PeerId[],
          writers,
        })
      }
      return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    },
    /**
     * `mail:space` letters fetched, under pair or space tags: device logs first, as one look.
     * Those left to take again, waiting on a newer device log or a welcome's other pages, so the
     * mailbox neither receipts nor drops them.
     */
    take: (letters: readonly SpaceMailIn[]) =>
      serial(async (): Promise<ReadonlySet<SpaceMailIn>> => {
        const byId = new Map<string, SpaceMailIn[]>()
        for (const letter of letters) {
          const id = spaceOfBody(letter.body)
          if (id === undefined) continue
          byId.set(id, [...(byId.get(id) ?? []), letter])
        }
        const left = new Set<SpaceMailIn>()
        for (const [id, list] of byId) for (const one of await takeFor(id, list)) left.add(one)
        return left
      }),
    /**
     * Whether a queued letter to `member` may still be sealed to `device` on a resend: one on
     * their list as the group holds it while they're in it. Your own other devices are checked
     * against your list by the caller; a secret goes to none of them once you're out.
     */
    resendTo(id: string, member: PeerId, secret: boolean): (device: PeerId) => boolean {
      const group = known(id)
      if (group === undefined) return () => false
      if (member === self) return secret && !isLive(group) ? () => false : () => true
      if (!group.view.members.has(member)) return () => false
      const log = group.held.logs.get(member)
      const active = log === undefined ? new Set<PeerId>() : deviceState(log).active
      return (device) => active.has(device)
    },
    /** Sends what's due: letters whose wait is over, within the day's cap. */
    tick: () =>
      serial(async () => {
        for (const group of groups.values()) {
          if (group.dueAt === undefined || group.dueAt > deps.now()) continue
          const capped = group.sent.day === today() && group.sent.count >= SPACE_LETTERS_PER_DAY
          if (capped) continue
          await sendLetters(group)
          await save()
        }
      }),

    // Group letters (group-letters.ts).
    /** Whom a chat letter written now goes to, per member: none unless you may write here now. */
    letterRecipients(id: string): ReadonlyMap<PeerId, readonly PeerId[]> {
      const group = known(id)
      if (group === undefined || roomSecretOf(group) === undefined || !ownActive(signer.id))
        return new Map()
      return groupLetterRecipients(group.view, group.held, me)
    },
    /**
     * The devices a chat letter to `member` is sealed to when put again: none once its `list` no
     * longer holds their newest add. `wait` while the group waits.
     */
    letterReput(id: string, member: PeerId, body: unknown): readonly PeerId[] | 'wait' {
      const group = known(id)
      if (group === undefined) return []
      return groupLetterReput(group.view, group.held, me, member, listOfBody(body))
    },
    /**
     * Where a chat letter to `member`'s `devices` goes: the tags (as `mail:space` picks them), the
     * keys the group's book holds, and their statement's Lighthouses. None while there are no tags.
     */
    letterTo(id: string, member: PeerId, devices: readonly PeerId[]) {
      const group = known(id)
      if (group === undefined) return undefined
      const under = tagsFor(group, { member, devices } as SpaceLetter, new Set())
      if (under === undefined) return undefined
      const book = group.held.books.get(member)
      const keys = devices.flatMap((device) => {
        const key = book?.keys.get(device)
        return key === undefined ? [] : [key]
      })
      return { under, keys, lighthouses: book?.lighthouses?.list ?? [] }
    },
    /** The chain head now: the list a letter written now is under. */
    listHead(id: string): ListHead | undefined {
      const head = known(id)?.view.chain.at(-1)
      return head === undefined ? undefined : { epoch: head.epoch, seq: head.seq }
    },
    /** Where a list is in the chain that counts; undefined when it isn't in it. */
    listIndex(id: string, list: ListHead): number | undefined {
      const at = known(id)?.view.chain.findIndex(
        (entry) => entry.epoch === list.epoch && entry.seq === list.seq,
      )
      return at === undefined || at < 0 ? undefined : at
    },
    /** Each live member by where their newest live `add` is in the chain; the owner at -1. */
    addedAt(id: string): ReadonlyMap<PeerId, number> {
      const group = known(id)
      const out = new Map<PeerId, number>()
      if (group === undefined) return out
      for (const [member, { incs }] of group.view.members) {
        if (member === group.view.owner) {
          out.set(member, -1)
          continue
        }
        const live = new Set(incs)
        const at = group.view.chain.findLastIndex(
          (entry) => entry.kind === 'add' && entry.member === member && live.has(entry.inc),
        )
        if (at >= 0) out.set(member, at)
      }
      return out
    },
    /**
     * Whether a chat letter counts here: from an active device of someone the group names, its
     * sender that device's claimant, and not ahead of the device log held for them, which is
     * asked for meanwhile. One that's under a list, or from a sender, this device's chain doesn't
     * hold yet, or that comes while you aren't in the group as held here (an add of yours may be
     * on its way), waits too, and this device's summary goes out, so what it lacks comes. One
     * whose `from` isn't its sender's is forged: neither taken nor receipted.
     */
    checkLetter(id: string, letter: Letter): LetterVerdict {
      const group = known(id)
      // Not held yet: a welcome may still be on its way.
      if (group === undefined) return 'wait'
      if (letter.sender === self || letter.from === signer.id) return 'forged'
      if (group.view.status === 'closed') return 'drop'
      if (!rootsOf(group).has(letter.sender)) {
        askSummary(group, letter.sender)
        return 'wait'
      }
      const log = group.held.logs.get(letter.sender)
      if (log === undefined || newerHead(letter.head, deviceLogHead(log))) {
        askLog(group, letter.sender, letter.head)
        return 'wait'
      }
      if (!deviceState(log).active.has(letter.from)) return 'forged'
      const list = listOfBody(letter.body)
      const listed =
        list !== undefined &&
        group.view.chain.some((entry) => entry.epoch === list.epoch && entry.seq === list.seq)
      if (!isLive(group) || !listed) {
        askSummary(group, letter.sender)
        return 'wait'
      }
      // An identity key the group names writes for that identity alone.
      return claimsOf(group)(letter.from).includes(letter.sender) ? 'take' : 'forged'
    },
    /**
     * Entries that came by letter, or in a page from another of your devices, into a group's
     * chat with the room's checks: through its session while one runs. False when the group isn't
     * held.
     */
    async takeEntries(id: string, entries: readonly LogEntry[], page = false): Promise<boolean> {
      const key = groupKey(id)
      const spaces = deps.spaces
      if (spaces?.has(key) === true) {
        if (page) await spaces.takePage(id, entries)
        else return spaces.takeEntries(key, entries)
        return true
      }
      return serial(async () => {
        const group = known(id)
        if (group === undefined) return false
        setLog(group, await mergeEntries(crypto, group.log, entries, counts(group)))
        return true
      })
    },
    /** The groups you're in, as `mail:sync` says them: each one's chat and read mark. */
    chats(): readonly { readonly id: string; readonly log: ChatLog; readonly read?: ReadMark }[] {
      return [...groups.values()].filter(isLive).map((group) => ({
        id: group.id,
        log: group.log,
        ...(group.read === undefined ? {} : { read: group.read }),
      }))
    },
    /** A read mark from another of your devices: the later wins. */
    takeRead: (id: string, mark: ReadMark) =>
      serial(async () => {
        const group = known(id)
        if (group === undefined) return
        const read = laterMark(group.read, mark)
        if (read === undefined || read === group.read) return
        group.read = read
        await save()
        changed()
      }),

    // Your own devices: space cards in `mail:sync`.
    /** Every group this device holds, by id: what `mail:sync`'s `holds` says. */
    holds: (): readonly string[] => [...groups.keys()],
    /** Groups whose cards this device sends: you're in, and it holds a secret. */
    sendable: (): readonly string[] =>
      [...groups.values()]
        .filter((group) => isLive(group) && group.held.secrets.size > 0)
        .map((group) => group.id),
    /** A group's card for your other devices: its first page. */
    async card(id: string): Promise<Json | undefined> {
      const group = known(id)
      if (group === undefined) return undefined
      return (await spaceCards(crypto, group.held, self))[0]
    },
    /** Whether a `mail:sync` card is a space card rather than a friend card. */
    isCard: (card: unknown): boolean =>
      spaceOfBody(card) !== undefined && isObject(card) && 'gen' in card,
    takeCards: (cards: readonly unknown[]) =>
      serial(async () => {
        const byId = new Map<string, unknown[]>()
        for (const card of cards) {
          const id = spaceOfBody(card)
          if (id !== undefined) byId.set(id, [...(byId.get(id) ?? []), card])
        }
        for (const [id, list] of byId) {
          const group = known(id)
          const taken = await takeSpaceCards(
            crypto,
            group?.held,
            [...(waitingCards.get(id) ?? []), ...list],
            self,
            deps.now(),
          )
          if (taken.held === undefined) {
            waitingCards.set(id, [...taken.left])
            continue
          }
          waitingCards.delete(id)
          if (group === undefined) await settled(await newGroup(taken.held, 'card'), { news: true })
          else await absorb(group, taken.held, new Map())
        }
      }),

    // Device logs and Lighthouses.
    /** A device log changed here: yours, or a friend's. */
    logChanged: (log: DeviceLog) =>
      serial(async () => {
        for (const group of groups.values()) {
          if (log.identity === self && isOwner(group) && group.review !== true) {
            // Signed the recover here, holding the group: the pin chains to the head held now.
            const before = group.held.logs.get(self)
            const state = deviceState(log)
            if (
              group.pinAfter === undefined &&
              state.writer === signer.id &&
              before !== undefined &&
              state.epoch > deviceState(before).epoch
            ) {
              const head = (await heldChain(crypto, group.held.space, group.held.logs)).at(-1)
              if (head !== undefined) group.pinAfter = head.sig
            }
          }
          const held = await mergeSpaceLog(crypto, group.held, log)
          if (held !== group.held) await absorb(group, held, new Map())
          else if (log.identity === self) await settled(group, {})
        }
      }),
    /** Your Lighthouses changed: each group gets your new statement. */
    lighthousesChanged: () =>
      serial(async () => {
        for (const group of groups.values()) await settled(group, {})
      }),

    // Rooms.
    /** The secret a group's rooms are named from now: none while it waits or is closed. */
    roomSecret: (id: string): Uint8Array | undefined => {
      const group = known(id)
      return group === undefined ? undefined : roomSecretOf(group)
    },
    /** Whether this device may write in a group's chat now. */
    canChat: (id: string): boolean => {
      const group = known(id)
      return group !== undefined && roomSecretOf(group) !== undefined && ownActive(signer.id)
    },
    /** What a group's session said. */
    heard(key: string, event: SpaceSessionEvent) {
      const id = groupIdOf(key)
      const group = id === undefined ? undefined : known(id)
      if (group === undefined || id === undefined) return
      switch (event.type) {
        case 'log':
          setLog(group, event.log)
          return
        case 'typing': {
          if (!event.active) group.typing.delete(event.member)
          else {
            const until = deps.now() + GROUP_TYPING_MS
            group.typing.set(event.member, until)
            void deps.sleep?.(GROUP_TYPING_MS).then(() => {
              if (group.typing.get(event.member) === until) {
                group.typing.delete(event.member)
                changed()
              }
            })
          }
          changed()
          return
        }
        case 'presence':
          group.presence.set(event.member, event.presence)
          changed()
          return
        case 'has':
          if (event.member !== self) deps.onHas?.(id, event.member, event.have)
          return
        case 'offline':
          group.typing.delete(event.member)
          group.presence.delete(event.member)
          deps.onLeft?.(id, event.member)
          changed()
          return
        case 'online':
          changed()
          return
      }
    },
    connect: () =>
      serial(async () => {
        connected = true
        for (const group of groups.values()) await settled(group, {})
      }),
    async disconnect() {
      connected = false
      for (const id of groups.keys()) syncSession(id)
      await sessionQueue
    },
    async close() {
      closed = true
      connected = false
      for (const id of groups.keys()) syncSession(id)
      await sessionQueue
      await queue
      await saving
    },
  }
}
