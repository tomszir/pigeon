// Chats kept in step on your devices by mail (0062, chat history by page). Live, your devices
// already catch each other up in the pair room; this is for devices that are never online
// together.
//
// - Each `mail:sync` letter says, per chat the sender holds, how far it holds it (a summary) and
//   how far it has been read (a read mark). The later read mark wins on every device, so a message
//   read on one is read on all.
// - A device sends another the entries of a chat it lacks, out of that chat's most recent
//   `HISTORY_DEPTH`, oldest first, as pages. "Lacks" is above both what that device last said it
//   holds and what was already carried to it, per author. Older history still catches up live.
// - A page names its friendship and is taken only into the chat of that friendship.
import {
  type ChatLog,
  canonicalBytes,
  isLogEntry,
  isReadMark,
  type Json,
  type LogEntry,
  type LogSummary,
  type PeerId,
  type ReadMark,
  readLogSummary,
  summarize,
} from '@pigeon/core'

/** How many of a chat's most recent entries go by mail. */
export const HISTORY_DEPTH = 200

/** Entries in one page at most. */
export const MAX_PAGE_ENTRIES = 50

/** The most a letter's chat states take, so they leave room for the rest. */
export const CHAT_STATES_BYTES = 12_000

/** A chat this device holds. */
export interface HeldChat {
  readonly inc: string
  readonly log: ChatLog
  readonly read?: ReadMark | undefined
}

/** What a device said of one chat. */
export interface ChatState {
  readonly summary: LogSummary
  readonly read?: ReadMark | undefined
}

/** What this device keeps about one chat on another device of yours. */
export interface ChatPeer {
  /** What it last said it holds. */
  readonly summary: LogSummary
  /** The highest entry per author already carried to it in pages. */
  readonly carried: LogSummary
  /**
   * It has said what it holds of this chat since pages began going to it. Until then a page may
   * have been dropped there (it didn't hold the friendship yet), so its first word starts over.
   */
  readonly heard?: boolean | undefined
}

export const readChatState = (value: unknown): ChatState | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const fields = value as Record<string, unknown>
  const read = fields['read']
  return {
    summary: readLogSummary(fields['summary']),
    ...(isReadMark(read) ? { read } : {}),
  }
}

/** When the newest entry was written, by its author's clock: Lamport times don't compare across chats. */
const newestAt = (chat: HeldChat) => chat.log.entries.at(-1)?.at ?? 0

/** The most active chats first: the order states and pages go in. */
export const byActivity = (chats: readonly HeldChat[]): readonly HeldChat[] =>
  [...chats].sort((a, b) => newestAt(b) - newestAt(a) || (a.inc < b.inc ? -1 : 1))

/** This device's state of each chat, the most active first, within `CHAT_STATES_BYTES`. */
export function chatStates(chats: readonly HeldChat[]): Record<string, Json> {
  const out: Record<string, Json> = {}
  let size = 2
  for (const chat of byActivity(chats)) {
    const state = {
      summary: summarize(chat.log),
      ...(chat.read === undefined ? {} : { read: { ...chat.read } }),
    } as unknown as Json
    const bytes = JSON.stringify(state).length + chat.inc.length + 4
    if (size + bytes > CHAT_STATES_BYTES) break
    out[chat.inc] = state
    size += bytes
  }
  return out
}

/** One spelling of a set of states, to tell whether anything changed since a device was told. */
export const statesKey = (states: Readonly<Record<string, Json>>): string =>
  JSON.stringify(
    Object.keys(states)
      .sort()
      .map((inc) => [inc, states[inc]]),
  )

const above = (entry: LogEntry, ...summaries: readonly LogSummary[]) =>
  summaries.every((summary) => entry.seq > (summary[entry.author] ?? 0))

/** The entries of `chat` that `peer` lacks, oldest first, out of its most recent ones. */
export function lacking(chat: HeldChat, peer: ChatPeer | undefined): readonly LogEntry[] {
  const recent = chat.log.entries.slice(-HISTORY_DEPTH)
  return recent.filter(
    (entry) =>
      entry.lamport <= Number.MAX_SAFE_INTEGER &&
      (peer === undefined || above(entry, peer.summary, peer.carried)),
  )
}

export interface Page {
  readonly inc: string
  readonly entries: readonly LogEntry[]
}

/**
 * The pages due to `peers` (each with the chats it said it holds), within `bytes`: each chat's entries
 * that any of them lacks, the most active chats first, oldest first within a chat. `more` says
 * something was left for a later letter.
 */
export function planPages(
  chats: readonly HeldChat[],
  peers: readonly {
    readonly holds: ReadonlySet<string> | undefined
    readonly chat: (inc: string) => ChatPeer | undefined
  }[],
  bytes: number,
  maxPages: number,
): { readonly pages: readonly Page[]; readonly more: boolean } {
  const pages: Page[] = []
  let size = 0
  let more = false
  for (const chat of byActivity(chats)) {
    const wanted = new Map<string, LogEntry>()
    for (const peer of peers) {
      // A device that hasn't said what it holds is sent every chat, as it may hold any.
      if (peer.holds !== undefined && !peer.holds.has(chat.inc)) continue
      for (const entry of lacking(chat, peer.chat(chat.inc)))
        wanted.set(`${entry.author}/${entry.seq}`, entry)
    }
    if (wanted.size === 0) continue
    const ordered = chat.log.entries.filter((entry) => wanted.has(`${entry.author}/${entry.seq}`))
    // Pages cut by size as well as count, oldest first: a chat whose next page doesn't fit what's
    // left waits for the next letter, and the chats after it still go.
    let entries: LogEntry[] = []
    let pageBytes = canonicalBytes({ inc: chat.inc, entries: [] } as unknown as Json).length + 1
    const close = () => {
      pages.push({ inc: chat.inc, entries })
      size += pageBytes
      entries = []
      pageBytes = canonicalBytes({ inc: chat.inc, entries: [] } as unknown as Json).length + 1
    }
    for (const entry of ordered) {
      if (pages.length >= maxPages) return { pages, more: true }
      const entryBytes = canonicalBytes({ ...entry } as unknown as Json).length + 1
      if (size + pageBytes + entryBytes > bytes) {
        more = true
        break
      }
      entries.push({ ...entry })
      pageBytes += entryBytes
      if (entries.length === MAX_PAGE_ENTRIES) close()
    }
    if (entries.length > 0) {
      if (pages.length >= maxPages) return { pages, more: true }
      close()
    }
  }
  return { pages, more }
}

/** What `peer` holds of a chat once `page` was carried to it: the highest per author raised. */
export function carriedWith(peer: ChatPeer | undefined, page: Page): ChatPeer {
  const carried: Record<PeerId, number> = { ...(peer?.carried ?? {}) }
  for (const entry of page.entries)
    carried[entry.author] = Math.max(carried[entry.author] ?? 0, entry.seq)
  return { ...peer, summary: peer?.summary ?? {}, carried }
}

/** A page from another of your devices, read: its friendship and the entries that look like ones. */
export function readPage(value: unknown): Page | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { inc, entries } = value as Record<string, unknown>
  if (typeof inc !== 'string' || !Array.isArray(entries)) return undefined
  return { inc, entries: entries.slice(0, MAX_PAGE_ENTRIES).filter(isLogEntry) }
}
