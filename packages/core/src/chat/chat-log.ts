// A chat as signed append-only logs, one per author. Peers trade summaries of
// the highest contiguous sequence they hold per author and send each other what's missing; the
// view is the union sorted by Lamport time.
import { base32DecodeExact, base32Encode, bytesEqual } from '../encoding/bytes.ts'
import { canonicalBytes } from '../encoding/canonical.ts'
import type { Crypto, Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'

/** Longest message, in UTF-16 units: a screenful, and well inside one 64 KB envelope. */
export const MAX_TEXT_LENGTH = 4000

export interface LogEntry {
  readonly author: PeerId
  /** 1, 2, 3... per author, with no gaps. */
  readonly seq: number
  readonly lamport: number
  /** The author's clock in ms, for display only; ordering never trusts it. */
  readonly at: number
  readonly text: string
  /** base32 signature over the entry and the log it belongs to. */
  readonly sig: string
}

export interface ChatLog {
  /** The room name, signed into every entry so an entry can't be replayed into another chat. */
  readonly id: string
  /** Sorted by (lamport, author, seq). */
  readonly entries: readonly LogEntry[]
}

/**
 * How far a Lamport time may run ahead of its place in the log and still be followed. An honest
 * time is one past the highest its author had seen, so it's never more than the number of entries
 * in the chat; one more than this many times its rank (how many entries sort at or below it) is
 * made up, and the clock doesn't follow it. Followed times stay under this many times the
 * number of entries, so pushing the clock out of reach takes billions of entries.
 */
export const MAX_LAMPORT_LEAD: number = 2 ** 20

/** Per author, the highest seq held with nothing missing below it. */
export type LogSummary = Readonly<Record<PeerId, number>>

export const emptyLog = (id: string): ChatLog => ({ id, entries: [] })

/** What an entry's signature is for, in its signed bytes, so nothing else signed can pass as one. */
const ENTRY_CONTEXT = 'pigeon/chat-entry/v1'

const entryFields = (log: string, entry: Omit<LogEntry, 'sig'>) => ({
  log,
  author: entry.author,
  seq: entry.seq,
  lamport: entry.lamport,
  at: entry.at,
  text: entry.text,
})

/** The bytes entries are signed over: what the entry is for, the log it belongs to, and the entry. */
const typedBytes = (log: string, entry: Omit<LogEntry, 'sig'>): Uint8Array =>
  canonicalBytes({ v: ENTRY_CONTEXT, ...entryFields(log, entry) })

/**
 * The bytes entries were signed over up to 0.8.3: the entry and its log, with no `v`. Checked,
 * never signed. It can't be retired: entries signed this way stay in every chat begun before
 * 0.8.4 and keep travelling to new devices and back to friends (#287). Nothing else Pigeon signs
 * has this shape, since every other kind carries a `v` or a `type`.
 */
const untypedBytes = (log: string, entry: Omit<LogEntry, 'sig'>): Uint8Array =>
  canonicalBytes(entryFields(log, entry))

/**
 * What an entry is known by in its chat: its author and number. A chat holds one entry for each,
 * the first it saw, so this names it however its signature is spelled.
 */
export const entryKey = (entry: Pick<LogEntry, 'author' | 'seq'>): string =>
  `${entry.author}/${entry.seq}`

/**
 * Whether two copies are the same entry: the same signed content, and the same signature bytes,
 * never compared as text. False when either doesn't decode.
 */
export function sameEntry(a: LogEntry, b: LogEntry): boolean {
  if (!bytesEqual(typedBytes('', a), typedBytes('', b))) return false
  const left = base32DecodeExact(a.sig)
  const right = base32DecodeExact(b.sig)
  return left.ok && right.ok && bytesEqual(left.value, right.value)
}

const compare = (a: LogEntry, b: LogEntry): number =>
  a.lamport - b.lamport || (a.author < b.author ? -1 : a.author > b.author ? 1 : a.seq - b.seq)

export function summarize(log: ChatLog): LogSummary {
  const seqs = new Map<PeerId, Set<number>>()
  for (const entry of log.entries) {
    const set = seqs.get(entry.author) ?? new Set<number>()
    set.add(entry.seq)
    seqs.set(entry.author, set)
  }
  const summary: Record<PeerId, number> = {}
  for (const [author, set] of seqs) {
    let high = 0
    while (set.has(high + 1)) high += 1
    summary[author] = high
  }
  return summary
}

/**
 * What `log` holds that a peer with `theirs` lacks, oldest first. An entry whose Lamport time
 * isn't a safe integer is left out: a peer refuses every entry sent alongside one.
 */
export function missingFrom(log: ChatLog, theirs: LogSummary): readonly LogEntry[] {
  return log.entries.filter(
    (entry) => entry.seq > (theirs[entry.author] ?? 0) && entry.lamport <= Number.MAX_SAFE_INTEGER,
  )
}

/**
 * The Lamport time a new entry builds on: the highest held that is within `MAX_LAMPORT_LEAD`
 * times its rank. A made-up time far ahead isn't followed, so it can't push new entries past what
 * peers take; one at the edge of its rank's limit is, and can then make a device that lacks it
 * sort a reply above the message it answers.
 */
function clockOf(log: ChatLog): number {
  let high = 0
  log.entries.forEach((entry, i) => {
    if (entry.lamport <= (i + 1) * MAX_LAMPORT_LEAD) high = Math.max(high, entry.lamport)
  })
  return high
}

/**
 * Signs and appends a message by `signer`, one Lamport time past `clockOf` the log and never past
 * the largest safe integer, so every peer takes it.
 */
export async function appendMessage(
  log: ChatLog,
  signer: Signer,
  text: string,
  at: number,
): Promise<{ log: ChatLog; entry: LogEntry }> {
  const seq = (summarize(log)[signer.id] ?? 0) + 1
  const lamport = Math.min(clockOf(log) + 1, Number.MAX_SAFE_INTEGER)
  const unsigned = { author: signer.id, seq, lamport, at, text }
  const sig = base32Encode(await signer.sign(typedBytes(log.id, unsigned)))
  const entry: LogEntry = { ...unsigned, sig }
  return { log: { ...log, entries: [...log.entries, entry].sort(compare) }, entry }
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Shape check for an entry that arrived over the wire. Signatures are checked separately. */
export function isLogEntry(value: unknown): value is LogEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry['author'] === 'string' &&
    isCount(entry['seq']) &&
    (entry['seq'] as number) >= 1 &&
    isCount(entry['lamport']) &&
    isCount(entry['at']) &&
    typeof entry['text'] === 'string' &&
    (entry['text'] as string).length <= MAX_TEXT_LENGTH &&
    typeof entry['sig'] === 'string'
  )
}

