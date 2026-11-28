// The Node Lighthouse's push, end to end apart from the network: what a registration is refused
// for, how long it's held, that it outlives a restart, and that a put's reply never waits on a
// push service. The lifecycle itself is checked against the model (push-conformance.test.ts).
import { createECDH, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  base32Decode,
  base32Encode,
  base64Encode,
  base64UrlEncode,
  encodeRequest,
  LIGHTHOUSE_PROTOCOL,
  type LighthouseRequest,
  MAX_MAIL_MS,
  utf8Encode,
} from '@pigeon/core'
import { fakeCrypto, fakeSigner } from '@pigeon/core/testing'
import { createLighthouse, DEFAULT_PUSH_SERVICES, type PushPlatform } from '@pigeon/lighthouse'
import { describe, expect, it } from 'vitest'
import { createNodePushPlatform, type PushFetch } from '../platform/web-push.ts'
import { createSqliteStore } from '../store/sqlite-store.ts'

const NOW = Date.UTC(2026, 10, 28, 12)
const ENDPOINT = 'https://jmt17.google.com/fcm/send/device'
const vapid = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const jwk = vapid.publicKey.export({ format: 'jwk' })
const KEY = base64UrlEncode(
  new Uint8Array([
    4,
    ...Buffer.from(jwk.x ?? '', 'base64url'),
    ...Buffer.from(jwk.y ?? '', 'base64url'),
  ]),
)
const browser = createECDH('prime256v1')
browser.generateKeys()
const part = (value: unknown) => base64UrlEncode(utf8Encode(JSON.stringify(value)))
const tokens = (count = 14, origin = 'https://jmt17.google.com', ahead = -60) =>
  Array.from({ length: count }, (_, day) => {
    const input = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: origin, exp: NOW / 1000 + 86_400 * (day + 1) + ahead, sub: 'https://pigeon.tomszir.com' })}`
    const sig = sign('sha256', Buffer.from(input), {
      key: vapid.privateKey,
      dsaEncoding: 'ieee-p1363',
    })
    return `${input}.${base64UrlEncode(new Uint8Array(sig))}`
  })
const key = (n: number) => base32Encode(new Uint8Array(32).fill(n))
const hash = async (value: string) => {
  const raw = base32Decode(value)
  return base32Encode(await fakeCrypto.sha256(raw.ok ? raw.value : new Uint8Array()))
}
const TAG = key(1)

async function pushAdd(fields: Record<string, unknown> = {}) {
  return {
    type: 'push-add',
    endpoint: ENDPOINT,
    keys: {
      p256dh: base64UrlEncode(new Uint8Array(browser.getPublicKey())),
      auth: base64UrlEncode(new Uint8Array(16).fill(3)),
    },
    vapid: { key: KEY, tokens: tokens() },
    tags: [TAG.slice(0, 12)],
    seconds: 14 * 86_400,
    drop: await hash(key(9)),
    ...fields,
  } as unknown as LighthouseRequest
}
const put = (n: number, bell = true): LighthouseRequest => ({
  type: 'put',
  tag: TAG,
  blob: base64Encode(new Uint8Array([n])),
  expires: NOW + MAX_MAIL_MS / 2,
  drops: [key(2)],
  ...(bell ? { bell: base64Encode(utf8Encode('the bell')) } : {}),
})

function lighthouseWith(
  platform: PushPlatform | undefined,
  path = ':memory:',
  clock = { now: NOW },
) {
  const store = createSqliteStore(path)
  const lighthouse = createLighthouse({
    signer: fakeSigner('lighthouse'),
    crypto: fakeCrypto,
    store,
    now: () => clock.now,
    name: 'Push',
    software: { name: 'pigeon-lighthouse', version: '0.0.0' },
    push:
      platform === undefined
        ? undefined
        : { store: store.push, platform, services: DEFAULT_PUSH_SERVICES },
  })
  let req = 1
  const connection = lighthouse.connect('203.0.113.9')
  const ask = async (request: LighthouseRequest) => {
    req += 1
    const reply = await connection.receive(encodeRequest({ req, request }))
    return (JSON.parse(reply ?? '{}') as { reply: Record<string, unknown> }).reply
  }
  const hello = connection.receive(
    encodeRequest({
      req: 1,
      request: { type: 'hello', protocol: LIGHTHOUSE_PROTOCOL, nonce: key(7) },
    }),
  )
  return { lighthouse, store, ask, hello }
}

function recording(status = 201) {
  const sent: { url: string; body: Uint8Array }[] = []
  const fetch: PushFetch = async (url, init) => {
    sent.push({ url, body: init.body })
    return { status }
  }
  return { sent, platform: createNodePushPlatform({ fetch }) }
}

describe('push at the Node Lighthouse', () => {
  it('holds a registration until the sooner of its seconds and its last token', async () => {
    const { ask, hello } = lighthouseWith(recording().platform)
    await hello
    expect(await ask(await pushAdd({ seconds: 3600 }))).toEqual({
      type: 'pushed',
      until: NOW + 3_600_000,
    })
    expect(await ask(await pushAdd({ vapid: { key: KEY, tokens: tokens(2) } }))).toEqual({
      type: 'pushed',
      until: NOW + 2 * 86_400_000 - 60_000,
    })
  })

  it('pushes a bell to the endpoint, encrypted and padded, once its put is answered', async () => {
    const { sent, platform } = recording()
    const { lighthouse, ask, hello } = lighthouseWith(platform)
    await hello
    await ask(await pushAdd())
    expect(await ask(put(1))).toMatchObject({ type: 'stored' })
    await lighthouse.settled()
    expect(sent.map((s) => [s.url, s.body.length])).toEqual([[ENDPOINT, 4096]])
    // A put without a bell, and a sender's retry, push nothing.
    await ask(put(2, false))
    await ask(put(1))
    await lighthouse.settled()
    expect(sent.length).toBe(1)
  })

  it('holds a bell until a token signed by a clock ahead is due', async () => {
    const { sent, platform } = recording()
    const clock = { now: NOW }
    const { lighthouse, ask, hello } = lighthouseWith(platform, ':memory:', clock)
    await hello
    // Signed by a device clock four minutes ahead: the first exp is a day and four minutes off.
    const early = { vapid: { key: KEY, tokens: tokens(14, 'https://jmt17.google.com', 240) } }
    expect(await ask(await pushAdd(early))).toMatchObject({ type: 'pushed' })
    await ask(put(1))
    await lighthouse.settled()
    await lighthouse.pushes()
    expect(sent.length).toBe(0)
    clock.now += 4 * 60_000 + 1000
    await lighthouse.pushes()
    expect(sent.length).toBe(1)
  })

  it("answers a put while a push service hasn't", async () => {
    const platform: PushPlatform = { ...recording().platform, send: () => new Promise(() => {}) }
    const { ask, hello } = lighthouseWith(platform)
    await hello
    await ask(await pushAdd())
    expect(await ask(put(1))).toMatchObject({ type: 'stored' })
  })

  it('refuses a registration it could not push to, or with push off', async () => {
    const { ask, hello } = lighthouseWith(recording().platform)
    await hello
    const offCurve = new Uint8Array(browser.getPublicKey())
    offCurve[64] = (offCurve[64] ?? 0) ^ 1
    for (const fields of [
      { endpoint: 'https://push.example.com/x' },
      { endpoint: 'https://fcm.googleapis.com/fcm/send/x' },
      { vapid: { key: KEY, tokens: [...tokens(3).slice(0, 2), tokens(1)[0]] } },
      { keys: { p256dh: base64UrlEncode(offCurve), auth: base64UrlEncode(new Uint8Array(16)) } },
    ])
      expect(await ask(await pushAdd(fields)), JSON.stringify(fields).slice(0, 80)).toEqual({
        type: 'error',
        error: 'malformed',
      })
    const off = lighthouseWith(undefined)
    await off.hello
    expect(await off.ask(await pushAdd())).toEqual({ type: 'error', error: 'malformed' })
    expect(await off.ask({ type: 'push-drop', key: key(9) })).toEqual({
      type: 'error',
      error: 'malformed',
    })
  })

  it('lets only the drop value replace or remove a registration', async () => {
    const { ask, hello } = lighthouseWith(recording().platform)
    await hello
    await ask(await pushAdd())
    expect(await ask(await pushAdd({ drop: await hash(key(8)) }))).toEqual({
      type: 'error',
      error: 'taken',
    })
    expect(await ask({ type: 'push-drop', key: key(8) })).toEqual({
      type: 'error',
      error: 'unknown',
    })
    expect(await ask({ type: 'push-drop', key: key(9) })).toEqual({ type: 'pushed', until: 0 })
    expect(await ask({ type: 'push-drop', key: key(9) })).toEqual({
      type: 'error',
      error: 'unknown',
    })
  })

  it('keeps registrations across a restart', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'lh-push-')), 'push.sqlite')
    const first = lighthouseWith(recording().platform, path)
    await first.hello
    await first.ask(await pushAdd())
    first.store.close()
    const { sent, platform } = recording()
    const again = lighthouseWith(platform, path)
    await again.hello
    await again.ask(put(1))
    await again.lighthouse.settled()
    expect(sent.length).toBe(1)
    again.store.close()
  })
})
