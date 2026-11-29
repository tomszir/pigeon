// Group letters (#311, ADR-0066 and ADR-0067, Group letters and receipts): a group's chat left at
// each member's Lighthouses while they aren't in the group's rooms, so they get it when they next
// open Pigeon, whoever else is online then.
//
// - Recipients. Each live member but you, with their devices active on their newest log as held,
//   this device left out: one blob per member, sealed to their devices, with its own content key.
//   Your own other devices get the group's chat as `mail:sync` pages instead, as pair chats do.
//   Nothing is sealed while the group isn't open, or you're not in it.
// - A letter's body is `{ log: "space:<id>", entries, list }`, where `list` is the chain head
//   `{ epoch, seq }` its entries were written under. A member is mailed only what was written
//   under a list that already held their add: nothing from before they joined, or from while
//   they were out. Their devices see the rest as the gap explained. A message's list is kept as
//   it's written, never behind a put, and one with none kept is never mailed. One letter never
//   spans two lists.
// - A put again keeps the members it was first sealed to, less anyone out since or added again
//   after its `list`, with their devices worked out again from their newest log
//   (`groupLetterReput`).
// - Per member, at most MAX_LETTERS_WAITING letters wait for receipts: one away waits for some,
//   and the others go on being mailed. A member whose blob can't go stops there for this run.
// - A member has a message once one of their devices that the mailbox waited on receipted a
//   letter carrying it, or one of their devices' syncs in the room said it holds it. Until then
//   each message says who it's mailed to (a Lighthouse took their blob), and who it isn't
//   mailed to yet.
// - A letter that comes in counts by its sender's device-log `head`: one naming a newer head than
//   the log held for them is left untaken until it arrives (group-spaces.ts asks for it), as is
//   one under a list or from a sender this device's chain doesn't hold yet. One whose `from`
//   isn't its sender's is neither taken nor receipted. Its entries are taken with the room's
//   checks: a departed member's only up to their cut, and each device as its claimant's.
import {
  base32Decode,
  base32Encode,
  batchEntries,
  type ChatLog,
  deviceState,
  entryKey,
  isLogEntry,
  type Json,
  type Letter,
  type LighthouseAddress,
  type LogEntry,
  type LogSummary,
  MAX_MAIL_MS,
  type PeerId,
  type SpaceHeld,
  type SpaceSelf,
  type SpaceView,
  sameEntry,
} from '@pigeon/core'
import { createSignal } from 'solid-js'
import type { Store } from '../../../platform/storage/storage.ts'
import {
  DELIVERED_AFTER_MS,
  LETTER_WAIT_MS,
  MAX_LETTER_BYTES,
  MAX_LETTER_ENTRIES,
  MAX_LETTERS_WAITING,
} from './letters.ts'

/** Letters remembered per group, and messages remembered as having come by letter. */
const MAX_SENT_KEPT = 200
const MAX_ARRIVED_KEPT = 500
/** This device's messages whose list is remembered: the most recent ones. */
const MAX_LISTS_KEPT = 500
/** Letters left waiting for a newer device log, kept per group to try again after a mail check. */
const MAX_LEFT = 16

const key = (id: string) => `group-letters:${id}`

/** The chain head a message was written under: `mail:letter`'s `list` for a group. */
export interface ListHead {
  readonly epoch: number
  readonly seq: number
}

export const isListHead = (value: unknown): value is ListHead => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { epoch, seq, ...rest } = value as Record<string, unknown>
  return (
    Object.keys(rest).length === 0 &&
    Number.isSafeInteger(epoch) &&
    (epoch as number) >= 0 &&
    Number.isSafeInteger(seq) &&
    (seq as number) >= 1
  )
}

// --- Who a letter goes to -------------------------------------------------------------------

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

/**
 * Whose a device is, by #309's claimant rules: an identity key the group names is that identity's
 * alone; any other device goes to the first live member whose newest log has it active, the
 * owner first, then by first `add` in the chain, then by key bytes.
 */
