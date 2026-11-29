// A Lighthouse's side of push (ADR-0068), as a reference: a pure function from a state and one
// event (a frame, time passing, a push service changing what it answers) to the next state and
// what the Lighthouse sends: replies, and pushes. It holds the subscription lifecycle: registered,
// replaced (by whoever holds its drop value), spaced (one push per 15 seconds, a later bell
// replacing one that waits), expired, dropped (`push-drop`, or 404 or 410), and failed (five in a
// row). Nothing here imports the implementation, which `./push-conformance.ts` checks against it.

/** The limits a trace is run with: small, so traces reach them. */
export interface PushLimits {
  /** Registrations the trace's one address range may make in a day. */
  readonly addsPerDay: number
  /** Tag prints the trace's one address range's registrations may name in a day, together. */
  readonly tagsPerDay: number
  /** Tag prints in all live subscriptions together. */
  readonly maxTags: number
  /** Pushes one subscription may be sent in a day. */
  readonly pushesPerDay: number
}

/** The least time between two pushes to one subscription, in ms. */
export const SPACING_MS = 15_000
/** Failed pushes in a row that drop a subscription. */
export const FAILURES = 5
const DAY = 24 * 60 * 60 * 1000

/** What a push service answers a push. */
export type Answer = 'sent' | 'gone' | 'failed'

export type PushRequest =
  /** `endpoint` is a name (`e1`…), or `bad` for one no push service has. */
  | {
      readonly type: 'add'
      readonly endpoint: string
      readonly drop: string
      readonly tags: readonly string[]
      readonly seconds: number
    }
  | { readonly type: 'drop'; readonly drop: string }
  /** A put of blob `id`; a second put of the same id is a sender's retry. */
  | { readonly type: 'put'; readonly id: string; readonly tag: string; readonly bell: boolean }

export type PushEvent =
  | { readonly kind: 'frame'; readonly req: number; readonly request: PushRequest }
  | { readonly kind: 'tick'; readonly seconds: number }
  /** From now on the push service answers pushes to `endpoint` with `answer`. */
  | { readonly kind: 'service'; readonly endpoint: string; readonly answer: Answer }

export type PushBody =
  | { readonly type: 'pushed'; readonly until: number }
  | { readonly type: 'stored' }
  | { readonly type: 'error'; readonly error: 'malformed' | 'limit' | 'taken' | 'unknown' }

export type PushOutput =
  | { readonly kind: 'reply'; readonly req: number; readonly body: PushBody }
  /** A push of the bell put with blob `bell`. */
  | { readonly kind: 'push'; readonly endpoint: string; readonly bell: string }

export interface Subscription {
  readonly drop: string
  readonly tags: readonly string[]
  /** When it ends, ms since the trace began. */
  readonly until: number
  readonly failures: number
}

export interface Spaced {
  /** When its last push went. */
  readonly last: number
  readonly pending?: string | undefined
}

export interface PushState {
  /** ms since the trace began. */
  readonly now: number
  readonly subs: Readonly<Record<string, Subscription>>
  /** What the Lighthouse keeps in memory between pushes. */
  readonly spacing: Readonly<Record<string, Spaced>>
  readonly blobs: readonly string[]
  /** Registrations counted today, and the tag prints they named. */
  readonly adds: { readonly day: number; readonly count: number; readonly tags: number }
  readonly pushed: { readonly day: number; readonly counts: Readonly<Record<string, number>> }
  readonly answers: Readonly<Record<string, Answer>>
}

export const emptyPushState = (): PushState => ({
  now: 0,
  subs: {},
  spacing: {},
  blobs: [],
  adds: { day: 0, count: 0, tags: 0 },
  pushed: { day: 0, counts: {} },
  answers: {},
})

