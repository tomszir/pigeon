// A Lighthouse's side of push (ADR-0068): it keeps the subscriptions devices register, and when
// a put stores a new blob carrying a bell, it relays the bell, unopened, as an RFC 8291 push to
// each subscription that hears about the put's tag. One push per subscription per 15 seconds,
// a later bell replacing one that waits; at most `pushesPerDay` a day each. A subscription ends
// at its time, on `push-drop`, when its push service says it's gone (404 or 410), or after five
// failed pushes in a row. Nothing here holds up a put's reply.
import {
  base32Decode,
  base32Encode,
  base64UrlDecode,
  type Crypto,
  type LighthouseReply,
  type LighthouseRequest,
  PUSH_PRINT,
} from '@pigeon/core'
import type { Limits } from '../limits/limits.ts'
import { pushEndpointAllowed, pushOrigin } from './endpoints.ts'
import type { PushStore, StoredPush } from './push-store.ts'
import { checkTokens, TOKEN_SPACING, tokenAt, type VerifyEs256 } from './vapid.ts'

/** The least time between two pushes to one subscription, in ms. */
export const PUSH_SPACING_MS: number = 15 * 1000
/** Pushes that fail in a row before a subscription is dropped. */
export const PUSH_FAILURES: number = 5
/** The `TTL` a push is sent with: a push service may hold it a day. */
export const PUSH_TTL: number = 86_400
/** The `Topic` every push carries, so a push service keeps only the latest one waiting. */
export const PUSH_TOPIC: string = 'pigeon-mail'

const DAY = 24 * 60 * 60 * 1000

/** One push to send: the subscription's keys, the token it goes with, and the bell. */
export interface OutgoingPush {
  readonly endpoint: string
  readonly p256dh: Uint8Array
  readonly auth: Uint8Array
  /** The device's push key, base64url, sent as VAPID's `k`. */
  readonly key: string
  readonly token: string
  readonly bell: Uint8Array
}

/**
 * What a push service said: `sent` (2xx), `gone` (404 or 410: the subscription is no more), or
 * `failed` (anything else, a redirect, or no answer).
 */
export type PushOutcome = 'sent' | 'gone' | 'failed'

/** What push needs of the platform: P-256 checks, and sending one encrypted push. */
export interface PushPlatform {
  readonly verifyEs256: VerifyEs256
  /** Whether `point` is an uncompressed point on P-256. Never throws. */
  onCurve(point: Uint8Array): Promise<boolean>
  /** Encrypts the bell to the subscription's keys (RFC 8291) and sends it. Never throws. */
  send(push: OutgoingPush): Promise<PushOutcome>
}

export interface PushOptions {
  readonly store: PushStore
  readonly platform: PushPlatform
  /** The push services it sends to (`DEFAULT_PUSH_SERVICES`). */
  readonly services: readonly string[]
}

export interface PushRelay {
  /** A `push-add`, from `range`, at `at`. */
  add(
    request: Extract<LighthouseRequest, { type: 'push-add' }>,
    range: string,
    at: number,
  ): Promise<LighthouseReply>
  /** A `push-drop`. */
  drop(request: Extract<LighthouseRequest, { type: 'push-drop' }>): Promise<LighthouseReply>
  /** A put stored a new blob under `tag` with `bell`: pushes it, or keeps it to send later. */
  rang(tag: string, bell: Uint8Array): Promise<void>
  /** Sends the bells kept for subscriptions whose spacing has passed. */
  tick(): Promise<void>
  /** Deletes the subscriptions that have ended. */
  sweep(): Promise<number>
}

/** What is kept in memory for a subscription between pushes. */
interface Spacing {
  /** When its last push began, in ms. */
  last: number
  /** The bell waiting for its spacing to pass. */
  pending?: Uint8Array | undefined
  /** A push to it is on its way. */
  busy: boolean
}

type ErrorReply = Extract<LighthouseReply, { type: 'error' }>
const error = (e: ErrorReply['error']): ErrorReply => ({ type: 'error', error: e })

const bytes = (text: string): Uint8Array => {
  const decoded = base64UrlDecode(text)
  return decoded.ok ? decoded.value : new Uint8Array()
}