/**
 * Whether `entry` is its author's, in `log`: signed over `typedBytes`, as entries are signed now,
 * or over `untypedBytes`, as they were up to 0.8.3.
 */
export async function verifyEntry(crypto: Crypto, log: string, entry: LogEntry): Promise<boolean> {
  const sig = base32DecodeExact(entry.sig)
  if (!sig.ok) return false
  return (
    (await crypto.verify(entry.author, sig.value, typedBytes(log, entry))) ||
    crypto.verify(entry.author, sig.value, untypedBytes(log, entry))
  )
}

/**
 * Adds entries that verify, are by one of `authors` (or that `authors` takes), and aren't
 * already held. A second, different entry for a seq already held is dropped: first seen wins.
 */
export async function mergeEntries(
  crypto: Crypto,
  log: ChatLog,
  incoming: readonly LogEntry[],
  authors: ReadonlySet<PeerId> | ((entry: LogEntry) => boolean),
): Promise<ChatLog> {
  const takes =
    typeof authors === 'function' ? authors : (entry: LogEntry) => authors.has(entry.author)
  const held = new Set(log.entries.map(entryKey))
  const added: LogEntry[] = []
  for (const entry of incoming) {
    const key = entryKey(entry)
    if (held.has(key) || !takes(entry) || entry.lamport > Number.MAX_SAFE_INTEGER) continue
    if (!(await verifyEntry(crypto, log.id, entry))) continue
    held.add(key)
    added.push(entry)
  }
  if (added.length === 0) return log
  return { ...log, entries: [...log.entries, ...added].sort(compare) }
}

/**
 * How far a chat has been read: the newest entry the person had in front of them, by the chat's
 * order (Lamport time, author, sequence). Every entry sorting after it is unread. Your devices
 * pass marks to each other, and the later one wins, so a message read on one is read on all.
 */
export interface ReadMark {
  readonly lamport: number
  readonly author: PeerId
  readonly seq: number
}

export const markOf = (entry: Pick<LogEntry, 'lamport' | 'author' | 'seq'>): ReadMark => ({
  lamport: entry.lamport,
  author: entry.author,
  seq: entry.seq,
})

/** Orders marks (and entries) as the chat does. */
export const compareMarks = (a: ReadMark, b: ReadMark): number =>
  a.lamport - b.lamport || (a.author < b.author ? -1 : a.author > b.author ? 1 : a.seq - b.seq)

export function isReadMark(value: unknown): value is ReadMark {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { lamport, author, seq } = value as Record<string, unknown>
  return (
    typeof lamport === 'number' &&
    Number.isSafeInteger(lamport) &&
    lamport >= 0 &&
    typeof author === 'string' &&
    author.length > 0 &&
    author.length <= 128 &&
    typeof seq === 'number' &&
    Number.isSafeInteger(seq) &&
    seq >= 1
  )
}

/** The later of two marks, either of which may be missing. */
export function laterMark(a: ReadMark | undefined, b: ReadMark | undefined): ReadMark | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return compareMarks(a, b) >= 0 ? a : b
}

/** The newest entry of `log` as a mark: where a chat open in front of you is read to. */
export function newestMark(log: ChatLog): ReadMark | undefined {
  const last = log.entries.at(-1)
  return last === undefined ? undefined : markOf(last)
}

/** How many entries of `log` that aren't `mine` sort after `mark`: all of them without one. */
export function unreadAfter(
  log: ChatLog,
  mark: ReadMark | undefined,
  mine: (author: PeerId) => boolean,
): number {
  let count = 0
  for (const entry of log.entries)
    if (!mine(entry.author) && (mark === undefined || compareMarks(entry, mark) > 0)) count += 1
  return count
}

/** A summary from elsewhere: authors with whole numbers of 0 or more, the rest left out. */
export function readLogSummary(value: unknown): LogSummary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<PeerId, number> = {}
  for (const [author, seq] of Object.entries(value))
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) out[author] = seq
  return out
}

/** Splits entries into `log-entries` batches whose entries total at most `maxBytes`. */
export function batchEntries(
  entries: readonly LogEntry[],
  maxBytes: number,
): readonly (readonly LogEntry[])[] {
  const batches: LogEntry[][] = []
  let batch: LogEntry[] = []
  let size = 0
  for (const entry of entries) {
    const bytes = canonicalBytes({ ...entry }).length
    if (batch.length > 0 && size + bytes > maxBytes) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(entry)
    size += bytes
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}
