// The Node Lighthouse against the push conformance suite (`@pigeon/lighthouse/push-conformance`):
// the Lighthouse, its SQLite store, real VAPID tokens and a push service that answers as the
// trace says, driven by a clock, must reply and push what the reference does, for every event.
import { createECDH, generateKeyPairSync, sign } from 'node:crypto'
import {
  base32Decode,
  base32Encode,
  base64Encode,
  base64UrlEncode,
  encodeRequest,
  LIGHTHOUSE_PROTOCOL,
  MAX_MAIL_MS,
  PUSH_PRINT,
  utf8Decode,
  utf8Encode,
} from '@pigeon/core'
import { fakeCrypto, fakeSigner } from '@pigeon/core/testing'
import {
  createLighthouse,
  DEFAULT_LIMITS,
  DEFAULT_PUSH_SERVICES,
  type Limits,
  type PushPlatform,
} from '@pigeon/lighthouse'
import {
  type Answer,
  conformPush,
  PUSH_TRACE_LIMITS,
  type PushBody,
  type PushOutput,
  type PushSubject,
} from '@pigeon/lighthouse/push-conformance'
import { describe, expect, it } from 'vitest'
import { createNodePushPlatform } from '../platform/web-push.ts'
import { createSqliteStore } from '../store/sqlite-store.ts'

const MANY = 1_000_000
const DAY = 24 * 60 * 60 * 1000
/** Traces start at the start of a UTC day, so their days are the Lighthouse's. */
const START = Date.UTC(2026, 10, 1)
const ORIGIN = 'https://fcm.googleapis.com'

const LIMITS: Limits = {
  ...DEFAULT_LIMITS,
  framesPerMinute: MANY,
  framesPerMinutePer48: MANY,
  readsPerMinute: MANY,
  readsPerMinutePer48: MANY,
  putsPerHour: MANY,
  putsPerHourPer48: MANY,
  totalPutsPerHour: MANY,
  bytesPerHour: MANY,
  blobsPerTagPerDay: MANY,
  pushAddsPerDay: PUSH_TRACE_LIMITS.addsPerDay,
  pushAddsPerDayPer48: MANY,
  pushTagsPerDay: PUSH_TRACE_LIMITS.tagsPerDay,
  pushTagsPerDayPer48: MANY,
  maxPushTags: PUSH_TRACE_LIMITS.maxTags,
  pushesPerDay: PUSH_TRACE_LIMITS.pushesPerDay,
}

/** The device's push key, and each endpoint's browser keys. */
const vapid = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const vapidJwk = vapid.publicKey.export({ format: 'jwk' })
const VAPID_KEY = base64UrlEncode(
  new Uint8Array([
    4,
    ...Buffer.from(vapidJwk.x ?? '', 'base64url'),
    ...Buffer.from(vapidJwk.y ?? '', 'base64url'),
  ]),
)
const browser = createECDH('prime256v1')
browser.generateKeys()
const P256DH = base64UrlEncode(new Uint8Array(browser.getPublicKey()))
const AUTH = base64UrlEncode(new Uint8Array(16).fill(9))

const part = (value: unknown) => base64UrlEncode(utf8Encode(JSON.stringify(value)))

/** 14 tokens for `origin` signed at `now`, the first ending a second short of a day ahead. */
function vapidTokens(now: number, origin = ORIGIN, count = 14): string[] {
  const first = Math.floor(now / 1000) + 86_400 - 1
  return Array.from({ length: count }, (_, day) => {
    const input = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: origin, exp: first + day * 86_400, sub: 'https://pigeon.tomszir.com' })}`
    const signature = sign('sha256', Buffer.from(input), {
      key: vapid.privateKey,
      dsaEncoding: 'ieee-p1363',
    })
    return `${input}.${base64UrlEncode(new Uint8Array(signature))}`
  })
}

const endpointOf = (name: string) =>
  name === 'bad' ? `https://push.example.com/send/${name}` : `${ORIGIN}/fcm/send/${name}`
const nameOf = (endpoint: string) => endpoint.slice(endpoint.lastIndexOf('/') + 1)
const key = async (name: string) =>
  base32Encode(await fakeCrypto.sha256(utf8Encode(`trace ${name}`)))
/** A drop value's hash, as `push-drop` works it out. */
const hashOf = async (value: string) => {
  const raw = base32Decode(value)
  return base32Encode(await fakeCrypto.sha256(raw.ok ? raw.value : new Uint8Array()))
}

