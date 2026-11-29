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
const SOURCES = 'sources-1'
const registered = (at: readonly Registration[] = [reg('one'), reg('two')]): PushState => ({
  phase: 'registered',
  endpoint: ENDPOINT,
  at,
  names: true,
  sources: SOURCES,
})
const took = (at: readonly Registration[]) =>
  ({ type: 'registered', at, sources: SOURCES, now: NOW }) as const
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

  it('registers at the next look once subscribed, keeping each Lighthouse before it’s asked', () => {
    const subscribed = stepPush(renewing(true), { type: 'subscribed', endpoint: ENDPOINT })
    expect(subscribed).toEqual({ state: renewing(false), actions: [] })
    // Kept with its drop value from the moment it's sent the endpoint, answered or not.
    const sent = stepPush(subscribed.state, {
      type: 'sending',
      lighthouse: 'one',
      drop: 'drop-one',
    })
    expect(sent.state).toEqual(renewing(false, [reg('one', 0)]))
    expect(
      stepPush(sent.state, { type: 'sending', lighthouse: 'one', drop: 'other' }).state,
    ).toEqual(sent.state)
    expect(stepPush(sent.state, took([reg('one')]))).toEqual({
      state: registered([reg('one')]),
      actions: [],
    })
    // Nowhere took it: it stays renewing, for the next look, still knowing who was sent it.
    expect(stepPush(sent.state, took([])).state).toEqual(renewing(false, [reg('one', 0)]))
  })

  it('renews when under half the latest registration’s 14 days remain', () => {
    const soon = registered([reg('one', NOW + RENEW_WHEN_LEFT_MS - 1), reg('two', NOW + DAY)])
    expect(stepPush(soon, { type: 'due', now: NOW })).toEqual({
      state: { ...soon, phase: 'renewing', fresh: false },
      actions: [],
    })
    // One Lighthouse renewed lately is enough: another being down doesn't make every look renew.
    const later = registered([reg('one', NOW + RENEW_WHEN_LEFT_MS), reg('two', NOW + DAY)])
    expect(stepPush(later, { type: 'due', now: NOW })).toEqual({ state: later, actions: [] })
    // A renewal that took replaces what it renewed, and keeps the rest.
    const renewed = stepPush({ ...soon, phase: 'renewing', fresh: false }, took([reg('one')]))
    expect(renewed.state).toEqual(registered([reg('one'), reg('two', NOW + DAY)]))
  })

  it('forgets a registration that ran out, and starts afresh once all have', () => {
    const one = registered([reg('one'), reg('two', NOW - 1)])
    expect(stepPush(one, { type: 'due', now: NOW }).state).toEqual(registered([reg('one')]))
    // Closed past every end, as after 14 days: a new key and subscription.
    expect(stepPush(registered([reg('one', NOW - 1)]), { type: 'due', now: NOW })).toEqual({
      state: renewing(true),
      actions: [{ type: 'subscribe' }],
    })
    // One sent and never answered isn't forgotten: it may hold the endpoint.
    const waiting = renewing(false, [reg('one', 0)])
    expect(stepPush(waiting, { type: 'due', now: NOW })).toEqual({ state: waiting, actions: [] })
  })

  it('renews when the sources whose tags it registered change', () => {
    expect(stepPush(registered(), { type: 'sources', key: SOURCES })).toEqual({
      state: registered(),
      actions: [],
    })
    expect(stepPush(registered(), { type: 'sources', key: 'sources-2' })).toEqual({
      state: { ...registered(), phase: 'renewing', fresh: false },
      actions: [],
    })
    // The renewal names the new ones.
    const renewing2 = { ...registered(), phase: 'renewing' as const, fresh: false }
    expect(
      stepPush(renewing2, { type: 'registered', at: [reg('one')], sources: 'sources-2', now: NOW })
        .state.sources,
    ).toBe('sources-2')
  })

  it('makes a new subscription and key when a Lighthouse it’s at, or was sent to, leaves the list', () => {
    const at = [reg('one'), reg('two')]
    expect(stepPush(registered(at), { type: 'list', lighthouses: ['one', 'three'] })).toEqual({
      state: renewing(true),
      actions: [{ type: 'drop', at: [reg('one')] }, { type: 'subscribe' }],
    })
    // Both still listed: nothing changes.
    const kept = stepPush(registered(at), { type: 'list', lighthouses: ['two', 'one'] })
    expect(kept).toEqual({ state: registered(at), actions: [] })
    // While renewing too, and for one that was sent the endpoint and never answered.
    expect(stepPush(renewing(false, at), { type: 'list', lighthouses: ['two'] }).state).toEqual(
      renewing(true),
    )
    expect(
      stepPush(renewing(false, [reg('three', 0)]), { type: 'list', lighthouses: ['one'] }).state,
    ).toEqual(renewing(true))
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

  it('turns off from anywhere, unsubscribing first, then dropping where it was', () => {
    expect(stepPush(registered(), { type: 'turn-off' })).toEqual({
      state: initialPush,
      actions: [{ type: 'unsubscribe' }, { type: 'drop', at: [reg('one'), reg('two')] }],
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
      [initialPush, took([reg('one')])],
      [initialPush, { type: 'sending', lighthouse: 'one', drop: 'x' }],
      [initialPush, { type: 'sources', key: 'other' }],
      [initialPush, { type: 'due', now: NOW }],
      [initialPush, { type: 'junked' }],
      [initialPush, { type: 'lost' }],
      [initialPush, { type: 'list', lighthouses: [] }],
      [registered(), { type: 'turn-on' }],
      [registered(), { type: 'answered', granted: true }],
      [registered(), { type: 'subscribed', endpoint: 'https://other.google.com/x' }],
      [renewing(true), took([reg('one')])],
      [renewing(true), { type: 'sending', lighthouse: 'one', drop: 'x' }],
      [renewing(false), { type: 'sources', key: 'other' }],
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
    expect(isPushState({ ...registered(), sources: 7 })).toBe(false)
    expect(isPushState(undefined)).toBe(false)
  })
})
