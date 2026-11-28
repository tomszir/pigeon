// The push key and the VAPID tokens it signs (RFC 8292, ADR-0068). A device makes one ECDSA
// P-256 key with each push subscription, its private half non-extractable, and signs 14 tokens
// at registration, one ending each day for 14 days, so a Lighthouse holding them can't push past
// the last. A token carries no `iat`: one signed days ahead is the same as one signed at use.
import { base64UrlEncode, utf8Encode } from '@pigeon/core'
import type { PushKey } from './push.ts'

const DAY_SECONDS = 24 * 60 * 60
/** Tokens signed at each registration: one a day for 14 days. */
export const PUSH_TOKENS = 14

export async function generatePushKey(subtle = crypto.subtle): Promise<PushKey> {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const publicKey = new Uint8Array(await subtle.exportKey('raw', pair.publicKey))
  return { privateKey: pair.privateKey, publicKey }
}

/** The push service's origin a token is for: `https://` and the endpoint's host. */
export const audienceOf = (endpoint: string): string => `https://${new URL(endpoint).host}`

const part = (value: unknown) => base64UrlEncode(utf8Encode(JSON.stringify(value)))
const HEADER = part({ typ: 'JWT', alg: 'ES256' })

/**
 * `count` ES256 JWTs over exactly `{ aud, exp, sub }` for `endpoint`'s push service, the first
 * ending a day from `now` (ms, rounded down to the second) and each a day after the last. WebCrypto's
 * ECDSA signature is r then s, the form a JWT carries.
 */
export async function signTokens(
  key: PushKey,
  endpoint: string,
  sub: string,
  now: number,
  count = PUSH_TOKENS,
  subtle = crypto.subtle,
): Promise<string[]> {
  const aud = audienceOf(endpoint)
  const first = Math.floor(now / 1000) + DAY_SECONDS
  const tokens: string[] = []
  for (let i = 0; i < count; i++) {
    const signed = `${HEADER}.${part({ aud, exp: first + i * DAY_SECONDS, sub })}`
    const signature = await subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key.privateKey,
      new Uint8Array(utf8Encode(signed)),
    )
    tokens.push(`${signed}.${base64UrlEncode(new Uint8Array(signature))}`)
  }
  return tokens
}
