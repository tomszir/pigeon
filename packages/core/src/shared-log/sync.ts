// How your devices pass each other the shared log: a `mail:sync` letter in the self mailbox, and
// `sync-summary` and `sync-entries` in the self room.
//
// A letter carries the sender's device log, its summary and the entries its recipients aren't
// known to hold. Whoever opens it merges the device log first, then takes the rest only if the
// sender is on the list that results, so a removal reaches a device before anything from the
// removed device does. Each entry is read on its own: one that doesn't hold, or of a kind this
// Pigeon can't read, never stops the rest.
//
// A letter also says which friendships the sender holds a pair secret for (`holds`), and carries
// cards for friendships a recipient said it lacks: what a device needs to talk to that friend,
// sealed only to your devices, never put in an entry. The app reads each card on its own.
//
// It also says how far the sender holds and has read each chat (`chats`), and carries chat
// history pages (`pages`) a recipient lacks, so your devices hold the same chats, read alike.
import { type DeviceLog, deviceState, isDeviceLog } from '../devices/device-log.ts'
import type { Json } from '../encoding/canonical.ts'
import type { PeerId } from '../identity/identity.ts'
import { isIncarnation, type SharedEntry } from './entry.ts'
import { readSharedSummary, type SharedSummary } from './log.ts'

/** The kind of mail your devices sync the log in. */
export const SYNC_MAIL_KIND = 'sync'

/** Entries in one letter or one `sync-entries` message. */
export const MAX_SYNC_ENTRIES = 200

/** Friendships one letter says it holds. */
export const MAX_SYNC_HOLDS = 2000

/** Friend cards in one letter. */
export const MAX_SYNC_CARDS = 50

/** Chats one letter says how far it holds and has read. */
export const MAX_SYNC_CHATS = 500

/** History pages in one letter, one chat's entries each. */
export const MAX_SYNC_PAGES = 50

/** A `mail:sync` letter's body. */
export interface SyncBody {
  readonly log: DeviceLog
  readonly summary: SharedSummary
  /** Unchecked: each is checked where it's taken. */
  readonly entries: readonly unknown[]
  /**
   * The incarnations the sender holds a pair secret for, or undefined from a Pigeon that doesn't
   * say: it's sent no cards.
   */
  readonly holds: ReadonlySet<string> | undefined
  /** Unchecked friend cards: each is read where it's taken. */
  readonly cards: readonly unknown[]
  /** Per incarnation, unchecked: how far the sender holds and has read that chat. */
  readonly chats: ReadonlyMap<string, unknown>
  /** Unchecked history pages: each is read where it's taken. */
  readonly pages: readonly unknown[]
}

export const syncBody = (body: {
  readonly log: DeviceLog
  readonly summary: SharedSummary
  readonly entries: readonly SharedEntry[]
  readonly holds: readonly string[]
  readonly cards: readonly Json[]
  readonly chats?: Readonly<Record<string, Json>>
  readonly pages?: readonly Json[]
}): Json =>
  ({
    log: body.log,
    summary: body.summary,
    entries: body.entries,
    holds: [...body.holds].sort(),
    cards: body.cards,
    chats: body.chats ?? {},
    pages: body.pages ?? [],
  }) as unknown as Json

/** What a letter says it holds: incarnation ids in their one spelling, the rest left out. */
function readHolds(value: unknown): ReadonlySet<string> | undefined {
  if (!Array.isArray(value)) return undefined
  return new Set(value.slice(0, MAX_SYNC_HOLDS).filter(isIncarnation))
}

/**
 * Reads a `mail:sync` body for `identity`: undefined unless it holds a device log of that
 * identity. A summary that doesn't hold reads as empty; entries and cards are left to be checked
 * one by one.
 */
export function readSyncBody(identity: PeerId, body: unknown): SyncBody | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const fields = body as Record<string, unknown>
  const log = fields['log']
  if (!isDeviceLog(log) || log.identity !== identity) return undefined
  const entries = Array.isArray(fields['entries'])
    ? fields['entries'].slice(0, MAX_SYNC_ENTRIES)
    : []
  const cards = Array.isArray(fields['cards']) ? fields['cards'].slice(0, MAX_SYNC_CARDS) : []
  const said = fields['chats']
  const chats = new Map<string, unknown>(
    typeof said === 'object' && said !== null && !Array.isArray(said)
      ? Object.entries(said)
          .filter(([inc]) => isIncarnation(inc))
          .slice(0, MAX_SYNC_CHATS)
      : [],
  )
  const pages = Array.isArray(fields['pages']) ? fields['pages'].slice(0, MAX_SYNC_PAGES) : []
  return {
    log,
    summary: readSharedSummary(fields['summary']),
    entries,
    holds: readHolds(fields['holds']),
    cards,
    chats,
    pages,
  }
}

/**
 * Whether what `from` sent counts, read against your device log as merged with whatever it
 * carried: only from another device on the list. A removed device's letters count for nothing on
 * a device that knows of the removal, whatever they say.
 */
export const syncCounts = (log: DeviceLog, from: PeerId, self: PeerId): boolean =>
  from !== self && deviceState(log).active.has(from)
