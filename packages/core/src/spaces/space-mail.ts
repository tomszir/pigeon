// The space mailbox (ADR-0067): `mail:space` gives every member device each member's device log,
// keys and Lighthouses, and the group's chain, tombs and secret, from whichever member device
// holds them. Everything in it counts by its own signature, never by who forwarded it: device
// logs by their writer, keys by their device, Lighthouse statements by a device on that
// identity's log, chain entries by the owner's writer, tombs by their signer, and a secret by the
// chain's `check` for its `gen`. A member relaying for others can withhold or send stale data. It
// can't forge it or send mail elsewhere.
//
// What to send to whom is a pure function of the summaries a device holds (`planSpaceMail`), the
// same code in the Messenger and in the model-based test. Per other member device a device keeps
// the summary it last sent, what it already carried to it since, and its own summary as it last
// told it. A letter goes to a live member's devices, one blob per member, when one of them lacks
// something not already carried to it, or this device's summary has news for one not known to
// hold the same. A device whose summary isn't known yet gets what is new since the last letter,
// and this device's own member's log and book. A member just added gets a welcome: everything.
//
// Opening (`takeSpaceMail`): device logs from every letter first, then chains, then tombs, then
// secrets, then books. A letter counts only from a device active on its sender's newest log, and
// only from a live member, but a departed member's letter still brings their own tombs, so a leave
// reaches everyone. One whose sender's log is older here than the letter's `head` is left until
// the newer log arrives.
import {
  type DeviceEntry,
  type DeviceLog,
  deviceState,
  isDeviceLog,
  isTailLog,
  mergeDeviceLogs,
  verifyDeviceLog,
} from '../devices/device-log.ts'
import { base32DecodeExact, base32Encode, base64Decode, bytesEqual } from '../encoding/bytes.ts'
import { canonicalBytes, canonicalJson, type Json } from '../encoding/canonical.ts'
import type { Crypto } from '../identity/crypto.ts'
import { isPeerId, type PeerId } from '../identity/identity.ts'
import { type LogHead, type SealingKey, verifySealingKey } from '../mail/mail.ts'
import { type LighthouseStatement, newerStatement, statementCounts } from './lighthouses.ts'
import {
  emptySpace,
  heldChain,
  heldView,
  mergeSpace,
  type Space,
  type SpaceLogs,
  type SpaceView,
  secretHolds,
} from './space.ts'
import {
  isSpaceEntry,
  isSpaceId,
  isSpaceTomb,
  MAX_SPACE_ENTRIES,
  MAX_TOMB_DEVICES,
  SPACE_SECRET_BYTES,
  type SpaceEntry,
  type SpaceTomb,
  sigKey,
  spaceIdOf,
} from './space-entry.ts'

/** The kind of mail a space's member devices pass each other their state in. */
export const SPACE_MAIL_KIND = 'space'
/** The sizes a `mail:space` body is padded to, so its size says little. */
export const SPACE_PADS: readonly number[] = [4096, 16_384, 40_960]
/** The most a body holds before its pad: the largest pad, with room for the field. */
export const SPACE_LETTER_BYTES: number = (SPACE_PADS.at(-1) as number) - 16
/** How long after the last change a letter waits, for the changes made right after it. */
export const SPACE_MAIL_WAIT_MS = 5000
/** Letters one device sends for one space in a UTC day at most. */
export const SPACE_LETTERS_PER_DAY = 50
/** Device logs, and books, one body or one device holds for a space. */
export const MAX_SPACE_LOGS = 64
/** Sealing keys one member's book holds, one per device. */
export const MAX_BOOK_KEYS: number = MAX_TOMB_DEVICES
/** Tombs one body carries. */
export const MAX_BODY_TOMBS = 2000
/** Letters of a welcome not yet showing this identity in, kept to fetch again with the rest. */
export const MAX_WELCOME_PAGES = 16

/** The device a space is held on, and whose. */
export interface SpaceSelf {
  readonly identity: PeerId
  readonly device: PeerId
}

/** A member's book: per device, its bound sealing key; and their Lighthouse statement. */
export interface SpaceBook {
  readonly keys: ReadonlyMap<PeerId, SealingKey>
  readonly lighthouses?: LighthouseStatement
}

/** What a device holds of one group: the chain and tombs, the logs they're read by, books, secrets. */
export interface SpaceHeld {
  readonly space: Space
  /** The owner's device log and each member's, as merged. */
  readonly logs: SpaceLogs
  readonly books: ReadonlyMap<PeerId, SpaceBook>
  /** Each `gen` this device holds the secret for, checked against the chain. */
  readonly secrets: ReadonlyMap<number, Uint8Array>
}

/** Where a chain stands: its last entry. */
export interface SpaceHead {
  readonly epoch: number
  readonly seq: number
  readonly sig: string
}

/** What a summary says of one identity whose log is held. */
export interface MemberSummary {
  /** Its device-log head. */
  readonly epoch: number
  readonly seq: number
  /** Digests of its device log and its book, "" for none. */
  readonly log: string
  readonly book: string
}

/** What a device holds, as `mail:space` says it. */
export interface SpaceSummary {
  /** The head of the chain it passes on, null for none. */
  readonly head: SpaceHead | null
  /** Per signing identity, a digest of the tombs it holds from them. */
  readonly tombs: Readonly<Record<PeerId, string>>
  /** Per identity whose device log it holds. */
  readonly members: Readonly<Record<PeerId, MemberSummary>>
  /** The newest `gen` it holds the secret for, -1 for none. */
  readonly gen: number
}

