// @vitest-environment node
// The push registration (apps/messenger/service/push.ts), with the browser's real push key and
// tokens. The push registration against Lighthouses that check each push-add as a real one does: its
// shape by the protocol's parser, its tokens by the Lighthouse's own check.
import {
  base32Decode,
  base32Encode,
  base64UrlDecode,
  base64UrlEncode,
  type LighthouseAddress,
  type LighthouseClient,
  type LighthouseReply,
  type LighthouseRequest,
  parseRequest,
} from '@pigeon/core'
import { fakeCrypto, fakeSigner } from '@pigeon/core/testing'
import { checkTokens } from '@pigeon/lighthouse'
import { describe, expect, it, vi } from 'vitest'
import { createPush, isPushKey } from '../apps/messenger/service/push.ts'
import { PUSH_KEYS } from '../apps/messenger/service/push-table.ts'
import type { PushDevice, PushSubscriptionKeys } from '../platform/push/push.ts'
import { audienceOf, generatePushKey, signTokens } from '../platform/push/vapid-tokens.ts'
import { createMemoryStore } from '../platform/storage/memory-storage.ts'

const DAY = 24 * 60 * 60 * 1000
const NOON = Date.UTC(2026, 10, 29, 12)
const TAGS = ['abcdefghijkl', 'mnopqrstuvwx']

const address = (name: string): LighthouseAddress => ({
  id: fakeSigner(name).id,
  name,
  url: `wss://${name}.example/`,
})

const verify = async (key: Uint8Array, data: Uint8Array, signature: Uint8Array) => {
  const imported = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(key),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    imported,
    new Uint8Array(signature),
    new Uint8Array(data),
  )
}

function setup(options: { granted?: boolean; allowed?: boolean; malformed?: string[] } = {}) {
  let now = NOON
  let granted = options.granted ?? true
  let allowed = options.allowed ?? true
  let n = 0
  let subscription: PushSubscriptionKeys | undefined
  const device = {
    support: () => 'yes' as const,
    granted: () => granted,
    ask: vi.fn(async () => granted),
    subscribe: vi.fn(async () => {
      n += 1
      subscription = {
        endpoint: `https://jmt17.google.com/fcm/send/sub-${n}`,
        p256dh: base64UrlEncode(new Uint8Array(65).fill(n).fill(4, 0, 1)),
        auth: base64UrlEncode(new Uint8Array(16).fill(n)),
      }
      return subscription
    }),
    current: vi.fn(async () => subscription),
    unsubscribe: vi.fn(async () => {
      subscription = undefined
    }),
    closeNotifications: vi.fn(async () => undefined),
  } satisfies PushDevice
  const requests: { lighthouse: string; request: LighthouseRequest }[] = []
  const problems: string[] = []
  const client = (lighthouse: LighthouseAddress): LighthouseClient =>
    ({
      request: async (request: LighthouseRequest) => {
        requests.push({ lighthouse: lighthouse.name, request })
        const reply = (value: LighthouseReply) => ({ ok: true as const, value })
        if (options.malformed?.includes(lighthouse.name))
          return reply({ type: 'error', error: 'malformed' })
        if (request.type === 'push-drop') return reply({ type: 'pushed', until: 0 })
        if (request.type !== 'push-add') return reply({ type: 'error', error: 'malformed' })
        // As a Lighthouse reads it: the frame's shape, then every token.
        const parsed = parseRequest(JSON.stringify({ req: 1, request }))
        const key = base64UrlDecode(request.vapid.key)
        const tokens =
          key.ok &&
          (await checkTokens(
            request.vapid.tokens,
            key.value,
            audienceOf(request.endpoint),
            now,
            verify,
          ))
        if (!parsed.ok || !tokens) {
          problems.push(`${lighthouse.name}: ${parsed.ok ? 'tokens' : 'shape'}`)
          return reply({ type: 'error', error: 'malformed' })
        }
        return reply({ type: 'pushed', until: now + request.seconds * 1000 })
      },
    }) as unknown as LighthouseClient
  let list = [address('one'), address('two'), address('three')]
  const store = createMemoryStore()
  const keys: CryptoKey[] = []
  const push = createPush({
    store,
    device,
    crypto: fakeCrypto,
    now: () => now,
    random: (length) => new Uint8Array(length).fill(++n % 250),
    client,
    lighthouses: () => list,
    allowed: () => allowed,
    newKey: async () => {
      const key = await generatePushKey()
      keys.push(key.privateKey)
      return key
    },
    sign: (key, endpoint, at) => signTokens(key, endpoint, 'https://pigeon.tomszir.com', at),
  })
  const adds = () => requests.filter((entry) => entry.request.type === 'push-add')
  const drops = () => requests.filter((entry) => entry.request.type === 'push-drop')
  return {
    push,
    device,
    store,
    requests,
    problems,
    adds,
    drops,
    keys,
    look: (complete = list) => push.looked(complete, async () => TAGS),
    tick: (ms: number) => (now += ms),
    setList: (next: LighthouseAddress[]) => (list = next),
    setGranted: (on: boolean) => (granted = on),
    setAllowed: (on: boolean) => (allowed = on),
    lose: () => (subscription = undefined),
  }
}

