// Push while Pigeon is closed (ADR-0068, Registration): carries out what push-state.ts decides.
// It asks the browser, makes the push key and subscription, and registers them with `push-add`
// at up to two of this device's own Lighthouses, each with its own drop value, after a look
// that read them to the end. It renews when under half the 14 days remain, starts afresh when a
// Lighthouse it's at leaves the list or the browser loses the subscription, and when the worker
// turned push off for junk. Never while relay-only is on.
import {
  base32Decode,
  base32Encode,
  base64UrlEncode,
  type Crypto,
  type LighthouseAddress,
  type LighthouseClient,
  MAX_PUSH_SECONDS,
} from '@pigeon/core'
import { createSignal } from 'solid-js'
import type { PushDevice, PushKey, PushSupport } from '../../../platform/push/push.ts'
import type { Store } from '../../../platform/storage/storage.ts'
import {
  initialPush,
  isPushState,
  type PushAction,
  type PushEvent,
  type PushState,
  type Registration,
  stepPush,
} from './push-state.ts'
import { PUSH_KEYS } from './push-table.ts'

const HOUR = 60 * 60 * 1000
/** Lighthouses a device registers at, at most: two, so one being down doesn't stop a push. */
export const PUSH_LIGHTHOUSES = 2

/** A push key as stored: its private half a CryptoKey that can't be read. */
export function isPushKey(value: unknown): value is PushKey {
  if (typeof value !== 'object' || value === null) return false
  const { privateKey, publicKey } = value as Record<string, unknown>
  return (
    typeof CryptoKey !== 'undefined' &&
    privateKey instanceof CryptoKey &&
    privateKey.type === 'private' &&
    publicKey instanceof Uint8Array &&
    publicKey.length === 65 &&
    publicKey[0] === 4
  )
}

export interface PushDeps {
  readonly store: Store
  readonly device: PushDevice
  readonly crypto: Crypto
  readonly now: () => number
  readonly random: (length: number) => Uint8Array
  readonly client: (address: LighthouseAddress) => LighthouseClient | undefined
  /** Your Lighthouses now. */
  readonly lighthouses: () => readonly LighthouseAddress[]
  /** Relay-only is off: registering names this device to its Lighthouses. */
  readonly allowed: () => boolean
  readonly newKey: () => Promise<PushKey>
  /** The 14 tokens for `endpoint`, from `now`. */
  readonly sign: (key: PushKey, endpoint: string, now: number) => Promise<string[]>
  /** Says the state changed, for the worker's table and the switch. */
  readonly onChange?: ((state: PushState) => void) | undefined
}

/** The sources a bell can come from now. */
export interface Ringing {
  /** A digest of them: when it changes, the registration is renewed. */
  readonly key: string
  /** Their tags' prints, yesterday to 14 days ahead (Mailbox.tagsAhead). */
  readonly prints: readonly string[]
}

export interface Push {
  state(): PushState
  support(): PushSupport
  /** Reads what was kept, and acts on what the worker did while Pigeon was closed. */
  start(): Promise<void>
  /** Asks the browser, so call it straight from the tap that turned it on. */
  turnOn(): Promise<void>
  turnOff(): Promise<void>
  setNames(on: boolean): Promise<void>
  /**
   * A look read `complete` to the end: registers or renews there if it's time. `ringing` gives
   * the sources a bell can come from now: a digest, and the prints of their tags.
   */
  looked(complete: readonly LighthouseAddress[], ringing: () => Promise<Ringing>): Promise<void>
  /** Your Lighthouses are now `list`. */
  retain(list: readonly LighthouseAddress[]): Promise<void>
}