export function createPushRelay(
  options: PushOptions & {
    readonly crypto: Crypto
    readonly limits: Limits
    readonly now: () => number
    /** Counts one registration from `range` naming `tags` prints; false when over a limit. */
    readonly allowAdd: (range: string, tags: number, now: number) => boolean
  },
): PushRelay {
  const { store, platform, limits, now } = options
  const spacing = new Map<string, Spacing>()
  /** Pushes each subscription began today (UTC), forgotten as the day turns. */
  let today = -1
  let pushed = new Map<string, number>()
  const pushedToday = (endpoint: string, at: number) => {
    const day = Math.floor(at / DAY)
    if (day !== today) {
      today = day
      pushed = new Map()
    }
    return pushed.get(endpoint) ?? 0
  }

  async function dropHash(key: string): Promise<string | undefined> {
    const raw = base32Decode(key)
    return raw.ok ? base32Encode(await options.crypto.sha256(raw.value)) : undefined
  }

  /** A subscription that's no more: gone from the store and from memory. */
  async function forget(endpoint: string) {
    spacing.delete(endpoint)
    await store.remove(endpoint)
  }

  /** Sends `bell` to `push` now; the spacing is checked by whoever calls. */
  async function send(push: StoredPush, bell: Uint8Array, at: number, state: Spacing) {
    const token = tokenAt(push.tokens, at)
    if (token === undefined) return
    // A first token signed by a clock a few minutes ahead isn't due yet: a push service refuses an
    // `exp` more than a day off, which would count as a failure. The bell waits for it.
    if (token.exp * 1000 > at + TOKEN_SPACING * 1000) {
      state.pending = bell
      return
    }
    state.busy = true
    state.last = at
    pushed.set(push.endpoint, pushedToday(push.endpoint, at) + 1)
    let outcome: PushOutcome
    try {
      outcome = await platform.send({
        endpoint: push.endpoint,
        p256dh: bytes(push.p256dh),
        auth: bytes(push.auth),
        key: push.key,
        token: token.token,
        bell,
      })
    } catch {
      outcome = 'failed'
    } finally {
      state.busy = false
    }
    if (outcome === 'gone') return forget(push.endpoint)
    // Read again: it may have been replaced or dropped while the push was on its way.
    const held = await store.get(push.endpoint, now())
    if (held === undefined) return
    if (outcome === 'sent') {
      if (held.failures > 0) await store.setFailures(push.endpoint, 0)
      return
    }
    if (held.failures + 1 >= PUSH_FAILURES) return forget(push.endpoint)
    await store.setFailures(push.endpoint, held.failures + 1)
  }

  /** Sends `bell` now if `push`'s spacing has passed, or keeps it, replacing one kept. */
  async function ring(push: StoredPush, bell: Uint8Array, at: number) {
    if (pushedToday(push.endpoint, at) >= limits.pushesPerDay) return
    const state = spacing.get(push.endpoint) ?? { last: -PUSH_SPACING_MS, busy: false }
    spacing.set(push.endpoint, state)
    if (state.busy || at < state.last + PUSH_SPACING_MS) {
      state.pending = bell
      return
    }
    state.pending = undefined
    await send(push, bell, at, state)
  }

  return {
    async add(request, range, at) {
      const { endpoint, keys, vapid } = request
      if (!pushEndpointAllowed(endpoint, options.services)) return error('malformed')
      const tags = [...new Set(request.tags)]
      if (!options.allowAdd(range, tags.length, at)) return error('limit')
      const key = bytes(vapid.key)
      const tokens = await checkTokens(
        vapid.tokens,
        key,
        pushOrigin(endpoint),
        at,
        platform.verifyEs256,
      )
      if (tokens === undefined || !(await platform.onCurve(bytes(keys.p256dh))))
        return error('malformed')
      // An endpoint is replaced only with its drop hash, and a drop hash names one endpoint. The
      // hash isn't secret from a Lighthouse that holds it, so a device gives each Lighthouse a
      // drop value of its own.
      const held = await store.get(endpoint, at)
      if (held !== undefined && held.drop !== request.drop) return error('taken')
      const other = await store.byDrop(request.drop, at)
      if (other !== undefined && other.endpoint !== endpoint) return error('taken')
      const others = (await store.tags(at)) - (held?.tags.length ?? 0)
      if (others + tags.length > limits.maxPushTags) return error('limit')
      const last = tokens.at(-1)?.exp ?? 0
      const until = Math.min(at + request.seconds * 1000, last * 1000)
      await store.set({
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        key: vapid.key,
        tokens,
        drop: request.drop,
        until,
        tags,
        failures: 0,
      })
      return { type: 'pushed', until }
    },
    async drop(request) {
      const hash = await dropHash(request.key)
      const held = hash === undefined ? undefined : await store.byDrop(hash, now())
      if (held === undefined) return error('unknown')
      await forget(held.endpoint)
      return { type: 'pushed', until: 0 }
    },
    async rang(tag, bell) {
      const at = now()
      const subscriptions = await store.on(tag.slice(0, PUSH_PRINT), at)
      await Promise.all(subscriptions.map((push) => ring(push, bell, at)))
    },
    async tick() {
      const at = now()
      const due: Promise<void>[] = []
      for (const [endpoint, state] of [...spacing]) {
        if (state.busy || at < state.last + PUSH_SPACING_MS) continue
        const bell = state.pending
        if (bell === undefined) {
          spacing.delete(endpoint)
          continue
        }
        state.pending = undefined
        due.push(
          store.get(endpoint, at).then((push) => {
            if (push === undefined) spacing.delete(endpoint)
            else if (pushedToday(endpoint, at) < limits.pushesPerDay)
              return send(push, bell, at, state)
          }),
        )
      }
      await Promise.all(due)
    },
    sweep: () => store.expire(now()),
  }
}