/** A device-log head as letters name it: the newest epoch, and its entries. */
export function deviceLogHead(log: DeviceLog): LogHead {
  const last = (log.epochs ?? []).at(-1)
  return { epoch: deviceState(log).epoch, seq: (last?.entries ?? log.entries).length }
}

const newerHead = (a: LogHead, b: LogHead) =>
  a.epoch > b.epoch || (a.epoch === b.epoch && a.seq > b.seq)

async function digest(crypto: Crypto, value: unknown): Promise<string> {
  return base32Encode(await crypto.sha256(canonicalBytes(value as Json)))
}

export const bookJson = (book: SpaceBook): Json =>
  ({
    keys: [...book.keys.values()].sort((a, b) => (a.device < b.device ? -1 : 1)),
    ...(book.lighthouses === undefined ? {} : { lighthouses: book.lighthouses }),
  }) as unknown as Json

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Everything a device holds, each item under the key letters carry it by. */
async function itemsOf(crypto: Crypto, held: SpaceHeld) {
  const logs = new Map<PeerId, string>()
  for (const [identity, log] of held.logs) logs.set(identity, await digest(crypto, log))
  const books = new Map<PeerId, string>()
  for (const [identity, book] of held.books)
    books.set(identity, await digest(crypto, bookJson(book)))
  const tombs = new Map<PeerId, SpaceTomb[]>()
  for (const tomb of held.space.tombs) tombs.set(tomb.by, [...(tombs.get(tomb.by) ?? []), tomb])
  const tombDigests = new Map<PeerId, string>()
  for (const [by, list] of tombs)
    tombDigests.set(by, await digest(crypto, list.map((tomb) => sigKey(tomb.sig)).sort()))
  return { logs, books, tombs, tombDigests }
}

const entryKey = (entry: SpaceEntry) => `e:${sigKey(entry.sig)}`
const tombKey = (tomb: SpaceTomb) => `t:${sigKey(tomb.sig)}`
const logKey = (identity: PeerId, logDigest: string) => `l:${identity}:${logDigest}`
const bookKey = (identity: PeerId, bookDigest: string) => `b:${identity}:${bookDigest}`
const secretKey = (gen: number) => `s:${gen}`

const newestGen = (held: SpaceHeld) => Math.max(-1, ...held.secrets.keys())

/** What this device holds, as its letters say it. */
export async function summarizeSpace(crypto: Crypto, held: SpaceHeld): Promise<SpaceSummary> {
  const { logs, books, tombDigests } = await itemsOf(crypto, held)
  const head = (await heldChain(crypto, held.space, held.logs)).at(-1)
  const members: Record<PeerId, MemberSummary> = {}
  for (const [identity, log] of held.logs)
    members[identity] = {
      ...deviceLogHead(log),
      log: logs.get(identity) ?? '',
      book: books.get(identity) ?? '',
    }
  return {
    head: head === undefined ? null : { epoch: head.epoch, seq: head.seq, sig: head.sig },
    tombs: Object.fromEntries(tombDigests),
    members,
    gen: newestGen(held),
  }
}

