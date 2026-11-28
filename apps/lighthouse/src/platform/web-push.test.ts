import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, sign } from 'node:crypto'
import { base64UrlEncode, utf8Encode } from '@pigeon/core'
import {
  checkTokens,
  DEFAULT_PUSH_SERVICES,
  pushEndpointAllowed,
  pushOrigin,
} from '@pigeon/lighthouse'
import { describe, expect, it } from 'vitest'
import {
  createNodePushPlatform,
  encryptPush,
  MAX_PUSH_PLAINTEXT,
  PUSH_BODY,
  type PushFetch,
} from './web-push.ts'

const b64 = (text: string) => new Uint8Array(Buffer.from(text.replace(/\s/g, ''), 'base64url'))

// RFC 8291 §5 and appendix A.
const VECTOR = {
  plaintext: b64('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'),
  asPrivate: b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  asPublic: b64(`BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg
    Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8`),
  uaPublic: b64(`BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-
    JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4`),
  uaPrivate: b64('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'),
  salt: b64('DGv6ra1nlYgDCS1FRnbzlw'),
  auth: b64('BTBZMqHH6r4Tts7J_aSIgg'),
  body: b64(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
    mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
    pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`),
}

/** The browser's side: RFC 8291's decrypt, so a padded body is checked as a browser reads it. */
function decryptPush(body: Uint8Array, uaPrivate: Uint8Array, auth: Uint8Array): Uint8Array {
  const ua = createECDH('prime256v1')
  ua.setPrivateKey(uaPrivate)
  const salt = body.subarray(0, 16)
  const idlen = body[20] ?? 0
  const senderPublic = body.subarray(21, 21 + idlen)
  const shared = ua.computeSecret(senderPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), senderPublic])
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, keyInfo, 32))
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
  )
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
  )
  const record = body.subarray(21 + idlen)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(record.subarray(record.length - 16))
  const padded = Buffer.concat([
    decipher.update(record.subarray(0, record.length - 16)),
    decipher.final(),
  ])
  let end = padded.length - 1
  while (end >= 0 && padded[end] === 0) end--
  if (padded[end] !== 0x02) throw new Error('no last-record delimiter')
  return new Uint8Array(padded.subarray(0, end))
}

describe('encryptPush', () => {
  it("matches RFC 8291's appendix A vector", () => {
    const sender = createECDH('prime256v1')
    sender.setPrivateKey(VECTOR.asPrivate)
    expect(new Uint8Array(sender.getPublicKey())).toEqual(VECTOR.asPublic)
    const size = 86 + VECTOR.plaintext.length + 1 + 16
    const body = encryptPush(
      { p256dh: VECTOR.uaPublic, auth: VECTOR.auth },
      VECTOR.plaintext,
      size,
      { sender, salt: VECTOR.salt },
    )
    expect(body).toEqual(VECTOR.body)
  })

  it('pads every body to 4,096 bytes, which opens to the plaintext', () => {
    const ua = createECDH('prime256v1')
    ua.generateKeys()
    const auth = new Uint8Array(16).fill(7)
    for (const length of [0, 1, 500, MAX_PUSH_PLAINTEXT]) {
      const plaintext = new Uint8Array(length).fill(0x61)
      const body = encryptPush({ p256dh: ua.getPublicKey(), auth }, plaintext)
      expect(body.length).toBe(PUSH_BODY)
      expect(decryptPush(body, ua.getPrivateKey(), auth)).toEqual(plaintext)
    }
  })

  it('leaves 3,993 bytes for the plaintext, and refuses more', () => {
    expect(MAX_PUSH_PLAINTEXT).toBe(3993)
    const ua = createECDH('prime256v1')
    ua.generateKeys()
    const target = { p256dh: ua.getPublicKey(), auth: new Uint8Array(16) }
    expect(() => encryptPush(target, new Uint8Array(MAX_PUSH_PLAINTEXT + 1))).toThrow()
  })

  it('refuses keys of the wrong shape', () => {
    const plaintext = new Uint8Array(1)
    expect(() =>
      encryptPush({ p256dh: new Uint8Array(65), auth: new Uint8Array(16) }, plaintext),
    ).toThrow()
    expect(() =>
      encryptPush({ p256dh: VECTOR.uaPublic, auth: new Uint8Array(15) }, plaintext),
    ).toThrow()
    const offCurve = new Uint8Array(VECTOR.uaPublic)
    offCurve[64] = (offCurve[64] ?? 0) ^ 1
    expect(() => encryptPush({ p256dh: offCurve, auth: VECTOR.auth }, plaintext)).toThrow()
  })
})

const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const jwk = pair.publicKey.export({ format: 'jwk' })
const PUBLIC = new Uint8Array([
  4,
  ...Buffer.from(jwk.x ?? '', 'base64url'),
  ...Buffer.from(jwk.y ?? '', 'base64url'),
])
const part = (value: unknown) => base64UrlEncode(utf8Encode(JSON.stringify(value)))
const ORIGIN = 'https://jmt17.google.com'
const NOW = Date.UTC(2026, 10, 28, 12)
const SECONDS = NOW / 1000

function token(
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { typ: 'JWT', alg: 'ES256' },
  key = pair.privateKey,
): string {
  const input = `${part(header)}.${part(claims)}`
  const sig = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
  return `${input}.${base64UrlEncode(new Uint8Array(sig))}`
}
const day = (n: number, extra: Record<string, unknown> = {}) =>
  token({
    aud: ORIGIN,
    exp: SECONDS + 86_400 * (n + 1) - 60,
    sub: 'https://pigeon.tomszir.com',
    ...extra,
  })
const days = (count: number) => Array.from({ length: count }, (_, n) => day(n))

describe('VAPID tokens', () => {
  const platform = createNodePushPlatform()
  const check = (tokens: string[], now = NOW) =>
    checkTokens(tokens, PUBLIC, ORIGIN, now, platform.verifyEs256)

  it('takes 14 signed for the origin, a day apart, the first ending within a day', async () => {
    const checked = await check(days(14))
    expect(checked?.map((t) => t.exp - SECONDS)).toEqual(
      Array.from({ length: 14 }, (_, n) => 86_400 * (n + 1) - 60),
    )
  })

  it('refuses any token a push service would refuse, or that ends out of step', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    for (const [why, tokens] of [
      [
        'another aud',
        [token({ aud: 'https://fcm.googleapis.com', exp: SECONDS + 600, sub: 'mailto:a@b.c' })],
      ],
      [
        'another key',
        [token({ aud: ORIGIN, exp: SECONDS + 600, sub: 'mailto:a@b.c' }, undefined, other)],
      ],
      ['no sub', [token({ aud: ORIGIN, exp: SECONDS + 600 })]],
      ['an http sub', [token({ aud: ORIGIN, exp: SECONDS + 600, sub: 'http://a.example' })]],
      ['an iat', [day(0, { iat: SECONDS })]],
      [
        'another alg',
        [
          token(
            { aud: ORIGIN, exp: SECONDS + 600, sub: 'mailto:a@b.c' },
            { typ: 'JWT', alg: 'ES384' },
          ),
        ],
      ],
      ['ended', [token({ aud: ORIGIN, exp: SECONDS, sub: 'mailto:a@b.c' })]],
      [
        'over a day ahead',
        [token({ aud: ORIGIN, exp: SECONDS + 86_400 + 301, sub: 'mailto:a@b.c' })],
      ],
      ['a gap', [day(0), day(2)]],
      ['out of order', [day(1), day(0)]],
      ['a changed signature', [`${day(0).slice(0, -2)}AA`]],
    ] as const)
      expect(await check([...tokens]), why).toBeUndefined()
  })
})

describe('push endpoints', () => {
  it('are https at a push service, written one way', () => {
    for (const endpoint of [
      'https://jmt17.google.com/fcm/send/abc:APA91b',
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://web.push.apple.com/QGf3h-9_x',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
      'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA%3d%3d',
    ])
      expect(pushEndpointAllowed(endpoint, DEFAULT_PUSH_SERVICES), endpoint).toBe(true)
    for (const endpoint of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com:8443/fcm/send/abc',
      'https://user@fcm.googleapis.com/fcm/send/abc',
      'https://FCM.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilgoogle.com/x',
      'https://google.com/x',
      'https://push.apple.com/x',
      'https://127.0.0.1/x',
      'https://[::1]/x',
      'https://fcm.googleapis.com/x#frag',
      'https://fcm.googleapis.com',
      // Dot segments, plain or encoded: the same endpoint as /fcm/send/abc once parsed.
      'https://fcm.googleapis.com/fcm/send/./abc',
      'https://fcm.googleapis.com/fcm/send/x/../abc',
      'https://fcm.googleapis.com/fcm/send/x/%2e%2E/abc',
      'https://fcm.googleapis.com/fcm/send/abc/.',
    ])
      expect(pushEndpointAllowed(endpoint, DEFAULT_PUSH_SERVICES), endpoint).toBe(false)
    expect(pushEndpointAllowed('https://fcm.googleapis.com/x', [])).toBe(false)
    expect(pushOrigin('https://jmt17.google.com/fcm/send/x')).toBe(ORIGIN)
  })
})

describe('the Node push platform', () => {
  it('sends one POST of 4,096 bytes with the headers RFC 8030 and ADR-0068 give, never following a redirect', async () => {
    const calls: Parameters<PushFetch>[] = []
    let status = 201
    const platform = createNodePushPlatform({
      fetch: async (url, init) => {
        calls.push([url, init])
        return { status }
      },
    })
    const ua = createECDH('prime256v1')
    ua.generateKeys()
    const push = {
      endpoint: 'https://jmt17.google.com/fcm/send/x',
      p256dh: new Uint8Array(ua.getPublicKey()),
      auth: new Uint8Array(16).fill(1),
      key: base64UrlEncode(PUBLIC),
      token: 'a.b.c',
      bell: utf8Encode('a bell'),
    }
    expect(await platform.send(push)).toBe('sent')
    const [url, init] = calls[0] ?? []
    expect(url).toBe(push.endpoint)
    expect(init?.redirect).toBe('manual')
    expect(init?.body.length).toBe(PUSH_BODY)
    expect(init?.headers).toEqual({
      authorization: `vapid t=a.b.c, k=${push.key}`,
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: '86400',
      urgency: 'high',
      topic: 'pigeon-mail',
    })
    for (const [code, outcome] of [
      [404, 'gone'],
      [410, 'gone'],
      [301, 'failed'],
      [403, 'failed'],
      [429, 'failed'],
      [500, 'failed'],
    ] as const) {
      status = code
      expect(await platform.send(push), String(code)).toBe(outcome)
    }
    const throws = createNodePushPlatform({ fetch: () => Promise.reject(new Error('down')) })
    expect(await throws.send(push)).toBe('failed')
    expect(await platform.send({ ...push, p256dh: new Uint8Array(65) })).toBe('failed')
  })

  it('checks a point is on P-256', async () => {
    const platform = createNodePushPlatform()
    expect(await platform.onCurve(PUBLIC)).toBe(true)
    const off = new Uint8Array(PUBLIC)
    off[64] = (off[64] ?? 0) ^ 1
    expect(await platform.onCurve(off)).toBe(false)
    expect(await platform.onCurve(new Uint8Array(65))).toBe(false)
  })
})