export function createPush(deps: PushDeps): Push {
  const { store, device } = deps
  const [state, setState] = createSignal<PushState>(initialPush)
  /** Lighthouses that called a push-add malformed: from before push, or with it off. */
  const unsupported = new Map<string, number>()
  // One change at a time, as the browser and the Lighthouses answer in their own time.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }

  async function apply(event: PushEvent): Promise<void> {
    const { state: next, actions } = stepPush(state(), event)
    if (next !== state()) {
      setState(next)
      await store.set(PUSH_KEYS.state, next)
      deps.onChange?.(next)
    }
    for (const action of actions) await perform(action)
  }

  async function perform(action: PushAction): Promise<void> {
    switch (action.type) {
      case 'ask':
        // Asked by turnOn itself, straight from the tap.
        return
      case 'subscribe': {
        subscribeTried = deps.now()
        const key = await deps.newKey()
        await store.set(PUSH_KEYS.key, key)
        const made = await device.subscribe(key.publicKey)
        // No push service answered: still renewing afresh, tried again at a later look.
        if (made !== undefined) await apply({ type: 'subscribed', endpoint: made.endpoint })
        return
      }
      case 'unsubscribe':
        await device.unsubscribe()
        await store.delete(PUSH_KEYS.key)
        return
      case 'drop': {
        const listed = deps.lighthouses()
        await Promise.all(
          action.at.map(async (entry) => {
            const address = listed.find((other) => other.id === entry.lighthouse)
            const client = address === undefined ? undefined : deps.client(address)
            await client?.request({ type: 'push-drop', key: entry.drop }).catch(() => undefined)
          }),
        )
        return
      }
    }
  }

  /** When a subscription was last tried for, and each Lighthouse last asked to register. */
  let subscribeTried = 0
  const asked = new Map<string, number>()

  const dropHash = async (value: string) => {
    const bytes = base32Decode(value)
    return bytes.ok ? base32Encode(await deps.crypto.sha256(bytes.value)) : undefined
  }

  /**
   * What the worker did, and what the browser holds, as Pigeon sees them now: junk turned push
   * off, the browser changed the subscription, or it's gone.
   */
  async function reconcile() {
    if ((await store.get(PUSH_KEYS.junked)) === true) {
      await store.delete(PUSH_KEYS.junked)
      await apply({ type: 'junked' })
    }
    if (state().phase === 'junked') {
      await apply({ type: 'opened', granted: device.granted() })
      return
    }
    if (!device.granted()) {
      await apply({ type: 'turn-off' })
      return
    }
    const lost = (await store.get(PUSH_KEYS.lost)) === true
    if (lost) await store.delete(PUSH_KEYS.lost)
    const current = state()
    if (current.phase !== 'registered' && current.phase !== 'renewing') return
    if (current.fresh === true) return
    if (lost || (await device.current())?.endpoint !== current.endpoint)
      await apply({ type: 'lost' })
  }

  /**
   * Registers the subscription at up to two of `complete` that take it, those it's at first. A
   * Lighthouse is asked at most once an hour for the same endpoint and sources, and a new one only
   * while fewer than two registrations stand: one being down never spreads the endpoint further.
   */
  async function register(complete: readonly LighthouseAddress[], ringing: Ringing) {
    const now = deps.now()
    const current = state()
    if (current.phase !== 'renewing' || current.fresh === true || current.endpoint === undefined)
      return
    const subscription = await device.current()
    const key = await store.get(PUSH_KEYS.key)
    if (
      subscription === undefined ||
      subscription.endpoint !== current.endpoint ||
      !isPushKey(key)
    ) {
      await apply({ type: 'lost' })
      return
    }
    if (ringing.prints.length === 0) return
    const done = new Set(complete.map((address) => address.id))
    const at = new Set(current.at.map((entry) => entry.lighthouse))
    const tried = (address: LighthouseAddress) => `${current.endpoint} ${ringing.key} ${address.id}`
    const usable = deps
      .lighthouses()
      .filter(
        (address) =>
          done.has(address.id) &&
          (unsupported.get(address.id) ?? 0) <= now &&
          (asked.get(tried(address)) ?? 0) + HOUR <= now,
      )
    const chosen = [
      ...usable.filter((address) => at.has(address.id)),
      ...usable.filter((address) => !at.has(address.id)),
    ]
    if (chosen.length === 0) return
    const tokens = await deps.sign(key, current.endpoint, now)
    const registered: Registration[] = []
    /** Asked this round and timed out: it may hold the registration though it didn't say. */
    const maybe = new Set<string>()
    for (const address of chosen) {
      if (registered.length + maybe.size >= PUSH_LIGHTHOUSES) break
      // Registrations still standing elsewhere count too, so it's never at more than two.
      const standing = state().at.filter(
        (entry) =>
          entry.until > now &&
          entry.lighthouse !== address.id &&
          !maybe.has(entry.lighthouse) &&
          !registered.some((other) => other.lighthouse === entry.lighthouse),
      ).length
      if (!at.has(address.id) && registered.length + maybe.size + standing >= PUSH_LIGHTHOUSES)
        continue
      const client = deps.client(address)
      if (client === undefined) continue
      // Its own drop value, kept for a renewal, so no other Lighthouse can replace this one.
      const drop =
        state().at.find((entry) => entry.lighthouse === address.id)?.drop ??
        base32Encode(deps.random(32))
      const hash = await dropHash(drop)
      if (hash === undefined) continue
      // Kept before it's asked: a reply lost on the way still leaves its drop value, and taking it
      // off the list still starts afresh.
      await apply({ type: 'sending', lighthouse: address.id, drop })
      asked.set(tried(address), now)
      const answer = await client.request({
        type: 'push-add',
        endpoint: current.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        vapid: { key: base64UrlEncode(key.publicKey), tokens },
        tags: [...ringing.prints],
        seconds: MAX_PUSH_SECONDS,
        drop: hash,
      })
      if (!answer.ok) {
        // Not reached, or refused: the next is asked. Timed out: it may have taken it.
        if (answer.error === 'timeout') maybe.add(address.id)
        continue
      }
      if (answer.value.type === 'pushed' && answer.value.until > now)
        registered.push({ lighthouse: address.id, drop, until: answer.value.until })
      else if (answer.value.type === 'error' && answer.value.error === 'malformed')
        unsupported.set(address.id, now + HOUR)
    }
    // Another change may have come while it was asked.
    if (state().endpoint === current.endpoint)
      await apply({ type: 'registered', at: registered, sources: ringing.key, now })
  }

  return {
    state,
    support: () => device.support(),
    start: () =>
      serial(async () => {
        const kept = await store.get(PUSH_KEYS.state)
        if (isPushState(kept)) setState(kept)
        const phase = state().phase
        // Off, with a subscription left from a turn-off cut short: ended now.
        if (phase === 'off') {
          if ((await device.current()) !== undefined) await device.unsubscribe()
          return
        }
        // Asked, and closed before the answer: off, to be turned on again.
        if (phase === 'asking' || !deps.allowed()) {
          await apply({ type: 'turn-off' })
          return
        }
        await reconcile()
        const current = state()
        // Closed before its subscription was made: made now, unless just tried.
        if (current.phase === 'renewing' && current.fresh === true) {
          if (subscribeTried + HOUR <= deps.now()) await perform({ type: 'subscribe' })
          return
        }
        await apply({ type: 'list', lighthouses: deps.lighthouses().map((address) => address.id) })
        await apply({ type: 'due', now: deps.now() })
      }),
    turnOn() {
      if (state().phase !== 'off' || !deps.allowed()) return Promise.resolve()
      // Asked before anything is awaited: Safari asks only in answer to a tap.
      const answer = device.ask()
      return serial(async () => {
        await apply({ type: 'turn-on' })
        await apply({ type: 'answered', granted: await answer })
        // The first subscription failed: off, as if never turned on.
        if (state().phase === 'renewing' && state().fresh === true)
          await apply({ type: 'turn-off' })
      })
    },
    turnOff: () => serial(() => apply({ type: 'turn-off' })),
    setNames: (on) => serial(() => apply({ type: 'names', on })),
    looked: (complete, ringing) =>
      serial(async () => {
        if (state().phase === 'off') return
        // Relay-only on, or this device taken off your list: off.
        if (!deps.allowed()) {
          await apply({ type: 'turn-off' })
          return
        }
        await reconcile()
        if (state().phase === 'renewing' && state().fresh === true) {
          // A new subscription that failed before: tried again, once an hour.
          if (subscribeTried + HOUR <= deps.now()) await perform({ type: 'subscribe' })
          if (state().fresh === true) return
        }
        const sources = await ringing()
        await apply({ type: 'sources', key: sources.key })
        await apply({ type: 'due', now: deps.now() })
        await register(complete, sources)
      }),
    retain: (list) =>
      serial(() => apply({ type: 'list', lighthouses: list.map((address) => address.id) })),
  }
}