/** Every item a device holds that `before` didn't: what to pass to devices not heard from yet. */
export async function spaceNews(
  crypto: Crypto,
  before: SpaceHeld | undefined,
  after: SpaceHeld,
): Promise<Set<string>> {
  const keysOf = async (held: SpaceHeld) => {
    const { logs, books } = await itemsOf(crypto, held)
    return new Set([
      ...held.space.entries.map(entryKey),
      ...held.space.tombs.map(tombKey),
      ...[...logs].map(([identity, value]) => logKey(identity, value)),
      ...[...books].map(([identity, value]) => bookKey(identity, value)),
      ...[...held.secrets.keys()].map(secretKey),
    ])
  }
  const had = before === undefined ? new Set<string>() : await keysOf(before)
  return new Set([...(await keysOf(after))].filter((key) => !had.has(key)))
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const hasOnly = (value: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((field) => Object.hasOwn(value, field)) &&
  Object.keys(value).every((field) => required.includes(field) || optional.includes(field))
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && (value === '' || base32DecodeExact(value).ok)
const isSig = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= 256 && base32DecodeExact(value).ok

/** A summary as it arrives: undefined unless every field is as `summarizeSpace` writes it. */
export function readSpaceSummary(value: unknown): SpaceSummary | undefined {
  if (!isRecord(value) || !hasOnly(value, ['head', 'tombs', 'members', 'gen'])) return undefined
  const { head, tombs, members, gen } = value
  if (head !== null) {
    if (!isRecord(head) || !hasOnly(head, ['epoch', 'seq', 'sig'])) return undefined
    if (!isCount(head['epoch']) || !isCount(head['seq']) || !isSig(head['sig'])) return undefined
    if (head['seq'] < 1 || head['seq'] > MAX_SPACE_ENTRIES) return undefined
  }
  if (!isRecord(tombs) || !isRecord(members)) return undefined
  const tombList = Object.entries(tombs)
  const memberList = Object.entries(members)
  if (tombList.length > MAX_SPACE_LOGS || memberList.length > MAX_SPACE_LOGS) return undefined
  if (!tombList.every(([by, value]) => isPeerId(by) && isDigest(value) && value !== ''))
    return undefined
  for (const [identity, member] of memberList) {
    if (!isPeerId(identity) || !isRecord(member)) return undefined
    if (!hasOnly(member, ['epoch', 'seq', 'log', 'book'])) return undefined
    if (!isCount(member['epoch']) || !isCount(member['seq'])) return undefined
    if (!isDigest(member['log']) || !isDigest(member['book'])) return undefined
  }
  if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < -1) return undefined
  return value as unknown as SpaceSummary
}

/** What a device keeps about another member device, to decide what to mail it. */
export interface SpacePeer {
  /** The summary it last sent, if any. */
  readonly known: SpaceSummary | undefined
  /** Items already carried to it since that summary. */
  readonly carried: ReadonlySet<string>
  /** This device's summary as it last told it, spelled; undefined when not yet told. */
  readonly told: string | undefined
}

const spelled = (summary: SpaceSummary | undefined) =>
  summary === undefined ? undefined : canonicalJson(summary as unknown as Json)
/** The secret `gen` a told summary said, -1 for none told. */
const toldGen = (told: string | undefined) => {
  if (told === undefined) return -1
  const gen = (JSON.parse(told) as { gen?: unknown }).gen
  return typeof gen === 'number' ? gen : -1
}

/** Another member device's summary arrived: what was carried to it counts until it changes. */
export function heardSpace(peer: SpacePeer | undefined, summary: SpaceSummary): SpacePeer {
  const same = spelled(peer?.known) === spelled(summary)
  return {
    known: summary,
    carried: same && peer !== undefined ? peer.carried : new Set(),
    told: peer?.told,
  }
}

/** Each live member's devices active on their newest log as held, this device left out. */
export function spaceRecipients(
  view: SpaceView,
  held: SpaceHeld,
  self: SpaceSelf,
): ReadonlyMap<PeerId, readonly PeerId[]> {
  const out = new Map<PeerId, readonly PeerId[]>()
  for (const member of view.members.keys()) {
    const log = held.logs.get(member)
    if (log === undefined) continue
    const devices = [...deviceState(log).active.keys()].filter((id) => id !== self.device).sort()
    if (devices.length > 0) out.set(member, devices)
  }
  return out
}

/**
 * A member's sealing `gen`: the newest that all their active devices are known to hold, from
 * `known` (each device's summary, or a receipt for mail sealed under it). A device not known yet
 * counts as holding the `gen` in force at the member's newest live `add`, the one its welcome
 * carried; the owner's, 0.
 */
export function sealingGen(
  view: SpaceView,
  held: SpaceHeld,
  member: PeerId,
  known: ReadonlyMap<PeerId, number>,
): number {
  const live = new Set(view.members.get(member)?.incs ?? [])
  let gen = 0
  let floor = 0
  for (const entry of view.chain) {
    if (entry.kind === 'rekey') gen = entry.gen
    if (entry.kind === 'add' && entry.member === member && live.has(entry.inc)) floor = gen
  }
  const log = held.logs.get(member)
  if (log === undefined) return floor
  let out = view.gen
  for (const device of deviceState(log).active.keys()) {
    const said = known.get(device)
    out = Math.min(out, said === undefined ? floor : Math.max(-1, Math.min(said, view.gen)))
  }
  return Math.max(-1, out)
}

type Part = 'log' | 'entry' | 'tomb' | 'secret' | 'book'

interface Item {
  readonly part: Part
  readonly key: string
  readonly identity?: PeerId
  readonly value: Json
  /** Whether a device whose summary is `known` lacks it. */
  readonly lacks: (known: SpaceSummary | undefined) => boolean
}

export interface SpacePlanOptions {
  /** What is new since the last letter (`spaceNews`): it goes to devices not heard from yet. */
  readonly fresh?: ReadonlySet<string>
  /** Members to welcome: they get everything, whatever their devices said. */
  readonly welcome?: ReadonlySet<PeerId>
  /** The most a body holds before its pad. */
  readonly bytes?: number
}

export interface SpaceLetter {
  /** The member it's for: sealed to `devices`, their active devices, as one blob. */
  readonly member: PeerId
  readonly devices: readonly PeerId[]
  /** The body, padded. */
  readonly body: Json
  /** What each of `devices` keeps once the letter is queued, and only then. */
  readonly peers: ReadonlyMap<PeerId, SpacePeer>
  /** Something was left for a later letter. */
  readonly more: boolean
}

const sizeOf = (value: Json) => canonicalBytes(value).length

/** `body` with a `pad` that brings its JSON to the next of `SPACE_PADS`, or as it is past them. */
export function padSpaceBody(body: Readonly<Record<string, Json>>): Json {
  const empty = sizeOf({ ...body, pad: '' })
  const target = SPACE_PADS.find((pad) => pad >= empty)
  return { ...body, pad: ' '.repeat(target === undefined ? 0 : target - empty) }
}

/**
 * The letters due from this device, one per live member whose devices it's due to, or none.
 * Only a group that isn't waiting mails; a closed one still passes its chain and tombs on, with
 * no secret. A device whose own member isn't live sends only that member's tombs, to the live
 * members and its own other devices, so a leave reaches everyone.
 */
export async function planSpaceMail(
  crypto: Crypto,
  held: SpaceHeld,
  self: SpaceSelf,
  peers: ReadonlyMap<PeerId, SpacePeer>,
  options: SpacePlanOptions = {},
): Promise<SpaceLetter[]> {
  // While waiting after a recovery, the best head held says who is in: the state still goes on,
  // so removals wait on nobody and the new writer gets the group to pin. Only group letters wait.
  const view = await heldView(crypto, held.space, held.logs)
  if (view.chain.length === 0) return []
  const fresh = options.fresh ?? new Set<string>()
  const welcome = options.welcome ?? new Set<PeerId>()
  const budget = options.bytes ?? SPACE_LETTER_BYTES
  const live = view.members.has(self.identity)
  const summary = await summarizeSpace(crypto, held)
  const ours = spelled(summary) as string
  const { logs, books, tombs, tombDigests } = await itemsOf(crypto, held)
  const chain = await heldChain(crypto, held.space, held.logs)

  const items: Item[] = []
  if (live) {
    // Logs first, the owner's then this member's, as they're read first; then tombs, entries,
    // the secret and books.
    const order = [...held.logs.keys()].sort(
      (a, b) =>
        Number(b === held.space.owner) - Number(a === held.space.owner) ||
        Number(b === self.identity) - Number(a === self.identity) ||
        compareText(a, b),
    )
    for (const identity of order) {
      const log = held.logs.get(identity) as DeviceLog
      const value = logs.get(identity) as string
      const key = logKey(identity, value)
      const head = deviceLogHead(log)
      items.push({
        part: 'log',
        key,
        identity,
        value: log as unknown as Json,
        lacks: (known) => {
          if (known === undefined) return identity === self.identity || fresh.has(key)
          const theirs = known.members[identity]
          if (theirs === undefined) return true
          return newerHead(head, theirs) || (!newerHead(theirs, head) && theirs.log !== value)
        },
      })
    }
  }
  const signers = [...tombs.keys()].sort(
    (a, b) => Number(b === held.space.owner) - Number(a === held.space.owner) || compareText(a, b),
  )
  for (const by of signers) {
    if (!live && by !== self.identity) continue
    const value = tombDigests.get(by) as string
    for (const tomb of tombs.get(by) ?? []) {
      const key = tombKey(tomb)
      items.push({
        part: 'tomb',
        key,
        value: tomb as unknown as Json,
        lacks: (known) => (known === undefined ? fresh.has(key) : known.tombs[by] !== value),
      })
    }
  }
  if (live) {
    for (const [index, entry] of chain.entries()) {
      const key = entryKey(entry)
      items.push({
        part: 'entry',
        key,
        value: entry as unknown as Json,
        lacks: (known) => {
          if (known === undefined) return fresh.has(key)
          const head = known.head
          if (head === null) return true
          const at = chain.findIndex(
            (held) =>
              held.epoch === head.epoch &&
              held.seq === head.seq &&
              sigKey(held.sig) === sigKey(head.sig),
          )
          return at < 0 || index > at
        },
      })
    }
  }
  const gen = newestGen(held)
  const secret = held.secrets.get(gen)
  if (live && view.status !== 'closed' && secret !== undefined) {
    const key = secretKey(gen)
    items.push({
      part: 'secret',
      key,
      value: { gen, secret: base32Encode(secret) },
      lacks: (known) => (known === undefined ? fresh.has(key) : known.gen < gen),
    })
  }
  if (live) {
    const order = [...held.books.keys()]
      .filter((identity) => view.members.has(identity))
      .sort(
        (a, b) => Number(b === self.identity) - Number(a === self.identity) || compareText(a, b),
      )
    for (const identity of order) {
      const value = books.get(identity) as string
      const key = bookKey(identity, value)
      items.push({
        part: 'book',
        key,
        identity,
        value: bookJson(held.books.get(identity) as SpaceBook),
        lacks: (known) => {
          if (known === undefined) return identity === self.identity || fresh.has(key)
          return known.members[identity]?.book !== value
        },
      })
    }
  }

  // Whom: the live members' devices; with this member out, the live members' and its own.
  const recipients = new Map(spaceRecipients(view, held, self))
  if (!live) {
    const own = held.logs.get(self.identity)
    const devices = own === undefined ? [] : [...deviceState(own).active.keys()]
    const others = devices.filter((id) => id !== self.device).sort()
    if (others.length > 0) recipients.set(self.identity, others)
  }

  const letters: SpaceLetter[] = []
  for (const [member, devices] of recipients) {
    const welcomed = live && welcome.has(member)
    const wanted = items.filter((item) =>
      devices.some((device) => {
        const peer = peers.get(device)
        if (peer?.carried.has(item.key) === true) return false
        return welcomed || item.lacks(peer?.known)
      }),
    )
    // News: ours differs from what it was told and from what it holds, or this device took a
    // newer secret since it last told it, which its sealing `gen` for this member waits on.
    const news =
      live &&
      devices.some((device) => {
        const peer = peers.get(device)
        if (peer?.told === ours) return false
        return spelled(peer?.known) !== ours || toldGen(peer?.told) < summary.gen
      })
    if (wanted.length === 0 && !news) continue
    // While waiting, the secret goes only to the owner's devices, the new writer among them.
    const allowed =
      view.status === 'waiting' && member !== held.space.owner
        ? wanted.filter((item) => item.part !== 'secret')
        : wanted
    // A secret goes only beside every tomb one of these devices is known to lack, carried before
    // or not: a letter that carried one may still be on its way, or lost, and the secret mustn't
    // reach someone before the removal it follows (#332). Too many for one letter, and the
    // secret waits for the next.
    const again = allowed.some((item) => item.part === 'secret')
      ? items.filter(
          (item) =>
            item.part === 'tomb' &&
            !allowed.includes(item) &&
            devices.some((device) => welcomed || item.lacks(peers.get(device)?.known)),
        )
      : []
    const sendable = items.filter((item) => allowed.includes(item) || again.includes(item))

    const body: Record<string, Json[] | Record<string, Json> | Json> = {
      space: held.space.space,
      summary: summary as unknown as Json,
      chain: [],
      tombs: [],
      logs: [],
      books: {},
    }
    let used = sizeOf(body as Json) + 16
    let more = false
    const cut = new Set<Part>()
    const sent: string[] = []
    for (const item of sendable) {
      // Tombs before entries, and entries only once every tomb the member lacks is in: an add or
      // pin never travels ahead of a removal. The secret goes only beside every log, tomb and
      // entry the member lacks, so it never reaches someone a removal left for later would take out.
      const later =
        (item.part === 'entry' && (cut.has('tomb') || cut.has('entry'))) ||
        (item.part === 'secret' && cut.size > 0)
      const extra =
        sizeOf(item.value) + 1 + (item.part === 'book' ? (item.identity?.length ?? 0) + 3 : 0)
      if (later || used + extra > budget) {
        more = true
        cut.add(item.part)
        continue
      }
      used += extra
      sent.push(item.key)
      switch (item.part) {
        case 'log':
          ;(body['logs'] as Json[]).push(item.value)
          break
        case 'entry':
          ;(body['chain'] as Json[]).push(item.value)
          break
        case 'tomb':
          ;(body['tombs'] as Json[]).push(item.value)
          break
        case 'secret':
          body['secret'] = item.value
          break
        case 'book':
          ;(body['books'] as Record<string, Json>)[item.identity as PeerId] = item.value
          break
      }
    }
    const next = new Map<PeerId, SpacePeer>()
    for (const device of devices) {
      const peer = peers.get(device)
      next.set(device, {
        known: peer?.known,
        carried: new Set([...(peer?.carried ?? []), ...sent]),
        told: live ? ours : peer?.told,
      })
    }
    letters.push({
      member,
      devices,
      body: padSpaceBody(body as Record<string, Json>),
      peers: next,
      more,
    })
  }
  return letters
}

/** A `mail:space` letter as fetched: who sent it, where their log stood, and its body. */
export interface SpaceMailIn {
  readonly sender: PeerId
  readonly from: PeerId
  readonly head: LogHead
  readonly body: unknown
}

/** A body's parts, each item still unchecked. */
export interface SpaceParts {
  readonly space: string
  readonly summary?: SpaceSummary
  readonly chain: readonly unknown[]
  readonly tombs: readonly unknown[]
  readonly logs: readonly DeviceLog[]
  readonly books: ReadonlyMap<
    PeerId,
    { readonly keys: readonly unknown[]; readonly lighthouses?: unknown }
  >
  readonly secret?: { readonly gen: number; readonly secret: Uint8Array }
}

const BODY_FIELDS = ['space', 'summary', 'chain', 'tombs', 'logs', 'books']

export function readSpaceBooks(value: unknown): SpaceParts['books'] | undefined {
  if (!isRecord(value)) return undefined
  const out = new Map<PeerId, { keys: readonly unknown[]; lighthouses?: unknown }>()
  const list = Object.entries(value)
  if (list.length > MAX_SPACE_LOGS) return undefined
  for (const [identity, book] of list) {
    if (!isPeerId(identity) || !isRecord(book) || !hasOnly(book, ['keys'], ['lighthouses']))
      return undefined
    const keys = book['keys']
    if (!Array.isArray(keys) || keys.length > MAX_BOOK_KEYS) return undefined
    out.set(identity, {
      keys,
      ...(book['lighthouses'] === undefined ? {} : { lighthouses: book['lighthouses'] }),
    })
  }
  return out
}

export function readSpaceSecret(value: unknown): SpaceParts['secret'] | 'malformed' | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !hasOnly(value, ['gen', 'secret'])) return 'malformed'
  const { gen, secret } = value
  if (!isCount(gen) || typeof secret !== 'string') return 'malformed'
  const bytes = base32DecodeExact(secret)
  if (!bytes.ok || bytes.value.length !== SPACE_SECRET_BYTES) return 'malformed'
  return { gen, secret: bytes.value }
}