function claimant(view: SpaceView, held: SpaceHeld): (device: PeerId) => PeerId | undefined {
  const roots = new Set<PeerId>([held.space.owner])
  for (const entry of held.space.entries) if (entry.kind === 'add') roots.add(entry.member)
  const firstAdd = new Map<PeerId, number>()
  for (const [index, entry] of view.chain.entries())
    if (entry.kind === 'add' && !firstAdd.has(entry.member)) firstAdd.set(entry.member, index)
  const rank = (id: PeerId) =>
    id === held.space.owner ? -1 : (firstAdd.get(id) ?? Number.POSITIVE_INFINITY)
  const active = new Map<PeerId, ReadonlySet<PeerId>>()
  for (const [member, log] of held.logs)
    if (roots.has(member) && view.members.has(member))
      active.set(member, new Set(deviceState(log).active.keys()))
  return (device) => {
    if (roots.has(device)) return active.get(device)?.has(device) === true ? device : undefined
    return [...active]
      .filter(([, list]) => list.has(device))
      .map(([member]) => member)
      .sort((a, b) => rank(a) - rank(b) || compareKeys(a, b))[0]
  }
}

/**
 * Who a group letter is sealed to when first sealed (ADR-0066, Recipients): each live member but
 * you, with their devices active on their newest log as held, this device left out. Your own
 * other devices get the chat as `mail:sync` pages instead. Nothing while the group isn't open or
 * you're not in it.
 */
export function groupLetterRecipients(
  view: SpaceView,
  held: SpaceHeld,
  me: SpaceSelf,
): ReadonlyMap<PeerId, readonly PeerId[]> {
  const out = new Map<PeerId, PeerId[]>()
  if (view.status !== 'open' || !view.members.has(me.identity)) return out
  const whose = claimant(view, held)
  for (const member of view.members.keys()) {
    if (member === me.identity) continue
    const log = held.logs.get(member)
    if (log === undefined) continue
    const devices = [...deviceState(log).active.keys()]
      .filter((device) => device !== me.device && whose(device) === member)
      .sort()
    if (devices.length > 0) out.set(member, devices)
  }
  return out
}

/**
 * The devices a group letter to `member` is sealed to when put again (ADR-0066, Events): its
 * members were fixed when first sealed, less anyone out since, and their devices are worked out
 * again from their newest log. None once they're out or the group closed, and none when the
 * letter's `list` doesn't hold their newest live `add` (they were removed and added again since
 * it was first sealed, so it carries what was written while they were out). `wait` while it
 * waits after an owner recovery, when nothing is sealed but nothing is dropped either.
 */
export function groupLetterReput(
  view: SpaceView,
  held: SpaceHeld,
  me: SpaceSelf,
  member: PeerId,
  list: ListHead | undefined,
): readonly PeerId[] | 'wait' {
  if (view.status === 'waiting') return 'wait'
  if (list === undefined || !listHolds(view, list, member)) return []
  return groupLetterRecipients(view, held, me).get(member) ?? []
}

/** Whether `list` is in the chain that counts, at or after `member`'s newest live `add`. */
export function listHolds(view: SpaceView, list: ListHead, member: PeerId): boolean {
  const at = view.chain.findIndex((entry) => entry.epoch === list.epoch && entry.seq === list.seq)
  if (at < 0) return false
  if (member === view.owner) return true
  const incs = new Set(view.members.get(member)?.incs ?? [])
  const added = view.chain.findLastIndex(
    (entry) => entry.kind === 'add' && entry.member === member && incs.has(entry.inc),
  )
  return added >= 0 && at >= added
}

/** A group chat letter's `list`, when its body names one. */
export function listOfBody(body: unknown): ListHead | undefined {
  const list = (body as { list?: unknown } | null)?.list
  return isListHead(list) ? list : undefined
}

// --- What this device keeps -----------------------------------------------------------------

/** One member's blob of a letter sent: the sequences of this device's entries it carried. */
interface SentBlob {
  readonly from: number
  readonly upTo: number
  /** A Lighthouse took it, on its first put or a later one. Until then it isn't mailed. */
  readonly stored?: true
}

/** One letter sent: one blob per member, under one id. */
interface SentLetter {
  readonly id: string
  readonly at: number
  readonly list: ListHead
  /** Per member: their blob. */
  readonly to: Readonly<Record<PeerId, SentBlob>>
  /** Members one of whose awaited devices receipted it. */
  readonly received: readonly PeerId[]
  /** The Lighthouses that took it, by name. */
  readonly where: readonly string[]
}

