// What a group's state looks like on the wire (ADR-0067): the summary a member device says of what
// it holds, the books it passes on, and the parts of a `space-state` room message. Shape checks
// only, and nothing here imports the envelope, so the envelope can check space bodies with them.
// Each item inside still counts only by its own signature, where it's taken (space-mail.ts).
import { type DeviceLog, isDeviceLog } from '../devices/device-log.ts'
import { base32DecodeExact } from '../encoding/bytes.ts'
import { isPeerId, type PeerId } from '../identity/identity.ts'
import { isSpaceId, MAX_SPACE_ENTRIES, MAX_TOMB_DEVICES } from './space-entry.ts'

/** Device logs, and books, one body or one device holds for a space. */
export const MAX_SPACE_LOGS = 64
/** Sealing keys one member's book holds, one per device. */
export const MAX_BOOK_KEYS: number = MAX_TOMB_DEVICES
/** Tombs one body carries. */
export const MAX_BODY_TOMBS = 2000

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

/** What a device holds, as `mail:space` and `space-summary` say it. */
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

/** Books as they arrive: per member, their keys and statement, each still unchecked. */
export type SpaceBooksIn = ReadonlyMap<
  PeerId,
  { readonly keys: readonly unknown[]; readonly lighthouses?: unknown }
>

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

export function readSpaceBooks(value: unknown): SpaceBooksIn | undefined {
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

/** The fields `mail:space` and `space-state` share; `space-state` holds exactly these. */
export const SPACE_STATE_FIELDS: readonly string[] = [
  'space',
  'summary',
  'chain',
  'tombs',
  'logs',
  'books',
]

/** A `space-state` body's parts, without its `type`, each item still unchecked. */
export interface SpaceStateParts {
  readonly space: string
  readonly summary: SpaceSummary
  readonly chain: readonly unknown[]
  readonly tombs: readonly unknown[]
  readonly logs: readonly DeviceLog[]
  readonly books: SpaceBooksIn
}

/**
 * A `space-state` room body without its `type`: exactly the fields `mail:space` has besides
 * `secret` and `pad`, each as `planSpaceMail` writes it. Undefined otherwise.
 */
export function readSpaceState(value: unknown): SpaceStateParts | undefined {
  if (!isRecord(value) || !hasOnly(value, [...SPACE_STATE_FIELDS])) return undefined
  const { space, chain, tombs, logs } = value
  if (!isSpaceId(space)) return undefined
  const summary = readSpaceSummary(value['summary'])
  if (summary === undefined) return undefined
  if (!Array.isArray(chain) || chain.length > MAX_SPACE_ENTRIES) return undefined
  if (!Array.isArray(tombs) || tombs.length > MAX_BODY_TOMBS) return undefined
  if (!Array.isArray(logs) || logs.length > MAX_SPACE_LOGS || !logs.every(isDeviceLog))
    return undefined
  const books = readSpaceBooks(value['books'])
  if (books === undefined) return undefined
  return { space, summary, chain, tombs, logs, books }
}
