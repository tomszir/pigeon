// @vitest-environment node
// The tokens a device signs, checked by the Lighthouse's own check, as a push-add is.
import { base64UrlDecode, utf8Decode } from '@pigeon/core'
import { checkTokens, TOKEN_SPACING } from '@pigeon/lighthouse'
import { describe, expect, it } from 'vitest'
import { audienceOf, generatePushKey, PUSH_TOKENS, signTokens } from './vapid-tokens.ts'

const ENDPOINT = 'https://jmt17.google.com/fcm/send/abc:def'
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0, 345)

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

const decode = (part: string) => {
  const bytes = base64UrlDecode(part)
  if (!bytes.ok) throw new Error('not base64url')
  const text = utf8Decode(bytes.value)
  if (!text.ok) throw new Error('not utf-8')
  return JSON.parse(text.value) as Record<string, unknown>
}

describe('the push key and its tokens', () => {
  it('makes a key whose private half can’t be read', async () => {
    const key = await generatePushKey()
    expect(key.privateKey.extractable).toBe(false)
    expect(key.publicKey).toHaveLength(65)
    await expect(crypto.subtle.exportKey('pkcs8', key.privateKey)).rejects.toThrow()
  })

  it('signs 14 tokens a Lighthouse takes: a day apart, the first a day ahead', async () => {
    const key = await generatePushKey()
    const tokens = await signTokens(key, ENDPOINT, 'https://pigeon.tomszir.com', NOW)
    expect(tokens).toHaveLength(PUSH_TOKENS)
    const checked = await checkTokens(tokens, key.publicKey, audienceOf(ENDPOINT), NOW, verify)
    expect(checked).toHaveLength(PUSH_TOKENS)
    const first = Math.floor(NOW / 1000) + TOKEN_SPACING
    expect(checked?.map((token) => token.exp)).toEqual(
      Array.from({ length: PUSH_TOKENS }, (_, i) => first + i * TOKEN_SPACING),
    )
  })

  it('writes exactly the header and claims a push service takes, with no iat', async () => {
    const key = await generatePushKey()
    const [token] = await signTokens(key, ENDPOINT, 'mailto:push@example.org', NOW, 1)
    const [header, claims] = (token ?? '').split('.')
    expect(decode(header ?? '')).toEqual({ typ: 'JWT', alg: 'ES256' })
    expect(decode(claims ?? '')).toEqual({
      aud: 'https://jmt17.google.com',
      exp: Math.floor(NOW / 1000) + TOKEN_SPACING,
      sub: 'mailto:push@example.org',
    })
  })

  it('aren’t taken for another push service, or with another key', async () => {
    const key = await generatePushKey()
    const other = await generatePushKey()
    const tokens = await signTokens(key, ENDPOINT, 'https://pigeon.tomszir.com', NOW)
    expect(
      await checkTokens(tokens, key.publicKey, 'https://fcm.googleapis.com', NOW, verify),
    ).toBe(undefined)
    expect(await checkTokens(tokens, other.publicKey, audienceOf(ENDPOINT), NOW, verify)).toBe(
      undefined,
    )
  })
})