const sha = async (value: string) => {
  const bytes = base32Decode(value)
  if (!bytes.ok) throw new Error('not base32')
  return base32Encode(await fakeCrypto.sha256(bytes.value))
}

describe('push registration', () => {
  it('asks the browser before anything is awaited, then subscribes with a new key', async () => {
    const { push, device } = setup()
    const turning = push.turnOn()
    // Straight from the tap: Safari asks only then.
    expect(device.ask).toHaveBeenCalledOnce()
    await turning
    expect(device.subscribe).toHaveBeenCalledOnce()
    expect(push.state()).toMatchObject({ phase: 'renewing', fresh: false })
  })

  it('keeps only a push key whose private half can’t be read', async () => {
    const key = await generatePushKey()
    expect(isPushKey(key)).toBe(true)
    expect(isPushKey({ ...key, publicKey: new Uint8Array(65) })).toBe(false)
    expect(isPushKey({ privateKey: 'key', publicKey: key.publicKey })).toBe(false)
  })

  it('goes back off when notifications aren’t allowed', async () => {
    const { push, device } = setup({ granted: false })
    await push.turnOn()
    expect(device.subscribe).not.toHaveBeenCalled()
    expect(push.state().phase).toBe('off')
  })

  it('registers at two of your Lighthouses after a look, each with its own drop value', async () => {
    const { push, adds, problems, look, store } = setup()
    await push.turnOn()
    await look()
    expect(problems).toEqual([])
    expect(adds().map((entry) => entry.lighthouse)).toEqual(['one', 'two'])
    const state = push.state()
    expect(state.phase).toBe('registered')
    expect(state.at.map((entry) => entry.lighthouse)).toEqual([
      address('one').id,
      address('two').id,
    ])
    const [one, two] = state.at
    expect(one?.drop).not.toBe(two?.drop)
    for (const [i, entry] of adds().entries()) {
      const request = entry.request as Extract<LighthouseRequest, { type: 'push-add' }>
      expect(request.tags).toEqual(TAGS)
      expect(request.vapid.tokens).toHaveLength(14)
      expect(request.drop).toBe(await sha(state.at[i]?.drop ?? ''))
      expect(request.seconds).toBe(14 * 24 * 60 * 60)
    }
    expect(await store.get(PUSH_KEYS.state)).toEqual(state)
  })

  it('registers only where the look read to the end', async () => {
    const { push, adds, look } = setup()
    await push.turnOn()
    await look([address('three')])
    expect(adds().map((entry) => entry.lighthouse)).toEqual(['three'])
  })

  it('renews when under half its days are left, at the same Lighthouses with the same drops', async () => {
    const { push, adds, look, tick } = setup()
    await push.turnOn()
    await look()
    const first = push.state()
    tick(6 * DAY)
    await look()
    expect(adds()).toHaveLength(2)
    tick(DAY + 1)
    await look()
    expect(adds()).toHaveLength(4)
    const renewed = push.state()
    expect(renewed.endpoint).toBe(first.endpoint)
    expect(renewed.at.map((entry) => entry.drop)).toEqual(first.at.map((entry) => entry.drop))
    expect(renewed.at[0]?.until).toBeGreaterThan(first.at[0]?.until ?? 0)
  })

  it('starts afresh when a Lighthouse it’s at leaves the list', async () => {
    const { push, device, adds, drops, look, setList } = setup()
    await push.turnOn()
    await look()
    const before = push.state()
    setList([address('one'), address('three')])
    await push.retain([address('one'), address('three')])
    // Dropped at the one still listed, never contacting the one taken off.
    expect(drops().map((entry) => entry.lighthouse)).toEqual(['one'])
    expect(device.subscribe).toHaveBeenCalledTimes(2)
    await look()
    const after = push.state()
    expect(after.endpoint).not.toBe(before.endpoint)
    expect(
      adds()
        .slice(2)
        .map((entry) => entry.lighthouse),
    ).toEqual(['one', 'three'])
    expect(after.at.map((entry) => entry.drop)).not.toContain(before.at[0]?.drop)
  })

  it('passes over a Lighthouse from before push for an hour, and asks the next', async () => {
    const { push, adds, look, tick } = setup({ malformed: ['one'] })
    await push.turnOn()
    await look()
    expect(push.state().at.map((entry) => entry.lighthouse)).toEqual([
      address('two').id,
      address('three').id,
    ])
    await push.turnOff()
    await push.turnOn()
    await look()
    // Not asked again within the hour.
    expect(adds().filter((entry) => entry.lighthouse === 'one')).toHaveLength(1)
    tick(60 * 60 * 1000 + 1)
    await push.turnOff()
    await push.turnOn()
    await look()
    expect(adds().filter((entry) => entry.lighthouse === 'one')).toHaveLength(2)
  })

  it('turns off by dropping where it was, unsubscribing and forgetting its key', async () => {
    const { push, device, drops, look, store } = setup()
    await push.turnOn()
    await look()
    const at = push.state().at
    await push.turnOff()
    expect(drops().map((entry) => (entry.request as { key: string }).key)).toEqual(
      at.map((entry) => entry.drop),
    )
    expect(device.unsubscribe).toHaveBeenCalled()
    expect(await store.get(PUSH_KEYS.key)).toBeUndefined()
    expect(push.state().phase).toBe('off')
  })

  it('makes a new subscription, unasked, when Pigeon opens after junk turned it off', async () => {
    const { push, device, store, look } = setup()
    await push.turnOn()
    await look()
    // The worker unsubscribed and said so.
    await device.unsubscribe()
    await store.set(PUSH_KEYS.junked, true)
    const again = setup()
    await again.store.set(PUSH_KEYS.state, push.state())
    await again.store.set(PUSH_KEYS.junked, true)
    await again.push.start()
    expect(again.device.ask).not.toHaveBeenCalled()
    expect(again.device.subscribe).toHaveBeenCalledOnce()
    expect(await again.store.get(PUSH_KEYS.junked)).toBeUndefined()
    await again.look()
    expect(again.push.state().phase).toBe('registered')
  })

  it('starts afresh when the browser lost the subscription', async () => {
    const { push, device, look, lose, adds } = setup()
    await push.turnOn()
    await look()
    lose()
    await push.start()
    expect(device.subscribe).toHaveBeenCalledTimes(2)
    await look()
    expect(adds()).toHaveLength(4)
    expect(push.state().phase).toBe('registered')
  })

  it('registers nowhere while relay-only is on, and turns off on opening then', async () => {
    const { push, adds, look, setAllowed } = setup()
    setAllowed(false)
    await push.turnOn()
    expect(push.state().phase).toBe('off')
    setAllowed(true)
    await push.turnOn()
    setAllowed(false)
    await look()
    expect(adds()).toEqual([])
    await push.start()
    expect(push.state().phase).toBe('off')
  })

  it('turns off on opening when notifications were blocked since', async () => {
    const { push, look, setGranted, device } = setup()
    await push.turnOn()
    await look()
    setGranted(false)
    await push.start()
    expect(push.state().phase).toBe('off')
    expect(device.unsubscribe).toHaveBeenCalled()
  })
})
