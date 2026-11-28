// The push registration's state machine (ADR-0068, Registration), one test per transition.
import { describe, expect, it } from 'vitest'
import {
  initialPush,
  isPushState,
  type PushState,
  RENEW_WHEN_LEFT_MS,
  type Registration,
  stepPush,
} from './push-state.ts'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 10, 29, 12)
const ENDPOINT = 'https://jmt17.google.com/fcm/send/abc'

const reg = (lighthouse: string, until = NOW + 14 * DAY): Registration => ({
  lighthouse,
  drop: `drop-${lighthouse}`,
  until,
})
const registered = (at: readonly Registration[] = [reg('one'), reg('two')]): PushState => ({
  phase: 'registered',
  endpoint: ENDPOINT,
  at,
  names: true,
})
const renewing = (fresh: boolean, at: readonly Registration[] = []): PushState => ({
  phase: 'renewing',
  ...(fresh ? {} : { endpoint: ENDPOINT }),
  fresh,
  at,
  names: true,
})

describe('the push registration', () => {
  it('starts off, and turning it on asks the browser', () => {
    expect(initialPush).toEqual({ phase: 'off', at: [], names: true })
    expect(stepPush(initialPush, { type: 'turn-on' })).toEqual({
      state: { phase: 'asking', at: [], names: true },
      actions: [{ type: 'ask' }],
    })
  })

  it('makes a new subscription once allowed, and goes back off if not', () => {
    const asking: PushState = { phase: 'asking', at: [], names: true }
    expect(stepPush(asking, { type: 'answered', granted: true })).toEqual({
      state: { phase: 'renewing', fresh: true, at: [], names: true },
      actions: [{ type: 'subscribe' }],
    })
    expect(stepPush(asking, { type: 'answered', granted: false })).toEqual({
      state: initialPush,
      actions: [],
    })
  })

  it('registers at the next look once subscribed', () => {
    const subscribed = stepPush(renewing(true), { type: 'subscribed', endpoint: ENDPOINT })
    expect(subscribed).toEqual({ state: renewing(false), actions: [] })
    expect(stepPush(subscribed.state, { type: 'registered', at: [reg('one')] })).toEqual({
      state: registered([reg('one')]),
      actions: [],
    })
    // Nowhere took it: it stays renewing, for the next look.
    expect(stepPush(subscribed.state, { type: 'registered', at: [] }).state).toEqual(
      renewing(false),
    )
  })

  it('renews when under half its 14 days remain, keeping its endpoint and drop values', () => {
    const soon = registered([reg('one', NOW + RENEW_WHEN_LEFT_MS - 1), reg('two')])
    expect(stepPush(soon, { type: 'due', now: NOW })).toEqual({
      state: { ...renewing(false, soon.at) },
      actions: [],
    })
    const later = registered([reg('one', NOW + RENEW_WHEN_LEFT_MS), reg('two')])
    expect(stepPush(later, { type: 'due', now: NOW })).toEqual({ state: later, actions: [] })
    // A renewal that took replaces what it renewed, and keeps the rest.
    const renewed = stepPush(renewing(false, soon.at), { type: 'registered', at: [reg('one')] })
    expect(renewed.state).toEqual(registered([reg('one'), reg('two')]))
  })

  it('makes a new subscription and key when a Lighthouse it’s at leaves the list', () => {
    const at = [reg('one'), reg('two')]
    expect(stepPush(registered(at), { type: 'list', lighthouses: ['one', 'three'] })).toEqual({
      state: renewing(true),
      actions: [{ type: 'drop', at: [reg('one')] }, { type: 'subscribe' }],
    })
    // Both still listed: nothing changes.
    const kept = stepPush(registered(at), { type: 'list', lighthouses: ['two', 'one'] })
    expect(kept).toEqual({ state: registered(at), actions: [] })
    // While renewing too.
    expect(stepPush(renewing(false, at), { type: 'list', lighthouses: ['two'] }).state).toEqual(
      renewing(true),
    )
  })

  it('makes a new subscription when the browser lost the old one', () => {
    expect(stepPush(registered(), { type: 'lost' })).toEqual({
      state: renewing(true),
      actions: [{ type: 'drop', at: [reg('one'), reg('two')] }, { type: 'subscribe' }],
    })
  })

  it('is turned off by junk, and makes a new subscription when Pigeon opens', () => {
    const junked: PushState = { phase: 'junked', at: [], names: true }
    expect(stepPush(registered(), { type: 'junked' })).toEqual({ state: junked, actions: [] })
    expect(stepPush(renewing(false), { type: 'junked' }).state).toEqual(junked)
    expect(stepPush(junked, { type: 'opened', granted: true })).toEqual({
      state: renewing(true),
      actions: [{ type: 'subscribe' }],
    })
    // Notifications were blocked meanwhile: it goes off.
    expect(stepPush(junked, { type: 'opened', granted: false })).toEqual({
      state: initialPush,
      actions: [],
    })
    // An open while not junked changes nothing.
    expect(stepPush(registered(), { type: 'opened', granted: true }).state).toEqual(registered())
  })

  it('turns off from anywhere, dropping where it was and unsubscribing', () => {
    expect(stepPush(registered(), { type: 'turn-off' })).toEqual({
      state: initialPush,
      actions: [{ type: 'drop', at: [reg('one'), reg('two')] }, { type: 'unsubscribe' }],
    })
    for (const from of [
      { phase: 'asking', at: [], names: true } as PushState,
      renewing(true),
      { phase: 'junked', at: [], names: true } as PushState,
    ])
      expect(stepPush(from, { type: 'turn-off' })).toEqual({
        state: initialPush,
        actions: [{ type: 'unsubscribe' }],
      })
    expect(stepPush(initialPush, { type: 'turn-off' })).toEqual({
      state: initialPush,
      actions: [],
    })
  })

  it('keeps Show Names through every change, and turning it on again starts afresh', () => {
    const quiet = { ...registered(), names: false }
    expect(stepPush(registered(), { type: 'names', on: false })).toEqual({
      state: quiet,
      actions: [],
    })
    expect(stepPush(quiet, { type: 'turn-off' }).state).toEqual({ ...initialPush, names: false })
    expect(stepPush(quiet, { type: 'lost' }).state.names).toBe(false)
  })

  it('ignores what doesn’t apply where it is', () => {
    const cases: [PushState, Parameters<typeof stepPush>[1]][] = [
      [initialPush, { type: 'answered', granted: true }],
      [initialPush, { type: 'subscribed', endpoint: ENDPOINT }],
      [initialPush, { type: 'registered', at: [reg('one')] }],
      [initialPush, { type: 'junked' }],
      [initialPush, { type: 'lost' }],
      [initialPush, { type: 'list', lighthouses: [] }],
      [registered(), { type: 'turn-on' }],
      [registered(), { type: 'answered', granted: true }],
      [registered(), { type: 'subscribed', endpoint: 'https://other.google.com/x' }],
      [renewing(true), { type: 'registered', at: [reg('one')] }],
    ]
    for (const [state, event] of cases)
      expect(stepPush(state, event)).toEqual({ state, actions: [] })
  })

  it('reads back only a state of its own shape', () => {
    expect(isPushState(registered())).toBe(true)
    expect(isPushState(renewing(true))).toBe(true)
    expect(isPushState(initialPush)).toBe(true)
    expect(isPushState({ ...registered(), phase: 'on' })).toBe(false)
    expect(isPushState({ ...registered(), at: [{ lighthouse: 'one' }] })).toBe(false)
    expect(isPushState({ ...registered(), endpoint: 7 })).toBe(false)
    expect(isPushState({ ...registered(), names: 'yes' })).toBe(false)
    expect(isPushState(undefined)).toBe(false)
  })
})
