// A space card (ADR-0067, Your own devices): a group as it reaches your other devices in
// `mail:sync`. `{ space, gen, secret, chain, tombs, logs, books }`: the newest secret, the chain
// this device passes on and every tomb it holds, with the owner's device log and then the members'
// logs and books as they fit. It's sent while your identity is live in the group; every card
// carries the tombs, so none brings back a group you left.
//
// A card comes from your own device, which the `mail:sync` letter already proves. What it carries
// still counts only by its own signatures and the chain's `check`, as in `mail:space`.
import type { DeviceLog } from '../devices/device-log.ts'
import { isDeviceLog } from '../devices/device-log.ts'
import { base32Encode } from '../encoding/bytes.ts'
import { canonicalBytes, type Json } from '../encoding/canonical.ts'
import type { Crypto } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import { emptySpace, heldChain, spaceView } from './space.ts'
import { isSpaceId, MAX_SPACE_ENTRIES } from './space-entry.ts'
import {
  absorbSpaceParts,
  bookJson,
  MAX_BODY_TOMBS,
  MAX_SPACE_LOGS,
  readSpaceBooks,
  readSpaceSecret,
  type SpaceBook,
  type SpaceHeld,
  type SpaceParts,
  spaceOwnerOf,
} from './space-mail.ts'

/** The most a card holds, beside the rest of a `mail:sync` letter. */
export const SPACE_CARD_BYTES = 30_000

const CARD_FIELDS = ['space', 'gen', 'secret', 'chain', 'tombs', 'logs', 'books']

const sizeOf = (value: unknown) => canonicalBytes(value as Json).length

/**
 * The card for what this device holds, while `identity` is live in it, or undefined: not live, no
 * secret held, or the secret, chain, tombs and owner's log don't fit in `bytes`.
 */
export async function spaceCard(
  crypto: Crypto,
  held: SpaceHeld,
  identity: PeerId,
  bytes: number = SPACE_CARD_BYTES,
): Promise<Json | undefined> {
  const view = await spaceView(crypto, held.space, held.logs)
  if (!view.members.has(identity)) return undefined
  const gen = Math.max(-1, ...held.secrets.keys())
  const secret = held.secrets.get(gen)
  const owner = held.logs.get(held.space.owner)
  if (secret === undefined || owner === undefined) return undefined
  const card = {
    space: held.space.space,
    gen,
    secret: base32Encode(secret),
    chain: [...(await heldChain(crypto, held.space, held.logs))],
    tombs: [...held.space.tombs],
    logs: [owner] as DeviceLog[],
    books: {} as Record<PeerId, Json>,
  }
  let used = sizeOf(card)
  if (used > bytes) return undefined
  const others = [...held.logs.keys()]
    .filter((id) => id !== held.space.owner)
    .sort((a, b) => Number(b === identity) - Number(a === identity) || (a < b ? -1 : 1))
  for (const id of others) {
    const log = held.logs.get(id) as DeviceLog
    const extra = sizeOf(log) + 1
    if (used + extra > bytes) continue
    card.logs.push(log)
    used += extra
  }
  for (const [id, book] of held.books) {
    if (!view.members.has(id)) continue
    const value = bookJson(book as SpaceBook)
    const extra = sizeOf(value) + id.length + 4
    if (used + extra > bytes) continue
    card.books[id] = value
    used += extra
  }
  return card as unknown as Json
}

/** A card's parts: undefined unless it's in the one shape `spaceCard` writes. */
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
  return { space, chain, tombs, logs, books, secret: read }
}

/**
 * Takes a card from one of your own devices into what this device holds of that group. With
 * nothing held, it's kept only when it shows `identity` live. Undefined when nothing is held and
 * nothing was taken; what was held, unchanged, when the card doesn't hold.
 */
export async function takeSpaceCard(
  crypto: Crypto,
  held: SpaceHeld | undefined,
  card: unknown,
  identity: PeerId,
  now: number,
): Promise<SpaceHeld | undefined> {
  const parts = readCard(card)
  if (parts === undefined) return held
  if (held !== undefined && held.space.space !== parts.space) return held
  let start = held
  if (start === undefined) {
    const owner = await spaceOwnerOf(crypto, parts.space, parts.chain)
    if (owner === undefined) return undefined
    start = {
      space: emptySpace(parts.space, owner),
      logs: new Map(),
      books: new Map(),
      secrets: new Map(),
    }
  }
  const result = await absorbSpaceParts(crypto, start, [{ parts }], now)
  if (held === undefined && !result.view.members.has(identity)) return undefined
  return result.held
}