/** Steps `state` by `event`: the state after, and what was sent, in order. */
export function pushStep(
  state: PushState,
  event: PushEvent,
  limits: PushLimits,
): { readonly state: PushState; readonly out: readonly PushOutput[] } {
  const out: PushOutput[] = []
  let now = state.now
  const subs: Record<string, Subscription> = { ...state.subs }
  const spacing: Record<string, Spaced> = { ...state.spacing }
  const blobs = [...state.blobs]
  let adds = state.adds
  let pushed = { day: state.pushed.day, counts: { ...state.pushed.counts } }
  const answers = { ...state.answers }

  const day = () => Math.floor(now / DAY)
  const live = (endpoint: string): Subscription | undefined => {
    const sub = subs[endpoint]
    return sub !== undefined && sub.until > now ? sub : undefined
  }
  const pushedToday = (endpoint: string) => {
    if (pushed.day !== day()) pushed = { day: day(), counts: {} }
    return pushed.counts[endpoint] ?? 0
  }
  const forget = (endpoint: string) => {
    delete subs[endpoint]
    delete spacing[endpoint]
  }
  const send = (endpoint: string, sub: Subscription, bell: string, keep?: string) => {
    spacing[endpoint] = { last: now, pending: keep }
    pushed.counts[endpoint] = pushedToday(endpoint) + 1
    out.push({ kind: 'push', endpoint, bell })
    const answer = answers[endpoint] ?? 'sent'
    if (answer === 'gone') forget(endpoint)
    else if (answer === 'sent') subs[endpoint] = { ...sub, failures: 0 }
    else if (sub.failures + 1 >= FAILURES) forget(endpoint)
    else subs[endpoint] = { ...sub, failures: sub.failures + 1 }
  }
  const ring = (endpoint: string, sub: Subscription, bell: string) => {
    if (pushedToday(endpoint) >= limits.pushesPerDay) return
    const spaced = spacing[endpoint] ?? { last: -SPACING_MS }
    if (now < spaced.last + SPACING_MS) spacing[endpoint] = { ...spaced, pending: bell }
    else send(endpoint, sub, bell)
  }
  const reply = (req: number, body: PushBody) => out.push({ kind: 'reply', req, body })

  if (event.kind === 'service') answers[event.endpoint] = event.answer
  else if (event.kind === 'tick') {
    now += event.seconds * 1000
    for (const endpoint of Object.keys(spacing).sort()) {
      const spaced = spacing[endpoint]
      if (spaced === undefined || now < spaced.last + SPACING_MS) continue
      const bell = spaced.pending
      const sub = live(endpoint)
      if (bell === undefined || sub === undefined) {
        delete spacing[endpoint]
        continue
      }
      spacing[endpoint] = { last: spaced.last }
      if (pushedToday(endpoint) < limits.pushesPerDay) send(endpoint, sub, bell)
    }
  } else {
    const { req, request } = event
    if (request.type === 'put') {
      reply(req, { type: 'stored' })
      if (!blobs.includes(request.id)) {
        blobs.push(request.id)
        if (request.bell)
          for (const endpoint of Object.keys(subs).sort()) {
            const sub = live(endpoint)
            if (sub?.tags.includes(request.tag)) ring(endpoint, sub, request.id)
          }
      }
    } else if (request.type === 'drop') {
      const endpoint = Object.keys(subs).find((e) => live(e)?.drop === request.drop)
      if (endpoint === undefined) reply(req, { type: 'error', error: 'unknown' })
      else {
        forget(endpoint)
        reply(req, { type: 'pushed', until: 0 })
      }
    } else {
      const { endpoint } = request
      if (adds.day !== day()) adds = { day: day(), count: 0, tags: 0 }
      const held = live(endpoint)
      const other = Object.keys(subs).find((e) => e !== endpoint && live(e)?.drop === request.drop)
      const tags = [...new Set(request.tags)]
      const inAll = Object.keys(subs).reduce((sum, e) => sum + (live(e)?.tags.length ?? 0), 0)
      if (endpoint === 'bad') reply(req, { type: 'error', error: 'malformed' })
      else if (adds.count >= limits.addsPerDay || adds.tags + tags.length > limits.tagsPerDay)
        reply(req, { type: 'error', error: 'limit' })
      else {
        adds = { ...adds, count: adds.count + 1, tags: adds.tags + tags.length }
        if ((held !== undefined && held.drop !== request.drop) || other !== undefined)
          reply(req, { type: 'error', error: 'taken' })
        else if (inAll - (held?.tags.length ?? 0) + tags.length > limits.maxTags)
          reply(req, { type: 'error', error: 'limit' })
        else {
          const until = now + request.seconds * 1000
          // An ended one with the same drop is gone, as the store replaces it.
          for (const e of Object.keys(subs)) if (subs[e]?.drop === request.drop) delete subs[e]
          subs[endpoint] = { drop: request.drop, tags, until, failures: 0 }
          reply(req, { type: 'pushed', until })
        }
      }
    }
  }
  return {
    state: { now, subs, spacing, blobs, adds, pushed, answers },
    out,
  }
}
