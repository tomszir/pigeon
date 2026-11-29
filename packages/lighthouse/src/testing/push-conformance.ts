// Conformance traces for Lighthouse push: seeded random traces of registrations, drops, puts with
// and without bells, retries, push services that fail or say a subscription is gone, and time,
// run through the reference in `./push-reference.ts` and through an implementation, which must
// reply the same, push the same bells to each endpoint in the same order, and push nothing for a
// put before its reply.
import {
  type Answer,
  emptyPushState,
  type PushEvent,
  type PushLimits,
  type PushOutput,
  type PushRequest,
  type PushState,
  pushStep,
} from './push-reference.ts'

export type {
  Answer,
  PushBody,
  PushEvent,
  PushLimits,
  PushOutput,
  PushRequest,
} from './push-reference.ts'

export interface PushSubject {
  /** Applies one event, and says what the Lighthouse sent because of it, in the order it went. */
  apply(event: PushEvent): Promise<readonly PushOutput[]>
}

/** Limits small enough that traces of a few dozen events reach them. */
export const PUSH_TRACE_LIMITS: PushLimits = {
  addsPerDay: 8,
  tagsPerDay: 12,
  maxTags: 7,
  pushesPerDay: 6,
}

export const PUSH_ENDPOINTS: readonly string[] = ['e1', 'e2', 'e3']
export const PUSH_DROPS: readonly string[] = ['d1', 'd2', 'd3', 'd4']
export const PUSH_TAGS: readonly string[] = ['t1', 't2', 't3']

/** The longest a trace's registration asks for: 13 days, inside its 14 days of tokens. */
export const MAX_TRACE_SECONDS: number = 13 * 24 * 60 * 60

/** A small seeded generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface PushTraced {
  readonly event: PushEvent
  readonly out: readonly PushOutput[]
}

/** A random trace, made while the reference runs. */
export function randomPushTrace(
  seed: number,
  length: number,
  limits: PushLimits = PUSH_TRACE_LIMITS,
): readonly PushTraced[] {
  const next = random(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1))
  let state: PushState = emptyPushState()
  const traced: PushTraced[] = []
  let req = 0
  const ids: string[] = []
  const tagOf = new Map<string, string>()
  const run = (event: PushEvent) => {
    const stepped = pushStep(state, event, limits)
    state = stepped.state
    traced.push({ event, out: stepped.out })
  }
  const frame = (request: PushRequest) => {
    req += 1
    run({ kind: 'frame', req, request })
  }
  for (let i = 0; i < length; i++) {
    const roll = next()
    if (roll < 0.22) {
      const at = Math.floor(next() * PUSH_ENDPOINTS.length)
      const endpoint = next() < 0.05 ? 'bad' : (PUSH_ENDPOINTS[at] as string)
      // Mostly its own drop, so registrations replace; now and then another's, which is taken.
      const drop = next() < 0.75 ? (PUSH_DROPS[at] as string) : pick(PUSH_DROPS)
      const tags = [...new Set(Array.from({ length: between(1, 3) }, () => pick(PUSH_TAGS)))]
      const shape = next()
      const seconds =
        shape < 0.5
          ? between(20, 300)
          : shape < 0.8
            ? between(86_400, 3 * 86_400)
            : MAX_TRACE_SECONDS
      frame({ type: 'add', endpoint, drop, tags, seconds })
    } else if (roll < 0.55) {
      const again = ids.length > 0 && next() < 0.2
      const id = again ? pick(ids) : `m${ids.length + 1}`
      const tag = tagOf.get(id) ?? pick(PUSH_TAGS)
      if (!again) ids.push(id)
      tagOf.set(id, tag)
      frame({ type: 'put', id, tag, bell: next() < 0.85 })
    } else if (roll < 0.6) frame({ type: 'drop', drop: pick(PUSH_DROPS) })
    else if (roll < 0.68) {
      const answer = next()
      const said: Answer = answer < 0.3 ? 'sent' : answer < 0.92 ? 'failed' : 'gone'
      run({ kind: 'service', endpoint: pick(PUSH_ENDPOINTS), answer: said })
    } else {
      const span = next()
      run({
        kind: 'tick',
        seconds: span < 0.7 ? between(1, 20) : span < 0.95 ? between(20, 400) : 86_400,
      })
    }
  }
  return traced
}

/** What went to one place, in order: replies, or one endpoint's pushes. */
const toPlace = (out: readonly PushOutput[], place: string): string[] =>
  out
    .filter((o) =>
      place === 'replies' ? o.kind === 'reply' : o.kind === 'push' && o.endpoint === place,
    )
    .map((o) => JSON.stringify(o))

const places = (out: readonly PushOutput[]) => [
  'replies',
  ...new Set(out.flatMap((o) => (o.kind === 'push' ? [o.endpoint] : []))),
]

export interface PushMismatch {
  readonly seed: number
  readonly at: number
  readonly event: PushEvent
  readonly expected: readonly PushOutput[]
  readonly got: readonly PushOutput[]
  readonly trace: readonly PushEvent[]
  readonly why: string
}

/** Runs one trace through `subject`; the first event where it sends something else, if any. */
export async function conformPushTrace(
  subject: PushSubject,
  traced: readonly PushTraced[],
  seed: number,
): Promise<PushMismatch | undefined> {
  for (let at = 0; at < traced.length; at++) {
    const entry = traced[at]
    if (entry === undefined) continue
    const got = await subject.apply(entry.event)
    const fail = (why: string): PushMismatch => ({
      seed,
      at,
      event: entry.event,
      expected: entry.out,
      got,
      trace: traced.slice(0, at + 1).map((t) => t.event),
      why,
    })
    for (const place of new Set([...places(entry.out), ...places(got)]))
      if (toPlace(entry.out, place).join('\n') !== toPlace(got, place).join('\n'))
        return fail(`${place} got something else`)
    // A put's reply never waits on a push: it goes first.
    if (entry.event.kind === 'frame' && entry.event.request.type === 'put') {
      const reply = got.findIndex((o) => o.kind === 'reply')
      if (got.some((o, i) => o.kind === 'push' && i < reply))
        return fail("a push went before the put's reply")
    }
  }
  return undefined
}

/** Runs `count` traces from `seed` on, each through a fresh subject; the first mismatch, if any. */
export async function conformPush(
  makeSubject: () => Promise<PushSubject>,
  options: { readonly seed?: number; readonly count: number; readonly length: number },
): Promise<PushMismatch | undefined> {
  const first = options.seed ?? 1
  for (let seed = first; seed < first + options.count; seed++) {
    const traced = randomPushTrace(seed, options.length)
    const mismatch = await conformPushTrace(await makeSubject(), traced, seed)
    if (mismatch !== undefined) return mismatch
  }
  return undefined
}
