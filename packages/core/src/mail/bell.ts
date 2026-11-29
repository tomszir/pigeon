// Bells (ADR-0068): a small `mail:bell` letter a put carries beside a letter or an invite
// request, which a Lighthouse relays unopened as a Web Push. A closed device's service worker
// opens it to say who wrote. It never opens the letter it rings for, and never touches Olm
// state. A bell is always HPKE (`v: 2`), whose commitment names its kind, sealed to at most the
// first 8 of the blob's devices.
//
// What the worker decides on a push, in order (ADR-0068, What the worker does):
//
// | #   | The push                                                                      | Shows                      | Junk |
// | --- | ----------------------------------------------------------------------------- | -------------------------- | ---- |
// | 1   | not a `v: 2` blob, or its commitment names a kind other than `mail:bell`        | plain, nothing else opened | yes  |
// | 2   | no wrap opens with this device's sealing key                                  | plain                      | yes  |
// | 3   | the signature doesn't hold for `from`, `to` isn't this identity, or the body   | plain                      | yes  |
// |     | or date is off its one shape                                                  |                            |      |
// |     | a repeat: the same `from` and rung id as a bell already shown                  | as below, marked `repeat`  | no   |
// | 4   | an `invite`                                                                   | plain, tagged by the asker | no   |
// |     | dated more than two days from now                                             | plain                      | no   |
// |     | a `letter` whose space isn't in the table, or whose `from` isn't on its list   | plain                      | no   |
// |     | Show Names off                                                                | plain                      | no   |
// |     | otherwise                                                                     | the space's name           | no   |
//
// A group's entry in the table also names who each of its devices writes as (#314), which tells a
// group's notice ("New letter in <group>") from a friend's ("You have a letter from <name>"). The
// writer comes from the table by the signing device, never from the bell.
//
// Plain is "Pigeon: new mail" (or "Someone asked to be friends" for an invite), and a
// notification's tag is the space's id, or for an invite the asker's identity, so a repeat
// replaces what it showed.
import { base64Decode } from '../encoding/bytes.ts'
import type { Json } from '../encoding/canonical.ts'
import type { Crypto, Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import { MAX_BELL_BYTES } from '../lighthouse/protocol.ts'
import { err, ok, type Result } from '../result/result.ts'
import {
  type LogHead,
  openSealed,
  type SealError,
  type SealingKey,
  sealMail,
  utcDate,
} from './mail.ts'
import type { SealCrypto, Sealer } from './seal-crypto.ts'

/** A bell holds a wrap for at most this many of its blob's devices (ADR-0068). */
export const MAX_BELL_DEVICES: number = 8
/** How far a bell's `at` may be from the worker's clock for its name to show: a push can wait a day. */
export const BELL_DATED_MS: number = 2 * 24 * 60 * 60 * 1000
/** The longest space id a bell names. */
const MAX_SPACE = 128

/**
 * What a bell rings for: the body of the `mail:bell` letter. `id` is the id of the letter or
 * request it goes with, so putting that again rings the same bell. `space` is the chat or group
 * id, which an invite has none of. It names no text, count or time.
 */
export type Ring =
  | { readonly kind: 'letter'; readonly space: string; readonly id: string }
  | { readonly kind: 'invite'; readonly id: string }

/** A friend or space in the worker's table: its shown name and the devices on its list. */
export interface BellSpace {
  readonly name: string
  readonly devices: readonly PeerId[]
  /**
   * A group's: the name each of `devices` writes as, its member's (#314). None for a friend's
   * chat, whose `name` is already who wrote.
   */
  readonly writers?: ReadonlyMap<PeerId, string>
}

/** What the worker checks a push against. */
export interface BellContext {
  /** This device's identity. */
  readonly to: PeerId
  readonly now: number
  /** The worker's table, by space id. */
  readonly spaces: ReadonlyMap<string, BellSpace>
  /** Show Names, in Settings. */
  readonly names: boolean
  /** Whether a bell with this `key` was shown already. */
  readonly shown: (key: string) => boolean
}

/** Why a push is junk: it fails check 1, 2 or 3. */
export type BellJunk = 'malformed' | 'kind' | 'unopened' | 'signature' | 'to'
/** Why a bell that holds shows plain text. */
export type BellPlain = 'invite' | 'dated' | 'unknown' | 'names-off'

export type BellVerdict =
  | { readonly show: 'junk'; readonly why: BellJunk }
  | {
      readonly show: 'plain'
      readonly why: BellPlain
      /** The notification's tag, so a repeat replaces it. */
      readonly tag: string
      /** For `shown`, once it's shown. */
      readonly key: string
      readonly repeat: boolean
    }
  | {
      readonly show: 'name'
      /** The space's own name from the table, never from the bell. */
      readonly name: string
      /**
       * In a group: who wrote, by the signing device's entry in the table (#314), or '' when it
       * names none. None for a friend's chat, whose `name` is who wrote.
       */
      readonly writer?: string
      readonly tag: string
      readonly key: string
      readonly repeat: boolean
    }

const ringBody = (ring: Ring): Json =>
  ring.kind === 'letter'
    ? { kind: 'letter', space: ring.space, id: ring.id }
    : { kind: 'invite', id: ring.id }

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 8 && value.length <= 64

/** A bell's body in its one shape: exactly these keys, nothing else. */
function readRing(body: Json): Ring | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const keys = Object.keys(body).sort().join()
  const { kind, space, id } = body as Record<string, unknown>
  if (!isId(id)) return undefined
  if (kind === 'invite' && keys === 'id,kind') return { kind, id }
  if (
    kind === 'letter' &&
    keys === 'id,kind,space' &&
    typeof space === 'string' &&
    space.length > 0 &&
    space.length <= MAX_SPACE
  )
    return { kind, space, id }
  return undefined
}