/** A `mail:space` body: undefined unless it's in the one shape `planSpaceMail` writes. */
export function readSpaceMailBody(value: unknown): SpaceParts | undefined {
  if (!isRecord(value) || !hasOnly(value, [...BODY_FIELDS, 'pad'], ['secret'])) return undefined
  const { space, chain, tombs, logs, pad } = value
  if (!isSpaceId(space) || typeof pad !== 'string' || /[^ ]/.test(pad)) return undefined
  const summary = readSpaceSummary(value['summary'])
  if (summary === undefined) return undefined
  if (!Array.isArray(chain) || chain.length > MAX_SPACE_ENTRIES) return undefined
  if (!Array.isArray(tombs) || tombs.length > MAX_BODY_TOMBS) return undefined
  if (!Array.isArray(logs) || logs.length > MAX_SPACE_LOGS || !logs.every(isDeviceLog))
    return undefined
  const books = readSpaceBooks(value['books'])
  const secret = readSpaceSecret(value['secret'])
  if (books === undefined || secret === 'malformed') return undefined
  return {
    space,
    summary,
    chain,
    tombs,
    logs: logs.map(plainDeviceLog),
    books,
    ...(secret === undefined ? {} : { secret }),
  }
}

/** The owner a group id names, from an `open` among `chain` whose nonce makes that id. */
export async function spaceOwnerOf(
  crypto: Crypto,
  space: string,
  chain: readonly unknown[],
): Promise<PeerId | undefined> {
  for (const entry of chain)
    if (isSpaceEntry(entry) && entry.kind === 'open' && entry.space === space)
      if ((await spaceIdOf(crypto, entry.owner, entry.nonce)) === space) return entry.owner
  return undefined
}

