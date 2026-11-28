// Friend cards: what another of your devices needs to talk to a friend you made on this one. The
// shared log says a friendship exists; its pair secret never goes in an entry, since entries are
// kept for good and handed to every device linked later. A card goes beside the log instead, in
// a `mail:sync` letter sealed only to your devices on the list, to a device that said it lacks
// that friendship (0062).
//
// A card holds the friend record as a link bundle carries it (with the pair secret and any
// replacement under way), the friend's device log and their sealing keys and Lighthouses. It's
// taken only for the friendship the shared log shows for that friend, by a device that holds no
// friendship with them yet. A device that already holds one is moved by replacement rounds,
// whose copies already reach your devices, never by a card.
import {
  type Crypto,
  type DeviceLog,
  deviceState,
  isDeviceLog,
  isIncarnation,
  isLighthouseAddress,
  type Json,
  type PeerId,
  type SharedView,
  verifyDeviceLog,
  verifySealingKey,
} from '@pigeon/core'
import {
  type FriendRecord,
  type MailBook,
  readFriend,
  type SecretKnows,
  secretFlags,
} from './stored.ts'

/** A card as read: every part checked. */
export interface FriendCard {
  /** Always with `inc` and `secret`. */
  readonly record: FriendRecord & { readonly inc: string; readonly secret: string }
  readonly log: DeviceLog
  readonly book: MailBook
}

/** Cards kept for a friendship this device can't show yet, at most. */
export const MAX_WAITING_CARDS = 200

/** What a card says of a friend record: what's the friendship's, not what this device decided. */
export function cardOf(record: FriendRecord, log: DeviceLog, book: MailBook | undefined): Json {
  const { id, handle, addedAt, inc, petname, mutedUntil, secret, sealed, replacing, prior, knows } =
    record
  return {
    record: {
      id,
      handle,
      addedAt,
      ...(inc === undefined ? {} : { inc }),
      ...(petname === undefined ? {} : { petname }),
      ...(mutedUntil === undefined ? {} : { mutedUntil }),
      ...(secret === undefined ? {} : { secret }),
      // `renew` and `begun` are this device's own business: what it must propose.
      ...secretFlags({ sealed, replacing, prior }),
      // What the devices it came through had heard of, while it's still that secret.
      ...(knows === undefined || knows.secret !== secret
        ? {}
        : { knows: { secret: knows.secret, removed: [...knows.removed] } }),
    },
    log,
    ...(book === undefined ? {} : { book }),
  } as unknown as Json
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A card from another of your devices, read with the link bundle's rules: undefined unless it
 * names a friendship and its secret, for someone other than `self`, with that friend's own device
 * log. Of the sealing keys, only those signed by a device on that log are kept.
 */
export async function readCard(
  crypto: Crypto,
  self: PeerId,
  value: unknown,
): Promise<FriendCard | undefined> {
  if (!isObject(value)) return undefined
  const record = readFriend(value['record'])
  const log = value['log']
  if (record === undefined || record.id === self) return undefined
  const { inc, secret } = record
  if (!isIncarnation(inc) || secret === undefined) return undefined
  if (!isDeviceLog(log) || log.identity !== record.id || !(await verifyDeviceLog(crypto, log)))
    return undefined
  const theirs = deviceState(log).active
  const book = isObject(value['book']) ? value['book'] : {}
  const keys: Record<PeerId, MailBook['keys'][PeerId]> = {}
  if (isObject(book['keys']))
    for (const [device, key] of Object.entries(book['keys']))
      if (
        theirs.has(device) &&
        isObject(key) &&
        key['device'] === device &&
        (await verifySealingKey(crypto, key as unknown as MailBook['keys'][PeerId]))
      )
        keys[device] = key as unknown as MailBook['keys'][PeerId]
  const lighthouses = Array.isArray(book['lighthouses'])
    ? book['lighthouses'].filter(isLighthouseAddress)
    : []
  // Taken as this device's own decisions, never another's.
  const { renew: _renew, begun: _begun, ...kept } = record
  return { record: { ...kept, inc, secret }, log, book: { keys, lighthouses } }
}

/**
 * What to do with a card: `take` it when the log shows that friendship for that friend and this
 * device holds none with them; `wait` while the log doesn't show it yet (its add may be in a
 * later letter) or this device holds another friendship with them that may yet end; `drop` it
 * when that friendship ended, or this device already holds it.
 */
export function fateOf(
  card: FriendCard,
  view: SharedView,
  held: (friend: PeerId) => string | undefined,
): 'take' | 'wait' | 'drop' {
  const { id, inc } = card.record
  if (view.ended.has(inc)) return 'drop'
  const mine = held(id)
  if (mine === inc) return 'drop'
  if (mine !== undefined) return 'wait'
  return view.shown.get(id)?.inc === inc ? 'take' : 'wait'
}

/**
 * The removals known along the way a card's secret came, once taken from a letter whose device
 * log names `heard` as removed: the letter was sealed to its sender's list, so a device it didn't
 * know was removed may have been sealed the secret too. Only what every device on the way had
 * heard of counts.
 */
export function knowsOnTake(record: FriendRecord, heard: Iterable<PeerId>): SecretKnows {
  const now = new Set(heard)
  const before =
    record.knows !== undefined && record.knows.secret === record.secret
      ? record.knows.removed
      : [...now]
  return {
    secret: record.secret as string,
    removed: before.filter((device) => now.has(device)).sort(),
  }
}

/**
 * Whether the device that writes your list replaces a secret it takes from a card: when it knows
 * of a removal some device the secret passed through hadn't heard of, so that device may have
 * sealed it to the removed one.
 */
export function renewsOnTake(knows: SecretKnows, removed: Iterable<PeerId>): boolean {
  const heard = new Set(knows.removed)
  for (const device of removed) if (!heard.has(device)) return true
  return false
}

/** What this device keeps about another of yours, to decide which cards to mail it. */
export interface CardPeer {
  /** The friendships it last said it holds, or undefined while it hasn't said. */
  readonly holds: ReadonlySet<string> | undefined
  /** Cards already carried to it since. */
  readonly carried: ReadonlySet<string>
}

/**
 * The friendships whose cards are due, in order: those this device can send (`ours`) that some
 * device has said it lacks and wasn't carried. A device that hasn't said what it holds is sent
 * none, so a first letter says what each holds before any card goes.
 */
export function dueCards(ours: Iterable<string>, peers: Iterable<CardPeer>): readonly string[] {
  const list = [...peers]
  return [...ours]
    .filter((inc) =>
      list.some(
        (peer) => peer.holds !== undefined && !peer.holds.has(inc) && !peer.carried.has(inc),
      ),
    )
    .sort()
}