/**
 * Seals the bell for one put to the first MAX_BELL_DEVICES of `devices` that open HPKE, signed
 * by `signer`. `id` is the bell's own random id, and `ring.id` the letter's. The result is what
 * a put's `bell` takes, base64.
 */
export async function sealBell(
  seal: SealCrypto,
  signer: Signer,
  bell: {
    readonly sender: PeerId
    readonly to: PeerId
    readonly id: string
    readonly at: number
    readonly head: LogHead
    readonly ring: Ring
  },
  devices: readonly SealingKey[],
): Promise<Result<string, SealError>> {
  const to = devices.filter((device) => device.hpke !== undefined).slice(0, MAX_BELL_DEVICES)
  if (to.length === 0) return err('no-devices')
  const sealed = await sealMail(
    seal,
    signer,
    {
      kind: 'bell',
      sender: bell.sender,
      to: bell.to,
      date: utcDate(bell.at),
      id: bell.id,
      head: bell.head,
      at: bell.at,
      body: ringBody(bell.ring),
    },
    to,
  )
  if (!sealed.ok) return sealed
  const bytes = base64Decode(sealed.value.blob)
  if (!bytes.ok || bytes.value.length > MAX_BELL_BYTES) return err('too-big')
  return ok(sealed.value.blob)
}

/**
 * The worker's checks on a push's bytes, in the order of the table above. A pure function: it
 * says what to show, and the caller shows it, counts junk, and records `key` as shown. It always
 * gives a verdict, since every push must show something: a bell whose values can't be read (an
 * `at` past the last date, a number past what a double holds) is junk, never a throw.
 */
export async function checkBell(
  crypto: Crypto,
  seal: SealCrypto,
  sealer: Sealer,
  bytes: Uint8Array,
  context: BellContext,
): Promise<BellVerdict> {
  try {
    return await verdictOf(crypto, seal, sealer, bytes, context)
  } catch {
    return { show: 'junk', why: 'malformed' }
  }
}

async function verdictOf(
  crypto: Crypto,
  seal: SealCrypto,
  sealer: Sealer,
  bytes: Uint8Array,
  context: BellContext,
): Promise<BellVerdict> {
  // 1 and 2: only a `v: 2` blob committed to `mail:bell` has its content opened.
  const opened = await openSealed(crypto, seal, sealer, bytes, ['bell'], [2])
  if (!opened.ok) {
    const why = {
      malformed: 'malformed',
      unexpected: 'kind',
      'not-for-this-device': 'unopened',
      'bad-signature': 'signature',
    } as const
    return { show: 'junk', why: why[opened.error] }
  }
  const { letter } = opened.value
  // 3: signed for this identity, as a bell, in its one shape.
  if (letter.kind !== 'bell') return { show: 'junk', why: 'kind' }
  if (letter.to !== context.to) return { show: 'junk', why: 'to' }
  const ring = readRing(letter.body)
  if (ring === undefined || letter.date !== utcDate(letter.at))
    return { show: 'junk', why: 'malformed' }
  const key = JSON.stringify([letter.from, ring.id])
  const repeat = context.shown(key)
  // 4: what it may name.
  const tag = ring.kind === 'letter' ? ring.space : letter.sender
  const plain = (why: BellPlain): BellVerdict => ({ show: 'plain', why, tag, key, repeat })
  if (ring.kind === 'invite') return plain('invite')
  if (Math.abs(context.now - letter.at) > BELL_DATED_MS) return plain('dated')
  const space = context.spaces.get(ring.space)
  if (space === undefined || !space.devices.includes(letter.from)) return plain('unknown')
  if (!context.names) return plain('names-off')
  return {
    show: 'name',
    name: space.name,
    ...(space.writers === undefined ? {} : { writer: space.writers.get(letter.from) ?? '' }),
    tag,
    key,
    repeat,
  }
}
