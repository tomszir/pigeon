import { describe, expect, it } from 'vitest'
import { PUSH_TRACE_LIMITS, randomPushTrace } from './push-conformance.ts'
import { emptyPushState, type PushState, pushStep } from './push-reference.ts'

/** Which parts of the subscription lifecycle 200 traces reach, counted from the reference. */
function reached(): Record<string, number> {
  const seen: Record<string, number> = {}
  const count = (what: string) => {
    seen[what] = (seen[what] ?? 0) + 1
  }
  for (let seed = 1; seed <= 200; seed++) {
    let state: PushState = emptyPushState()
    const traced = randomPushTrace(seed, 80)
    for (const { event, out } of traced) {
      const before = state
      state = pushStep(state, event, PUSH_TRACE_LIMITS).state
      const live = (s: PushState, e: string) => (s.subs[e]?.until ?? 0) > s.now
      for (const o of out) {
        if (o.kind === 'push') count(event.kind === 'tick' ? 'spaced push sent' : 'push sent')
        if (o.kind === 'reply' && o.body.type === 'error') count(`refused ${o.body.error}`)
        if (o.kind === 'reply' && o.body.type === 'pushed' && o.body.until === 0) count('dropped')
      }
      if (event.kind === 'frame' && event.request.type === 'add') {
        const e = event.request.endpoint
        const refused = out.some(
          (o) => o.kind === 'reply' && o.body.type === 'error' && o.body.error === 'limit',
        )
        const today = before.adds.day === Math.floor(before.now / 86_400_000)
        if (refused && today && before.adds.count < PUSH_TRACE_LIMITS.addsPerDay) {
          const named = before.adds.tags + new Set(event.request.tags).size
          if (named > PUSH_TRACE_LIMITS.tagsPerDay) count('refused tag prints')
        }
        if (live(before, e) && out.some((o) => o.kind === 'reply' && o.body.type === 'pushed'))
          count('replaced')
        else if (out.some((o) => o.kind === 'reply' && o.body.type === 'pushed'))
          count('registered')
      }
      if (
        event.kind === 'frame' &&
        event.request.type === 'put' &&
        before.blobs.includes(event.request.id)
      )
        count('retried put')
      for (const e of Object.keys(before.subs)) {
        if (live(before, e) && !live(state, e) && state.subs[e] !== undefined) count('expired')
        if (live(before, e) && state.subs[e] === undefined && event.kind !== 'frame') {
          const pushes = out.filter((o) => o.kind === 'push' && o.endpoint === e)
          if (pushes.length > 0 && (before.subs[e]?.failures ?? 0) >= 4) count('failed out')
          else if (pushes.length > 0) count('gone')
        }
        if (live(before, e) && state.subs[e] === undefined && event.kind === 'frame') {
          if (event.request.type === 'put' && (before.subs[e]?.failures ?? 0) >= 4)
            count('failed out')
          else if (event.request.type === 'put') count('gone')
        }
        const was = before.spacing[e]?.pending
        const now = state.spacing[e]?.pending
        if (was !== undefined && now !== undefined && was !== now) count('pending replaced')
      }
    }
  }
  return seen
}

describe('the push traces', () => {
  it('reach every part of the subscription lifecycle', () => {
    const seen = reached()
    for (const part of [
      'registered',
      'replaced',
      'push sent',
      'spaced push sent',
      'pending replaced',
      'expired',
      'dropped',
      'gone',
      'failed out',
      'retried put',
      'refused malformed',
      'refused limit',
      'refused tag prints',
      'refused taken',
      'refused unknown',
    ])
      expect(seen[part] ?? 0, `${part} in ${JSON.stringify(seen)}`).toBeGreaterThan(5)
  })
})