/**
 * Identities whose device logs a group needs: the owner, and each member an `add` it holds names.
 * Entries are checked when they're kept, so only the owner's writer names anyone, and a member
 * can't fill a device's logs with identities of their own making.
 */
export function namedInSpace(space: Space): Set<PeerId> {
  const out = new Set<PeerId>([space.owner])
  for (const entry of space.entries) if (entry.kind === 'add') out.add(entry.member)
  return out
}

/**
 * A device log rebuilt from the fields a log has, so a relay's extra fields never reach what's
 * kept or passed on: one spelling per log.
 */
export function plainDeviceLog(log: DeviceLog): DeviceLog {
  const entry = (item: DeviceEntry): DeviceEntry => ({
    seq: item.seq,
    prev: item.prev,
    kind: item.kind,
    device: item.device,
    ...(item.name === undefined ? {} : { name: item.name }),
    at: item.at,
    sig: item.sig,
  })
  return {
    identity: log.identity,
    entries: log.entries.map(entry),
    ...(log.recovery === undefined
      ? {}
      : { recovery: { key: log.recovery.key, at: log.recovery.at, sig: log.recovery.sig } }),
    ...(log.epochs === undefined
      ? {}
      : {
          epochs: log.epochs.map((epoch) => ({
            recover: {
              epoch: epoch.recover.epoch,
              writer: epoch.recover.writer,
              keep: epoch.recover.keep.map((kept) => ({ device: kept.device, name: kept.name })),
              next: epoch.recover.next,
              at: epoch.recover.at,
              sig: epoch.recover.sig,
            },
            entries: epoch.entries.map(entry),
          })),
        }),
    ...(log.from === undefined ? {} : { from: log.from }),
    ...(log.by === undefined ? {} : { by: log.by }),
  }
}