interface GroupLetterState {
  /**
   * Per member, how far they were given this device's entries without a word from them: they
   * stayed in the room a moment after, or were answered in a sync. Never shown as theirs.
   */
  readonly delivered: Readonly<Record<PeerId, number>>
  /** Per member, per author: the highest `seq` one of their devices said in a sync it holds. */
  readonly held: Readonly<Record<PeerId, Readonly<Record<PeerId, number>>>>
  readonly sent: readonly SentLetter[]
  /** Entries that came by letter, by `entryKey`: the Lighthouse, and the list they were under. */
  readonly arrived: Readonly<Record<string, { readonly through: string; readonly list: ListHead }>>
  /** This device's entries, by `seq`: the list each was written under. */
  readonly lists: Readonly<Record<string, ListHead>>
}

const EMPTY: GroupLetterState = { delivered: {}, held: {}, sent: [], arrived: {}, lists: {} }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isBlob = (value: unknown): value is SentBlob =>
  isRecord(value) &&
  isCount(value['from']) &&
  isCount(value['upTo']) &&
  (value['stored'] === undefined || value['stored'] === true)

/** A stored state, read as untrusted: anything that doesn't hold is left out. */
function readState(value: unknown): GroupLetterState {
  if (!isRecord(value)) return EMPTY
  const counts = (record: unknown): Record<PeerId, number> =>
    isRecord(record)
      ? (Object.fromEntries(Object.entries(record).filter(([, seq]) => isCount(seq))) as Record<
          PeerId,
          number
        >)
      : {}
  const held = isRecord(value['held'])
    ? Object.fromEntries(Object.entries(value['held']).map(([member, by]) => [member, counts(by)]))
    : {}
  const sent = Array.isArray(value['sent'])
    ? (value['sent'] as unknown[]).flatMap((letter): SentLetter[] =>
        isRecord(letter) &&
        typeof letter['id'] === 'string' &&
        isCount(letter['at']) &&
        isListHead(letter['list']) &&
        isRecord(letter['to']) &&
        Array.isArray(letter['received']) &&
        Array.isArray(letter['where'])
          ? [
              {
                ...(letter as unknown as SentLetter),
                to: Object.fromEntries(
                  Object.entries(letter['to']).filter(([, blob]) => isBlob(blob)),
                ) as SentLetter['to'],
              },
            ]
          : [],
      )
    : []
  const arrived = isRecord(value['arrived'])
    ? Object.fromEntries(
        Object.entries(value['arrived']).filter(
          ([, one]) =>
            isRecord(one) && typeof one['through'] === 'string' && isListHead(one['list']),
        ),
      )
    : {}
  const lists = isRecord(value['lists'])
    ? Object.fromEntries(Object.entries(value['lists']).filter(([, list]) => isListHead(list)))
    : {}
  return {
    delivered: counts(value['delivered']),
    held,
    sent,
    arrived: arrived as GroupLetterState['arrived'],
    lists: lists as GroupLetterState['lists'],
  }
}

/** Where one message of a group stands, for the chat to say (#237's mark, #313). */
export interface GroupDelivery {
  /**
   * Members who have it: one of their devices receipted it, or said in a sync it holds it. One in
   * `joinedAfter` too, when a sync says so.
   */
  readonly has: readonly PeerId[]
  /** Members whose blob carrying it a Lighthouse took, who aren't known to have it yet. */
  readonly mailed: readonly PeerId[]
  /**
   * Members it isn't mailed to yet: "Not mailed to Sam yet" (no key, or no Lighthouse took it so
   * far). Only for this device's messages.
   */
  readonly notMailed: readonly PeerId[]
  /** Members added after the list it was written under: the gap, explained. */
  readonly joinedAfter: readonly PeerId[]
  /** The list it was written under, when known. */
  readonly list?: ListHead
  /** The Lighthouse that brought it, for one that came by letter. */
  readonly through?: string
  /** It's in the letter waiting its few seconds, or being sealed and put now. */
  readonly sealing?: boolean
}

/**
 * Whether a group letter in counts: taken, left for later (a newer device log, or the add or
 * list it's under, is asked for), dropped (it can count nowhere), or forged (its sender isn't
 * who sent it: neither taken nor receipted).
 */
export type LetterVerdict = 'take' | 'wait' | 'drop' | 'forged'

