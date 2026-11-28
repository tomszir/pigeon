// Push while Pigeon is closed (ADR-0068): this device's registration as a state machine, kept
// on this device alone. It says what to do next; push.ts does it.
//
// | From                     | Event                                    | To                 | Does                        |
// | ------------------------ | ---------------------------------------- | ------------------ | --------------------------- |
// | off                      | turn-on                                  | asking             | asks the browser            |
// | asking                   | answered: granted                        | renewing, fresh    | a new key and subscription  |
// | asking                   | answered: not granted                    | off                |                             |
// | renewing, fresh          | subscribed                               | renewing           |                             |
// | renewing                 | registered at one or more                | registered         |                             |
// | registered               | due: under half its 14 days left         | renewing           | same endpoint, drop values  |
// | registered, renewing     | list: a Lighthouse it's at left          | renewing, fresh    | push-drop at the others     |
// | registered, renewing     | lost: the browser's subscription is gone | renewing, fresh    | push-drop where it was      |
// | asking, renewing, regd.  | junked: the worker unsubscribed          | junked             |                             |
// | junked                   | opened: granted / not granted            | renewing, fresh / off | a new key and subscription |
// | any but off              | turn-off                                 | off                | push-drop, unsubscribe      |
//
// Registering happens at a look that read a Lighthouse to the end, while renewing and not fresh.

const DAY = 24 * 60 * 60 * 1000
/** A registration is renewed once under this much of it is left: half its 14 days. */
export const RENEW_WHEN_LEFT_MS: number = 7 * DAY

export type PushPhase = 'off' | 'asking' | 'renewing' | 'registered' | 'junked'

/** Where this device's subscription is registered. */
export interface Registration {
  /** The Lighthouse's id. */
  readonly lighthouse: string
  /** The drop value given it, base32: its own, so no other Lighthouse can replace this one. */
  readonly drop: string
  /** When the Lighthouse said it ends, in ms. */
  readonly until: number
}

export interface PushState {
  readonly phase: PushPhase
  /** The browser's endpoint for this device's subscription, once there is one. */
  readonly endpoint?: string
  /** While renewing: a new key and subscription are needed first. */
  readonly fresh?: boolean
  readonly at: readonly Registration[]
  /** Show Names: whether a notification may name who wrote. */
  readonly names: boolean
}

export type PushEvent =
  | { readonly type: 'turn-on' }
  | { readonly type: 'turn-off' }
  | { readonly type: 'answered'; readonly granted: boolean }
  | { readonly type: 'subscribed'; readonly endpoint: string }
  | { readonly type: 'registered'; readonly at: readonly Registration[] }
  | { readonly type: 'due'; readonly now: number }
  /** Your Lighthouses now, by id. */
  | { readonly type: 'list'; readonly lighthouses: readonly string[] }
  | { readonly type: 'lost' }
  | { readonly type: 'junked' }
  | { readonly type: 'opened'; readonly granted: boolean }
  | { readonly type: 'names'; readonly on: boolean }

export type PushAction =
  | { readonly type: 'ask' }
  /** Makes a new push key and subscription, unsubscribing any before it. */
  | { readonly type: 'subscribe' }
  | { readonly type: 'unsubscribe' }
  | { readonly type: 'drop'; readonly at: readonly Registration[] }

export const initialPush: PushState = { phase: 'off', at: [], names: true }

const same = (state: PushState) => ({ state, actions: [] as PushAction[] })
const fresh = (state: PushState): PushState => ({
  phase: 'renewing',
  fresh: true,
  at: [],
  names: state.names,
})
const dropAt = (at: readonly Registration[]): PushAction[] =>
  at.length === 0 ? [] : [{ type: 'drop', at }]

export function stepPush(
  state: PushState,
  event: PushEvent,
): { readonly state: PushState; readonly actions: readonly PushAction[] } {
  const { phase } = state
  const on = phase === 'renewing' || phase === 'registered'
  switch (event.type) {
    case 'turn-on':
      return phase === 'off'
        ? { state: { phase: 'asking', at: [], names: state.names }, actions: [{ type: 'ask' }] }
        : same(state)
    case 'answered':
      if (phase !== 'asking') return same(state)
      return event.granted
        ? { state: fresh(state), actions: [{ type: 'subscribe' }] }
        : same({ ...initialPush, names: state.names })
    case 'subscribed':
      return phase === 'renewing' && state.fresh === true
        ? same({
            phase: 'renewing',
            endpoint: event.endpoint,
            fresh: false,
            at: [],
            names: state.names,
          })
        : same(state)
    case 'registered': {
      if (phase !== 'renewing' || state.fresh === true || event.at.length === 0) return same(state)
      const renewed = new Set(event.at.map((entry) => entry.lighthouse))
      const at = [...event.at, ...state.at.filter((entry) => !renewed.has(entry.lighthouse))]
      const { fresh: _, ...rest } = state
      return same({ ...rest, phase: 'registered', at })
    }
    case 'due': {
      if (phase !== 'registered') return same(state)
      const soonest = Math.min(...state.at.map((entry) => entry.until))
      return soonest - event.now < RENEW_WHEN_LEFT_MS
        ? same({ ...state, phase: 'renewing', fresh: false })
        : same(state)
    }
    case 'list': {
      if (!on) return same(state)
      const listed = new Set(event.lighthouses)
      if (state.at.every((entry) => listed.has(entry.lighthouse))) return same(state)
      return {
        state: fresh(state),
        actions: [
          ...dropAt(state.at.filter((entry) => listed.has(entry.lighthouse))),
          { type: 'subscribe' },
        ],
      }
    }
    case 'lost':
      return on
        ? { state: fresh(state), actions: [...dropAt(state.at), { type: 'subscribe' }] }
        : same(state)
    case 'junked':
      return on || phase === 'asking'
        ? same({ phase: 'junked', at: [], names: state.names })
        : same(state)
    case 'opened':
      if (phase !== 'junked') return same(state)
      return event.granted
        ? { state: fresh(state), actions: [{ type: 'subscribe' }] }
        : same({ ...initialPush, names: state.names })
    case 'turn-off':
      return phase === 'off'
        ? same(state)
        : {
            state: { ...initialPush, names: state.names },
            actions: [...dropAt(state.at), { type: 'unsubscribe' }],
          }
    case 'names':
      return same({ ...state, names: event.on })
  }
}

const PHASES: ReadonlySet<string> = new Set<PushPhase>([
  'off',
  'asking',
  'renewing',
  'registered',
  'junked',
])

const isRegistration = (value: unknown): value is Registration => {
  if (typeof value !== 'object' || value === null) return false
  const { lighthouse, drop, until } = value as Record<string, unknown>
  return (
    typeof lighthouse === 'string' &&
    typeof drop === 'string' &&
    typeof until === 'number' &&
    Number.isSafeInteger(until)
  )
}

/** A stored state, checked: storage outlives the code that wrote it. */
export function isPushState(value: unknown): value is PushState {
  if (typeof value !== 'object' || value === null) return false
  const { phase, endpoint, fresh, at, names } = value as Record<string, unknown>
  return (
    typeof phase === 'string' &&
    PHASES.has(phase) &&
    (endpoint === undefined || typeof endpoint === 'string') &&
    (fresh === undefined || typeof fresh === 'boolean') &&
    Array.isArray(at) &&
    at.every(isRegistration) &&
    typeof names === 'boolean'
  )
}