/**
 * The device logs among `parts` merged into `logs`: the owner's first, then those of members the
 * chain names once the parts' own entries are checked against it.
 */
async function mergePartLogs(
  crypto: Crypto,
  space: Space,
  logs: Map<PeerId, DeviceLog>,
  parts: readonly SpaceParts[],
): Promise<void> {
  const owner = new Set([space.owner])
  for (const body of parts)
    for (const log of body.logs) await mergeSpaceLogInto(crypto, logs, log, owner)
  const checked = await mergeSpace(
    crypto,
    space,
    { entries: parts.flatMap((body) => body.chain) },
    logs,
  )
  const wanted = namedInSpace(checked)
  for (const body of parts)
    for (const log of body.logs) await mergeSpaceLogInto(crypto, logs, log, wanted)
}

/** One device log merged into `logs` when `wanted` names it: a new one only whole and signed. */
export async function mergeSpaceLogInto(
  crypto: Crypto,
  logs: Map<PeerId, DeviceLog>,
  log: DeviceLog,
  wanted: ReadonlySet<PeerId>,
): Promise<boolean> {
  if (!wanted.has(log.identity)) return false
  log = plainDeviceLog(log)
  const kept = logs.get(log.identity)
  if (kept === undefined) {
    if (logs.size >= MAX_SPACE_LOGS || isTailLog(log) || !(await verifyDeviceLog(crypto, log)))
      return false
    logs.set(log.identity, log)
    return true
  }
  const merged = await mergeDeviceLogs(crypto, kept, log)
  if (merged === kept) return false
  logs.set(log.identity, merged)
  return true
}

/** A sealing key with its HPKE claim and no field besides. */
const isPlainKey = (value: unknown): value is SealingKey & { readonly hpke: string } =>
  isRecord(value) &&
  hasOnly(value, ['device', 'key', 'sig', 'hpke']) &&
  typeof value['hpke'] === 'string'

/** A key's bytes, to settle two keys one device bound. */
const keyBytes = (key: SealingKey) => {
  const bytes = base64Decode(key.key)
  return bytes.ok ? base32Encode(bytes.value) : ''
}

/**
 * Of two checked keys for one device, the one kept, whichever arrived first: the lower key bytes.
 * A device binds one key.
 */
function keyToKeep(kept: SealingKey | undefined, heard: SealingKey): SealingKey {
  if (kept === undefined) return heard
  const [a, b] = [base64Decode(kept.key), base64Decode(heard.key)]
  if (a.ok && b.ok && bytesEqual(a.value, b.value)) return kept
  return keyBytes(heard) < keyBytes(kept) ? heard : kept
}

/**
 * Keys and a Lighthouse statement for `member`, taken into their book when each holds: a key
 * signed by its device, active on `member`'s newest log as held; a statement that counts there
 * at `now`, the newer kept. The caller checks `member` is live.
 */