/** What group-letters asks group-spaces of a group. */
export interface GroupLetterSide {
  /** The group's chat as this device holds it now. */
  chat(id: string): ChatLog | undefined
  /** Whom a letter written now goes to, per member; none while nothing may be sealed. */
  recipients(id: string): ReadonlyMap<PeerId, readonly PeerId[]>
  /** The chain head now, as a letter names it. */
  head(id: string): ListHead | undefined
  /** Where a head is in the chain that counts, or undefined when it isn't in it. */
  indexOf(id: string, list: ListHead): number | undefined
  /** Each live member, by where their newest live `add` is in the chain (-1 for the owner). */
  addedAt(id: string): ReadonlyMap<PeerId, number>
  /** Members with a proved connection in the group's rooms now. */
  online(id: string): readonly PeerId[]
  /** Whether a letter in counts. */
  check(id: string, letter: Letter): LetterVerdict
  /** Merges entries into the chat with the room's checks; false when it can't yet. */
  takeEntries(id: string, entries: readonly LogEntry[]): Promise<boolean>
}

export interface GroupLettersDeps {
  readonly store: Store
  /** This device: whose entries letters from here carry. */
  readonly device: PeerId
  readonly random: (length: number) => Uint8Array
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<void>
  readonly stopped: () => boolean
  readonly groups: GroupLetterSide
  /**
   * Seals one member's blob of a letter to their devices and leaves it: `stored` once a
   * Lighthouse took it, `queued` once it's in the outbox only (put again at each mail check),
   * `no-key` when none of their devices has a key yet, `no` when it can't go now.
   */
  readonly seal: (
    id: string,
    member: PeerId,
    letter: { readonly id: string; readonly body: Json },
    onStored: (where: readonly LighthouseAddress[]) => void,
  ) => Promise<'stored' | 'queued' | 'no-key' | 'no'>
}

const spell = (list: ListHead) => `${list.epoch}/${list.seq}`

