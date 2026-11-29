// Space cards (ADR-0067, Your own devices): a group as it reaches your other devices in
// `mail:sync`. Each card is `{ space, gen, secret, chain, tombs, logs, books }`. A group too big
// for one card goes as pages, each in that shape: the first holds the newest secret and the
// owner's device log, then the chain this device passes on, in order, the tombs that decide
// something, and members' logs and books, as many as fit a page. Cards are sent while your
// identity is live in the group (or would be, as the best head held says while it waits after a
// recovery); every card carries the tombs, so none brings back a group you left.
//
// A card comes from your own device, which the `mail:sync` letter already proves. What it carries
// still counts only by its own signatures and the chain's `check`, as in `mail:space`. With
// nothing held, cards are kept until together they show your identity in.
import { type DeviceLog, isDeviceLog } from '../devices/device-log.ts'
import { base32Encode } from '../encoding/bytes.ts'
import { canonicalBytes, type Json } from '../encoding/canonical.ts'
import type { Crypto } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import { decidingTombs, emptySpace, heldChain, heldView } from './space.ts'
import { isSpaceId, MAX_SPACE_ENTRIES } from './space-entry.ts'
import {
  absorbSpaceParts,
  bookJson,
  MAX_WELCOME_PAGES,
  plainDeviceLog,
  readSpaceSecret,
  type SpaceHeld,
  type SpaceParts,
  spaceOwnerOf,
} from './space-mail.ts'
import { MAX_BODY_TOMBS, MAX_SPACE_LOGS, readSpaceBooks } from './space-summary.ts'

/** The most one card holds, beside the rest of a `mail:sync` letter. */
export const SPACE_CARD_BYTES = 30_000

const CARD_FIELDS = ['space', 'gen', 'secret', 'chain', 'tombs', 'logs', 'books']

const sizeOf = (value: unknown) => canonicalBytes(value as Json).length

interface Page {
  space: string
  gen: number
  secret: string
  chain: Json[]
  tombs: Json[]
  logs: Json[]
  books: Record<PeerId, Json>
}

/**
 * The cards for what this device holds, while `identity` is in it: one, or pages of at most
 * `bytes` each. None when it isn't in, holds no secret or no owner's log, or the first page can't
 * hold the secret and that log.
 */
export async function spaceCards(
  crypto: Crypto,
  held: SpaceHeld,
  identity: PeerId,
  bytes: number = SPACE_CARD_BYTES,
): Promise<Json[]> {
  const view = await heldView(crypto, held.space, held.logs)
  if (!view.members.has(identity)) return []
  const gen = Math.max(-1, ...held.secrets.keys())
  const secret = held.secrets.get(gen)
  const owner = held.logs.get(held.space.owner)
  if (secret === undefined || owner === undefined) return []
  const blank = (): Page => ({
    space: held.space.space,
    gen,
    secret: base32Encode(secret),
    chain: [],
    tombs: [],
    logs: [],
    books: {},
  })
  const pages: Page[] = [blank()]
  let used = sizeOf(pages[0])
  const put = (part: 'chain' | 'tombs' | 'logs' | 'book', value: Json, id?: PeerId) => {
    const extra = sizeOf(value) + 1 + (id === undefined ? 0 : id.length + 3)
    if (used + extra > bytes) {
      const page = blank()
      const empty = sizeOf(page)
      if (empty + extra > bytes) return false
      pages.push(page)
      used = empty
    }
    const page = pages.at(-1) as Page
    if (part === 'book') page.books[id as PeerId] = value
    else page[part].push(value)
    used += extra
    return true
  }
  if (!put('logs', owner as unknown as Json) || pages.length > 1) return []
  for (const entry of await heldChain(crypto, held.space, held.logs))
    put('chain', entry as unknown as Json)
  for (const tomb of await decidingTombs(crypto, held.space, held.logs))
    put('tombs', tomb as unknown as Json)
  const others = [...held.logs.keys()]
    .filter((id) => id !== held.space.owner)
    .sort((a, b) => Number(b === identity) - Number(a === identity) || (a < b ? -1 : 1))
  for (const id of others) put('logs', held.logs.get(id) as unknown as Json)
  for (const [id, book] of held.books) if (view.members.has(id)) put('book', bookJson(book), id)
  return pages as unknown as Json[]
}

/** A card's parts: undefined unless it's in the one shape `spaceCards` writes. */
function readCard(value: unknown): SpaceParts | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const fields = value as Record<string, unknown>
  const keys = Object.keys(fields)
  if (keys.length !== CARD_FIELDS.length || !CARD_FIELDS.every((key) => Object.hasOwn(fields, key)))
    return undefined
  const { space, gen, secret, chain, tombs, logs } = fields
  if (!isSpaceId(space)) return undefined
  const read = readSpaceSecret({ gen, secret })
  if (read === undefined || read === 'malformed') return undefined
  if (!Array.isArray(chain) || chain.length > MAX_SPACE_ENTRIES) return undefined
  if (!Array.isArray(tombs) || tombs.length > MAX_BODY_TOMBS) return undefined
  if (!Array.isArray(logs) || logs.length > MAX_SPACE_LOGS || !logs.every(isDeviceLog))
    return undefined
  const books = readSpaceBooks(fields['books'])
  if (books === undefined) return undefined
  return {
    space,
    chain,
    tombs,
    logs: (logs as DeviceLog[]).map(plainDeviceLog),
    books,
    secret: read,
  }
}

/** What taking cards did: what's held now, and cards to take again beside later ones. */
export interface SpaceCardsTaken {
  readonly held: SpaceHeld | undefined
  /** With nothing held: cards for a group that don't show `identity` in yet. */
  readonly left: readonly unknown[]
}

/**
 * Takes cards from your own devices for one group into what this device holds of it. With
 * nothing held, they're kept only when together they show `identity` in; until then they're
 * left. Cards for another group than the one held, or that don't hold, change nothing.
 */
export async function takeSpaceCards(
  crypto: Crypto,
  held: SpaceHeld | undefined,
  cards: readonly unknown[],
  identity: PeerId,
  now: number,
): Promise<SpaceCardsTaken> {
  const read = cards
    .map((card) => ({ card, parts: readCard(card) }))
    .filter((item): item is { card: unknown; parts: SpaceParts } => item.parts !== undefined)
  let start = held
  if (start === undefined)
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
  const keep = (list: typeof read) => list.map(({ card }) => card).slice(-MAX_WELCOME_PAGES)
  if (start === undefined) return { held, left: held === undefined ? keep(read) : [] }
  const space = start.space.space
  const mine = read.filter(({ parts }) => parts.space === space)
  const result = await absorbSpaceParts(
    crypto,
    start,
    mine.map(({ parts }) => ({ parts })),
    now,
  )
  if (held === undefined && !result.view.members.has(identity))
    return { held: undefined, left: keep(mine) }
  return { held: result.held, left: [] }
}