export async function putBook(
  crypto: Crypto,
  held: SpaceHeld,
  member: PeerId,
  book: { readonly keys?: readonly unknown[]; readonly lighthouses?: unknown },
  now: number,
): Promise<SpaceHeld> {
  const log = held.logs.get(member)
  if (log === undefined) return held
  const active = deviceState(log).active
  const kept = held.books.get(member)
  const keys = new Map(kept?.keys ?? [])
  let lighthouses = kept?.lighthouses
  for (const key of (book.keys ?? []).slice(0, MAX_BOOK_KEYS)) {
    if (!isPlainKey(key) || !(await verifySealingKey(crypto, key))) continue
    // `mail:space` is sealed only with HPKE, so a key without its claim is no use here.
    const binding: SealingKey = { device: key.device, key: key.key, sig: key.sig, hpke: key.hpke }
    if (!active.has(binding.device)) continue
    if (!keys.has(binding.device) && keys.size >= MAX_BOOK_KEYS) continue
    keys.set(binding.device, keyToKeep(keys.get(binding.device), binding))
  }
  if (book.lighthouses !== undefined && (await statementCounts(crypto, book.lighthouses, log, now)))
    lighthouses = newerStatement(lighthouses, book.lighthouses as LighthouseStatement)
  const next: SpaceBook = { keys, ...(lighthouses === undefined ? {} : { lighthouses }) }
  if (kept !== undefined && canonicalJson(bookJson(kept)) === canonicalJson(bookJson(next)))
    return held
  if (kept === undefined && keys.size === 0 && lighthouses === undefined) return held
  return { ...held, books: new Map([...held.books, [member, next]]) }
}

/**
 * Logs pruned to the identities the group names, and books to what still counts by them: keys and
 * a statement of devices still active.
 */
function tidy(held: SpaceHeld): SpaceHeld {
  const wanted = namedInSpace(held.space)
  const logs = new Map([...held.logs].filter(([identity]) => wanted.has(identity)))
  const books = new Map<PeerId, SpaceBook>()
  for (const [identity, book] of held.books) {
    const log = logs.get(identity)
    if (log === undefined) continue
    const active = deviceState(log).active
    const keys = new Map([...book.keys].filter(([device]) => active.has(device)))
    let lighthouses = book.lighthouses
    if (lighthouses !== undefined && !active.has(lighthouses.device)) lighthouses = undefined
    if (keys.size > 0 || lighthouses !== undefined)
      books.set(identity, { keys, ...(lighthouses === undefined ? {} : { lighthouses }) })
  }
  const same =
    logs.size === held.logs.size &&
    books.size === held.books.size &&
    [...books].every(([identity, book]) => {
      const was = held.books.get(identity)
      return was !== undefined && canonicalJson(bookJson(was)) === canonicalJson(bookJson(book))
    })
  return same ? held : { ...held, logs, books }
}

/**
 * Tidied, with only the secrets that hold by the chain this device reads: a secret a fork or a
 * recovery left behind under a reused `gen` is let go, so the one that holds can be taken.
 */
async function settle(crypto: Crypto, held: SpaceHeld): Promise<SpaceHeld> {
  const tidied = tidy(held)
  const view = await heldView(crypto, tidied.space, tidied.logs)
  const secrets = new Map<number, Uint8Array>()
  for (const [gen, secret] of tidied.secrets)
    if (await secretHolds(crypto, view, gen, secret)) secrets.set(gen, secret)
  return secrets.size === tidied.secrets.size ? tidied : { ...tidied, secrets }
}

/** One device log into what a device holds, as its own devices or a friend passed it on. */
export async function mergeSpaceLog(
  crypto: Crypto,
  held: SpaceHeld,
  log: DeviceLog,
): Promise<SpaceHeld> {
  const logs = new Map(held.logs)
  if (!(await mergeSpaceLogInto(crypto, logs, log, namedInSpace(held.space)))) return held
  const space = await mergeSpace(crypto, held.space, {}, logs)
  return settle(crypto, { ...held, space, logs })
}

/** What one fetch of `mail:space` letters did. */
export interface SpaceTaken {
  /** What this device holds now: undefined while it holds nothing and took no welcome. */
  readonly held: SpaceHeld | undefined
  /** Everything new it took, to forward in its next letter. */
  readonly fresh: ReadonlySet<string>
  /** Per sending device, the summary its letter carried. */
  readonly heard: ReadonlyMap<PeerId, SpaceSummary>
  /** Letters from a device whose log here is older than they say: fetch them again later. */
  readonly left: readonly SpaceMailIn[]
}

/**
 * The parts of letters (or a space card) a device takes, in ADR-0067's order: device logs from
 * all of them, then chains, then tombs, then secrets, then books. `senders` gates each part: a
 * part from a sender that isn't live gives only that sender's own tombs.
 */