export function createGroupLetters(deps: GroupLettersDeps) {
  const { store } = deps
  const known = new Map<string, GroupLetterState>()
  const loading = new Map<string, Promise<GroupLetterState>>()
  const forgotten = new Set<string>()
  const [version, bump] = createSignal(0)
  const waiting = new Set<string>()
  const mailing = new Set<string>()
  const asked = new Set<string>()
  /**
   * Per group: this device's highest entry when this run first looked at it. One at or below it
   * with no list keeps none: the head now may be newer than the one it was written under.
   */
  const floors = new Map<string, number>()
  /**
   * Letters left until their sender's newer device log, add or list comes, by group, then
   * sender, device and id: tried again after each mail check, so they needn't wait for their
   * next put. The mailbox looks at one again only when it's put again, which is when its
   * receipt goes.
   */
  const left = new Map<string, Map<string, { letter: Letter; through: LighthouseAddress }>>()

  // One mail run at a time: it waits on the Lighthouses.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }

  const ownEntries = (id: string) =>
    (deps.groups.chat(id)?.entries ?? []).filter((entry) => entry.author === deps.device)
  const ownHigh = (id: string) => ownEntries(id).at(-1)?.seq ?? 0

  function load(id: string): Promise<GroupLetterState> {
    if (!floors.has(id)) floors.set(id, ownHigh(id))
    const have = known.get(id)
    if (have !== undefined) return Promise.resolve(have)
    let pending = loading.get(id)
    if (pending === undefined) {
      pending = store.get(key(id)).then((stored) => {
        const state = known.get(id) ?? readState(stored)
        known.set(id, state)
        loading.delete(id)
        return state
      })
      loading.set(id, pending)
    }
    return pending
  }

  // Writes to the store, per group, in order, each of what's known then: never behind a put.
  const writing = new Map<string, Promise<unknown>>()
  function persist(id: string): Promise<void> {
    const next = (writing.get(id) ?? Promise.resolve()).then(async () => {
      const state = known.get(id)
      if (state === undefined || forgotten.has(id) || deps.stopped()) return
      await store.set(key(id), state as unknown as Json)
    })
    writing.set(
      id,
      next.catch(() => undefined),
    )
    return next
  }

  /** Changes a group's state at once, from what's known now, and has it written. */
  async function change(id: string, edit: (state: GroupLetterState) => GroupLetterState) {
    const loaded = await load(id)
    if (forgotten.has(id)) return
    const before = known.get(id) ?? loaded
    const next = edit(before)
    if (next === before) return
    known.set(id, {
      ...next,
      sent: next.sent.slice(-MAX_SENT_KEPT),
      arrived: Object.fromEntries(Object.entries(next.arrived).slice(-MAX_ARRIVED_KEPT)),
      lists: Object.fromEntries(Object.entries(next.lists).slice(-MAX_LISTS_KEPT)),
    })
    bump((n) => n + 1)
    await persist(id)
  }

  const good = (letter: SentLetter, member: PeerId) =>
    letter.received.includes(member) || letter.at + MAX_MAIL_MS > deps.now()

  /** How far `member` is known to hold this device's entries, by the room or a sync. */
  const given = (state: GroupLetterState, member: PeerId) =>
    Math.max(state.delivered[member] ?? 0, state.held[member]?.[deps.device] ?? 0)

  /** How far `member` is given, or mailed, this device's entries. */
  function covered(state: GroupLetterState, member: PeerId): number {
    let high = given(state, member)
    for (const letter of state.sent) {
      const to = letter.to[member]
      if (to !== undefined && good(letter, member)) high = Math.max(high, to.upTo)
    }
    return high
  }

  /** Letters to `member` still out: not receipted, not overtaken by a sync, not expired. */
  function outTo(state: GroupLetterState, member: PeerId): number {
    const had = given(state, member)
    return state.sent.filter((letter) => {
      const to = letter.to[member]
      return (
        to !== undefined &&
        to.upTo > had &&
        !letter.received.includes(member) &&
        letter.at + MAX_MAIL_MS > deps.now()
      )
    }).length
  }

  /**
   * Whether a message written under a list is `member`'s to be mailed: the list held their add
   * already. Nothing written before they joined, or while they were out. Read once per run.
   */
  function owedIn(id: string): (list: ListHead | undefined, member: PeerId) => boolean {
    const added = deps.groups.addedAt(id)
    const index = new Map<string, number | undefined>()
    return (list, member) => {
      if (list === undefined) return false
      const spelled = spell(list)
      if (!index.has(spelled)) index.set(spelled, deps.groups.indexOf(id, list))
      const at = index.get(spelled)
      const from = added.get(member)
      return from !== undefined && at !== undefined && at >= from
    }
  }

  /**
   * What of this device's entries each member who isn't in the room lacks, by `seq`: none for a
   * member with as many letters out as are kept waiting, who waits for some to be receipted.
   */
  function dueIn(id: string, state: GroupLetterState): Map<PeerId, Set<number>> {
    const due = new Map<PeerId, Set<number>>()
    const recipients = deps.groups.recipients(id)
    if (recipients.size === 0) return due
    const online = new Set(deps.groups.online(id))
    const own = ownEntries(id)
    const owed = owedIn(id)
    for (const member of recipients.keys()) {
      if (online.has(member) || outTo(state, member) >= MAX_LETTERS_WAITING) continue
      const from = covered(state, member)
      const missing = own.filter(
        (entry) => entry.seq > from && owed(state.lists[String(entry.seq)], member),
      )
      if (missing.length > 0) due.set(member, new Set(missing.map((entry) => entry.seq)))
    }
    return due
  }

  /** Entries in batches a letter carries: never two lists in one, nor too many or too big. */
  function batchesOf(entries: readonly LogEntry[], lists: GroupLetterState['lists']) {
    const runs: LogEntry[][] = []
    let spelled: string | undefined
    for (const entry of entries) {
      const list = lists[String(entry.seq)]
      if (list === undefined) continue
      if (spell(list) !== spelled || runs.length === 0) runs.push([])
      spelled = spell(list)
      runs.at(-1)?.push(entry)
    }
    return runs.flatMap((run) =>
      batchEntries(run, MAX_LETTER_BYTES).flatMap((batch) => {
        const out: (readonly LogEntry[])[] = []
        for (let i = 0; i < batch.length; i += MAX_LETTER_ENTRIES)
          out.push(batch.slice(i, i + MAX_LETTER_ENTRIES))
        return out
      }),
    )
  }

  /**
   * Mails each member what of this device's entries they lack, a batch at a time, oldest first.
   * A member whose blob can't go stops there, so what they're mailed runs on with no gap, and the
   * rest waits for the next run.
   */
  const mail = (id: string) =>
    serial(async () => {
      if (deps.stopped() || forgotten.has(id)) return
      const start = await load(id)
      const due = dueIn(id, start)
      const out = new Map([...due.keys()].map((member) => [member, outTo(start, member)]))
      const own = ownEntries(id)
      const wanted = own.filter((entry) => [...due.values()].some((set) => set.has(entry.seq)))
      for (const batch of batchesOf(wanted, start.lists)) {
        if (due.size === 0) return
        const list = start.lists[String(batch[0]?.seq)]
        if (list === undefined) continue
        const letterId = base32Encode(deps.random(10))
        const where: string[] = []
        const storedFor = new Set<PeerId>()
        const to: Record<PeerId, SentBlob> = {}
        for (const [member, seqs] of [...due]) {
          // Each member's blob carries only what's theirs: its own content key, its own entries.
          const theirs = batch.filter((entry) => seqs.has(entry.seq))
          const first = theirs[0]
          const end = theirs.at(-1)
          if (first === undefined || end === undefined) continue
          const body = {
            log: `space:${id}`,
            entries: theirs.map((entry) => ({ ...entry })),
            list: { epoch: list.epoch, seq: list.seq },
          } as unknown as Json
          const sealed = await deps.seal(id, member, { id: letterId, body }, (stored) => {
            if (stored.length > 0) storedFor.add(member)
            where.push(...stored.map((address) => address.name))
          })
          if (deps.stopped()) return
          if (sealed !== 'stored' && sealed !== 'queued') {
            due.delete(member)
            continue
          }
          const stored = sealed === 'stored' || storedFor.has(member)
          to[member] = { from: first.seq, upTo: end.seq, ...(stored ? { stored: true } : {}) }
          const count = (out.get(member) ?? 0) + 1
          out.set(member, count)
          if (count >= MAX_LETTERS_WAITING) due.delete(member)
        }
        if (Object.keys(to).length === 0) continue
        const sent: SentLetter = { id: letterId, at: deps.now(), list, to, received: [], where }
        await change(id, (state) => ({ ...state, sent: [...state.sent, sent] }))
      }
    })

  /** Mails what's due in a few seconds, once, unless a run is waiting already. */
  function schedule(id: string) {
    if (waiting.has(id)) return
    waiting.add(id)
    bump((n) => n + 1)
    void deps.sleep(LETTER_WAIT_MS).then(async () => {
      waiting.delete(id)
      mailing.add(id)
      await mail(id).catch(() => undefined)
      mailing.delete(id)
      bump((n) => n + 1)
      if (asked.delete(id)) void resume(id).catch(() => undefined)
    })
  }

  /** A letter's body, when it's a group chat letter's one shape: `{ log, entries, list }`. */
  function shapeOf(id: string, letter: Letter) {
    const body = letter.body as { log?: unknown; entries?: unknown; list?: unknown }
    if (
      body?.log !== `space:${id}` ||
      !Array.isArray(body.entries) ||
      !isListHead(body.list) ||
      Object.keys(body).length !== 3
    )
      return undefined
    return { entries: body.entries as unknown[], list: body.list }
  }

  /** Takes a letter that counts: its entries into the chat, each remembered as come by letter. */
  async function takeNow(id: string, letter: Letter, through: LighthouseAddress): Promise<boolean> {
    const shape = shapeOf(id, letter)
    if (shape === undefined) return true
    const { list } = shape
    const entries = shape.entries.filter(isLogEntry).slice(0, MAX_LETTER_ENTRIES)
    const chat = deps.groups.chat(id)
    const had = new Set((chat?.entries ?? []).map(entryKey))
    if (!(await deps.groups.takeEntries(id, entries))) return false
    const carried = new Map<string, LogEntry[]>()
    for (const entry of entries)
      carried.set(entryKey(entry), [...(carried.get(entryKey(entry)) ?? []), entry])
    const arrived = (deps.groups.chat(id)?.entries ?? []).filter((held) => {
      const key = entryKey(held)
      return !had.has(key) && (carried.get(key) ?? []).some((entry) => sameEntry(held, entry))
    })
    if (arrived.length > 0)
      void change(id, (state) => ({
        ...state,
        arrived: {
          ...state.arrived,
          ...Object.fromEntries(
            arrived.map((entry) => [entryKey(entry), { through: through.name, list }]),
          ),
        },
      })).catch(() => undefined)
    return true
  }

  /**
   * After a mail check, a member leaving the room, and when Pigeon starts: letters left are
   * tried again, and anything of this device's a member who isn't in the room lacks, and no
   * letter carries, is mailed. Nothing is given a list here: one it lacks stays unmailed.
   */
  async function resume(id: string) {
    if (deps.stopped() || forgotten.has(id)) return
    for (const [kept, { letter, through }] of left.get(id) ?? []) {
      const verdict = deps.groups.check(id, letter)
      if (verdict === 'wait') continue
      left.get(id)?.delete(kept)
      if (verdict === 'take') await takeNow(id, letter, through).catch(() => undefined)
    }
    if (mailing.has(id)) {
      asked.add(id)
      return
    }
    if (waiting.has(id)) return
    if (dueIn(id, await load(id)).size > 0) schedule(id)
  }

  return {
    version,
    busy: () => waiting.size > 0 || mailing.size > 0,

    /**
     * This device wrote in the group: the message remembers the list it's under now, kept at
     * once, whatever is being put. Who's in the room gets it there, and counts as given it once
     * they've stayed a moment; everyone else gets a letter in a moment.
     */
    wrote(id: string) {
      const own = ownEntries(id)
      const last = own.at(-1)
      if (last === undefined) return
      if (!floors.has(id)) floors.set(id, last.seq - 1)
      const floor = floors.get(id) ?? last.seq - 1
      // What it's under is read now, as are the entries written since this run began.
      const head = deps.groups.head(id)
      const fresh = own.filter((entry) => entry.seq > floor).map((entry) => String(entry.seq))
      if (head !== undefined)
        void change(id, (state) => {
          const unlisted = fresh.filter((seq) => state.lists[seq] === undefined)
          if (unlisted.length === 0) return state
          const lists = { ...state.lists }
          for (const seq of unlisted) lists[seq] = head
          return { ...state, lists }
        }).catch(() => undefined)
      const present = new Set(deps.groups.online(id))
      if (present.size > 0)
        void deps.sleep(DELIVERED_AFTER_MS).then(() => {
          const still = deps.groups.online(id).filter((member) => present.has(member))
          if (still.length === 0) return
          return change(id, (state) => ({
            ...state,
            delivered: {
              ...state.delivered,
              ...Object.fromEntries(
                still.map((member) => [member, Math.max(state.delivered[member] ?? 0, last.seq)]),
              ),
            },
          })).catch(() => undefined)
        })
      schedule(id)
    },

    /**
     * A member's device said in a sync how far it holds the chat: it has what it said, and the
     * rest of this device's entries came in answer. What's claimed past what the chat held when
     * it came can't be anything of ours.
     */
    synced(id: string, member: PeerId, have: LogSummary) {
      const top = new Map<string, number>()
      for (const entry of deps.groups.chat(id)?.entries ?? [])
        top.set(entry.author, Math.max(top.get(entry.author) ?? 0, entry.seq))
      const last = ownHigh(id)
      void change(id, (state) => {
        const before = state.held[member] ?? {}
        const next: Record<PeerId, number> = { ...before }
        for (const [author, claimed] of Object.entries(have)) {
          const high = top.get(author)
          if (high === undefined || !Number.isSafeInteger(claimed)) continue
          next[author] = Math.max(next[author] ?? 0, Math.min(claimed, high))
        }
        return {
          ...state,
          held: { ...state.held, [member]: next },
          delivered: { ...state.delivered, [member]: Math.max(state.delivered[member] ?? 0, last) },
        }
      }).catch(() => undefined)
    },

    /**
     * A receipt for letter `letterId` came from a device of `member`'s that the mailbox waited
     * on for their blob of it: no other receipt comes here, so no member can say another has it.
     */
    async receipted(member: PeerId, letterId: string): Promise<void> {
      for (const id of [...known.keys()]) {
        const letter = known.get(id)?.sent.find((one) => one.id === letterId)
        if (letter?.to[member] === undefined || letter.received.includes(member)) continue
        await change(id, (state) => ({
          ...state,
          sent: state.sent.map((one) =>
            one.id === letterId && !one.received.includes(member)
              ? { ...one, received: [...one.received, member] }
              : one,
          ),
        }))
      }
    },

    /** `member`'s blob of a letter waiting for receipts was put again, and `where` took it. */
    async stored(member: PeerId, letterId: string, where: readonly LighthouseAddress[]) {
      if (where.length === 0) return
      for (const id of [...known.keys()]) {
        const letter = known.get(id)?.sent.find((one) => one.id === letterId)
        if (letter?.to[member] === undefined) continue
        await change(id, (state) => ({
          ...state,
          sent: state.sent.map((one) => {
            const blob = one.to[member]
            if (one.id !== letterId || blob === undefined) return one
            return {
              ...one,
              to: { ...one.to, [member]: { ...blob, stored: true } },
              where: [...new Set([...one.where, ...where.map((address) => address.name)])],
            }
          }),
        }))
      }
    },

    /**
     * Takes a group letter in: true once it's been looked at, false to leave it for the next look
     * (a newer device log, add or list is on its way, the chat can't take it yet, or it's forged).
     */
    async take(id: string, letter: Letter, through: LighthouseAddress): Promise<boolean> {
      const verdict = shapeOf(id, letter) === undefined ? 'drop' : deps.groups.check(id, letter)
      const kept = `${letter.sender} ${letter.from} ${letter.id}`
      if (verdict === 'wait') {
        const list = left.get(id) ?? new Map()
        list.set(kept, { letter, through })
        left.set(id, new Map([...list].slice(-MAX_LEFT)))
        return false
      }
      left.get(id)?.delete(kept)
      if (verdict === 'forged') return false
      return verdict === 'drop' || takeNow(id, letter, through)
    },

    /** Loads what's kept for a group, so `delivery` can say it. */
    load: (id: string) => load(id).then(() => bump((n) => n + 1)),

    /**
     * Where one message stands: who has it, who it's mailed to, who it isn't mailed to yet, and
     * who joined after it was written. `members` are the group's live members but you.
     */
    delivery(id: string, entry: LogEntry, members: readonly PeerId[]): GroupDelivery {
      version()
      const state = known.get(id) ?? EMPTY
      const came = state.arrived[entryKey(entry)]
      const here = entry.author === deps.device
      const list = came?.list ?? (here ? state.lists[String(entry.seq)] : undefined)
      const added = deps.groups.addedAt(id)
      const at = list === undefined ? undefined : deps.groups.indexOf(id, list)
      const joinedAfter =
        at === undefined ? [] : members.filter((member) => (added.get(member) ?? -1) > at)
      const carries = (letter: SentLetter, member: PeerId) => {
        const to = letter.to[member]
        return to !== undefined && to.from <= entry.seq && to.upTo >= entry.seq
      }
      // One added since may hold it all the same, from a sync in the group's rooms.
      const has = members.filter((member) => {
        if ((state.held[member]?.[entry.author] ?? 0) >= entry.seq) return true
        return (
          here &&
          state.sent.some((letter) => letter.received.includes(member) && carries(letter, member))
        )
      })
      const mailed = here
        ? members.filter(
            (member) =>
              !has.includes(member) &&
              !joinedAfter.includes(member) &&
              state.sent.some(
                (letter) =>
                  carries(letter, member) &&
                  letter.to[member]?.stored === true &&
                  good(letter, member),
              ),
          )
        : []
      const notMailed = here
        ? members.filter(
            (member) =>
              !has.includes(member) &&
              !mailed.includes(member) &&
              !joinedAfter.includes(member) &&
              given(state, member) < entry.seq,
          )
        : []
      // The group's next letter is on its way: this message is in it only while someone it's
      // written to has it neither from the rooms nor by mail.
      const sealing = here && notMailed.length > 0 && (waiting.has(id) || mailing.has(id))
      return {
        has,
        mailed,
        notMailed,
        joinedAfter,
        ...(list === undefined ? {} : { list }),
        ...(came === undefined ? {} : { through: came.through }),
        ...(sealing ? { sealing: true } : {}),
      }
    },

    resume,

    /** Forgets a group's letters, when it's gone from this device. */
    async forget(id: string) {
      forgotten.add(id)
      known.delete(id)
      await store.delete(key(id))
    },
  }
}

export type GroupLetters = ReturnType<typeof createGroupLetters>