async function nodeSubject(): Promise<PushSubject> {
  let now = START
  const tasks: (() => void)[] = []
  const answers = new Map<string, Answer>()
  let out: PushOutput[] = []
  const real = createNodePushPlatform()
  const platform: PushPlatform = {
    verifyEs256: real.verifyEs256,
    onCurve: real.onCurve,
    async send(push) {
      const bell = utf8Decode(push.bell)
      const name = nameOf(push.endpoint)
      out.push({ kind: 'push', endpoint: name, bell: bell.ok ? bell.value.slice(5) : '?' })
      return answers.get(name) ?? 'sent'
    },
  }
  const store = createSqliteStore(':memory:')
  const lighthouse = createLighthouse({
    signer: fakeSigner('lighthouse'),
    crypto: fakeCrypto,
    store,
    now: () => now,
    name: 'Trace',
    software: { name: 'pigeon-lighthouse', version: '0.0.0' },
    limits: LIMITS,
    defer: (run) => void tasks.push(run),
    push: { store: store.push, platform, services: DEFAULT_PUSH_SERVICES },
  })
  const connection = lighthouse.connect('203.0.113.9')
  await connection.receive(
    encodeRequest({
      req: 1,
      request: { type: 'hello', protocol: LIGHTHOUSE_PROTOCOL, nonce: 'a'.repeat(52) },
    }),
  )
  const flush = async () => {
    // Every task left is started before any is waited on: a put leaves two, its wakes and its
    // pushes, and settling waits on both.
    for (;;) {
      for (let run = tasks.shift(); run !== undefined; run = tasks.shift()) run()
      await lighthouse.settled()
      if (tasks.length === 0) return
    }
  }
  return {
    async apply(event) {
      out = []
      if (event.kind === 'service') answers.set(event.endpoint, event.answer)
      else if (event.kind === 'tick') {
        now += event.seconds * 1000
        await lighthouse.sweep()
        await lighthouse.pushes()
      } else {
        const { request } = event
        let frame: string
        if (request.type === 'add') {
          const value = await key(`drop ${request.drop}`)
          frame = JSON.stringify({
            req: event.req + 1,
            request: {
              type: 'push-add',
              endpoint: endpointOf(request.endpoint),
              keys: { p256dh: P256DH, auth: AUTH },
              vapid: { key: VAPID_KEY, tokens: vapidTokens(now) },
              tags: await Promise.all(
                request.tags.map(async (tag) => (await key(tag)).slice(0, PUSH_PRINT)),
              ),
              seconds: request.seconds,
              drop: await hashOf(value),
            },
          })
        } else if (request.type === 'drop') {
          const value = await key(`drop ${request.drop}`)
          frame = JSON.stringify({
            req: event.req + 1,
            request: { type: 'push-drop', key: value },
          })
        } else {
          const tag = await key(request.tag)
          const blob = base64Encode(utf8Encode(`blob ${request.id}`))
          const drops = [await key(`blob drop ${request.id}`)]
          frame = encodeRequest({
            req: event.req + 1,
            request: {
              type: 'put',
              tag,
              blob,
              expires: now + MAX_MAIL_MS - DAY,
              drops,
              ...(request.bell ? { bell: base64Encode(utf8Encode(`bell ${request.id}`)) } : {}),
            },
          })
        }
        const reply = await connection.receive(frame)
        if (typeof reply === 'string') {
          const body = (JSON.parse(reply) as { reply: Record<string, unknown> }).reply
          const said: PushBody =
            body['type'] === 'pushed'
              ? { type: 'pushed', until: body['until'] === 0 ? 0 : Number(body['until']) - START }
              : body['type'] === 'stored'
                ? { type: 'stored' }
                : { type: 'error', error: body['error'] as 'malformed' }
          out.push({ kind: 'reply', req: event.req, body: said })
        }
      }
      await flush()
      return out
    },
  }
}

describe('the Node Lighthouse against the push model', () => {
  it('replies and pushes what the reference does, on random traces', async () => {
    const mismatch = await conformPush(nodeSubject, {
      length: 80,
      count: Number(process.env['PIGEON_TRACES'] ?? 200),
    })
    expect(
      mismatch,
      mismatch === undefined ? '' : JSON.stringify(mismatch, null, 1),
    ).toBeUndefined()
  }, 120_000)
})