export async function absorbSpaceParts(
  crypto: Crypto,
  start: SpaceHeld,
  parts: readonly {
    readonly parts: SpaceParts
    readonly sender?: PeerId
    readonly from?: PeerId
  }[],
  now: number,
): Promise<{
  readonly held: SpaceHeld
  readonly view: SpaceView
  readonly taken: ReadonlySet<number>
}> {
  const logs = new Map(start.logs)
  await mergePartLogs(
    crypto,
    start.space,
    logs,
    parts.map((part) => part.parts),
  )

  // A letter counts only from a device active on its sender's newest log.
  const counted: number[] = []
  for (const [index, part] of parts.entries()) {
    if (part.sender === undefined || part.from === undefined) {
      counted.push(index)
      continue
    }
    const log = logs.get(part.sender)
    if (log === undefined || !deviceState(log).active.has(part.from)) continue
    counted.push(index)
  }
  const chainsOf = (indexes: readonly number[]) =>
    indexes.flatMap((index) => parts[index]?.parts.chain ?? [])
  const tombsOf = (indexes: readonly number[]) =>
    indexes.flatMap((index) => parts[index]?.parts.tombs ?? [])

  // Who is live, from everything that came: chain entries and tombs count by their own
  // signatures, so this is what holds whoever carried them.
  let scratch = await mergeSpace(crypto, start.space, { entries: chainsOf(counted) }, logs)
  scratch = await mergeSpace(crypto, scratch, { tombs: tombsOf(counted) }, logs)
  const scratchView = await heldView(crypto, scratch, logs)
  const taken = counted.filter((index) => {
    const sender = parts[index]?.sender
    return sender === undefined || scratchView.members.has(sender)
  })
  const departed = counted.filter((index) => !taken.includes(index))

  let space = await mergeSpace(crypto, start.space, { entries: chainsOf(taken) }, logs)
  const ownTombs = departed.flatMap((index) => {
    const part = parts[index]
    return (part?.parts.tombs ?? []).filter((tomb) => isSpaceTomb(tomb) && tomb.by === part?.sender)
  })
  space = await mergeSpace(crypto, space, { tombs: [...tombsOf(taken), ...ownTombs] }, logs)
  const view = await heldView(crypto, space, logs)

  // A secret is taken when it holds by its gen's check, in place of one kept that no longer does.
  const secrets = new Map(start.secrets)
  for (const index of taken) {
    const secret = parts[index]?.parts.secret
    if (secret === undefined) continue
    const kept = secrets.get(secret.gen)
    if (kept !== undefined && (await secretHolds(crypto, view, secret.gen, kept))) continue
    if (await secretHolds(crypto, view, secret.gen, secret.secret))
      secrets.set(secret.gen, secret.secret)
  }

  let held: SpaceHeld = { ...start, space, logs, secrets }
  for (const index of taken)
    for (const [member, book] of parts[index]?.parts.books ?? [])
      if (view.members.has(member)) held = await putBook(crypto, held, member, book, now)
  return { held: await settle(crypto, held), view, taken: new Set(taken) }
}

/**
 * Takes one fetch's `mail:space` letters for one space. With nothing held, the first letter whose
 * chain names an owner for its space starts it, and it's kept only when the result shows this
 * identity live: a welcome. Letters from this device are ignored.
 */
export async function takeSpaceMail(
  crypto: Crypto,
  held: SpaceHeld | undefined,
  self: SpaceSelf,
  letters: readonly SpaceMailIn[],
  now: number,
): Promise<SpaceTaken> {
  const read: { letter: SpaceMailIn; parts: SpaceParts }[] = []
  for (const letter of letters) {
    if (letter.from === self.device) continue
    const parts = readSpaceMailBody(letter.body)
    if (parts !== undefined) read.push({ letter, parts })
  }
  let start = held
  if (start === undefined) {
    for (const { parts } of read) {
      const owner = await spaceOwnerOf(crypto, parts.space, parts.chain)
      if (owner === undefined) continue
      start = {
        space: emptySpace(parts.space, owner),
        logs: new Map(),
        books: new Map(),
        secrets: new Map(),
      }
      break
    }
  }
  // Nothing held, and no letter that starts the group: later pages of a welcome wait for its first.
  if (start === undefined)
    return {
      held,
      fresh: new Set(),
      heard: new Map(),
      left: held === undefined ? read.map(({ letter }) => letter).slice(-MAX_WELCOME_PAGES) : [],
    }
  const space = start.space.space
  const mine = read.filter(({ parts }) => parts.space === space)

  // Logs first, so whether each letter waits on a newer one is known before the rest.
  const logs = new Map(start.logs)
  await mergePartLogs(
    crypto,
    start.space,
    logs,
    mine.map(({ parts }) => parts),
  )
  const left: SpaceMailIn[] = []
  const ready = mine.filter(({ letter }) => {
    const log = logs.get(letter.sender)
    if (log !== undefined && newerHead(letter.head, deviceLogHead(log))) {
      left.push(letter)
      return false
    }
    return true
  })
  const result = await absorbSpaceParts(
    crypto,
    { ...start, logs },
    ready.map(({ letter, parts }) => ({ parts, sender: letter.sender, from: letter.from })),
    now,
  )
  // A welcome too big for one letter comes in pages: until together they show this identity in,
  // they're left to be fetched again beside the rest.
  if (held === undefined && !result.view.members.has(self.identity))
    return {
      held: undefined,
      fresh: new Set(),
      heard: new Map(),
      left: [...left, ...ready.map(({ letter }) => letter)].slice(-MAX_WELCOME_PAGES),
    }
  const heard = new Map<PeerId, SpaceSummary>()
  for (const [index, { letter, parts }] of ready.entries())
    if (result.taken.has(index) && parts.summary !== undefined)
      heard.set(letter.from, parts.summary)
  // What was held, as it was, when nothing changed: so a caller can tell.
  const fresh = await spaceNews(crypto, held, result.held)
  const pendingOf = (space: Space) =>
    canonicalJson((space.pending ?? { entries: [], tombs: [] }) as unknown as Json)
  const unchanged =
    held !== undefined &&
    fresh.size === 0 &&
    (await spaceNews(crypto, result.held, held)).size === 0 &&
    pendingOf(held.space) === pendingOf(result.held.space)
  return { held: unchanged ? held : result.held, fresh, heard, left }
}
