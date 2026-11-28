// The VAPID tokens (RFC 8292) a device hands a Lighthouse with its push subscription, checked
// before they're kept: each an ES256 JWT for the endpoint's origin, signed by the device's push
// key, the first ending within a day and each a day after the last (ADR-0068). The Lighthouse
// holds no private key: it only sends the token whose `exp` is next.
import { base64UrlDecode, utf8Decode, utf8Encode } from '@pigeon/core'
import type { PushToken } from './push-store.ts'

/** A day in seconds: tokens are this far apart, and a push service takes one at most this far ahead. */
export const TOKEN_SPACING: number = 24 * 60 * 60
/** How far past a day ahead the first token's `exp` may be, for the device's clock being ahead. */
export const TOKEN_SKEW: number = 5 * 60
/** The longest `sub` taken. */
const MAX_SUB = 256

/** Whether `signature` (64 bytes, r then s) is `key`'s ES256 signature over `data`. Never throws. */
export type VerifyEs256 = (
  key: Uint8Array,
  data: Uint8Array,
  signature: Uint8Array,
) => Promise<boolean>

const fields = (part: string): Record<string, unknown> | undefined => {
  const bytes = base64UrlDecode(part)
  if (!bytes.ok) return undefined
  const text = utf8Decode(bytes.value)
  if (!text.ok) return undefined
  try {
    const value = JSON.parse(text.value) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

const only = (value: Record<string, unknown>, keys: string) =>
  Object.keys(value).sort().join() === keys

/** One token's `exp`, if it's a JWT of the shape a push service takes from this device. */
async function checkToken(
  token: string,
  key: Uint8Array,
  origin: string,
  verify: VerifyEs256,
): Promise<number | undefined> {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  const [head, body, sig] = parts as [string, string, string]
  const header = fields(head)
  const claims = fields(body)
  const signature = base64UrlDecode(sig)
  if (header === undefined || claims === undefined || !signature.ok) return undefined
  if (!only(header, 'alg,typ') || header['alg'] !== 'ES256' || header['typ'] !== 'JWT')
    return undefined
  const { aud, exp, sub } = claims
  if (
    !only(claims, 'aud,exp,sub') ||
    aud !== origin ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp) ||
    typeof sub !== 'string' ||
    sub.length > MAX_SUB ||
    !(sub.startsWith('https://') || sub.startsWith('mailto:')) ||
    signature.value.length !== 64
  )
    return undefined
  return (await verify(key, utf8Encode(`${head}.${body}`), signature.value)) ? exp : undefined
}

/**
 * The tokens with their `exp`s, soonest first, if every one is signed by `key` for `origin`, the
 * first ends after `now` (ms) and no more than a day and the skew ahead, and each ends exactly a
 * day after the one before. Anything else is undefined, and the registration malformed.
 */
export async function checkTokens(
  tokens: readonly string[],
  key: Uint8Array,
  origin: string,
  now: number,
  verify: VerifyEs256,
): Promise<readonly PushToken[] | undefined> {
  const out: PushToken[] = []
  for (const token of tokens) {
    const exp = await checkToken(token, key, origin, verify)
    if (exp === undefined) return undefined
    const last = out.at(-1)
    if (last === undefined) {
      if (exp * 1000 <= now || exp * 1000 > now + (TOKEN_SPACING + TOKEN_SKEW) * 1000)
        return undefined
    } else if (exp !== last.exp + TOKEN_SPACING) return undefined
    out.push({ token, exp })
  }
  return out.length === 0 ? undefined : out
}

/** The token to send a push with at `now` (ms): the first not yet ended. */
export const tokenAt = (tokens: readonly PushToken[], now: number): PushToken | undefined =>
  tokens.find((token) => token.exp * 1000 > now)
