// Web Push message encryption (RFC 8291) from node:crypto: ECDH P-256, HKDF-SHA256 and
// AES-128-GCM in the `aes128gcm` content coding (RFC 8188), one record. The Lighthouse holds no
// key of its own for this: each push gets a new ECDH pair and salt. And the platform push runs
// on: P-256 checks for VAPID, and the HTTPS POST to the push service.
import {
  createCipheriv,
  createECDH,
  type ECDH,
  hkdfSync,
  randomBytes,
  webcrypto,
} from 'node:crypto'
import { PUSH_TOPIC, PUSH_TTL, type PushPlatform } from '@pigeon/lighthouse'

/** The most a push service must take as a body (RFC 8291 §4), and what every push is padded to. */
export const PUSH_BODY = 4096
/** The salt, record size, key length and the 65-byte P-256 point (RFC 8188 §2.1). */
const HEADER = 16 + 4 + 1 + 65
/** AES-GCM's tag. */
const TAG = 16
/** The most plaintext one push body holds: 4,096 less the header, the tag and the delimiter. */
export const MAX_PUSH_PLAINTEXT = PUSH_BODY - HEADER - TAG - 1

const utf8 = (text: string) => Buffer.from(text, 'utf8')

const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(hkdfSync('sha256', ikm, salt, info, length))

export interface PushTarget {
  /** The browser's `p256dh`: an uncompressed P-256 point, 65 bytes. */
  readonly p256dh: Uint8Array
  /** The browser's `auth` secret, 16 bytes. */
  readonly auth: Uint8Array
}

/** Fixed inputs for a test vector; a real push makes both fresh. */
export interface PushFixed {
  readonly sender?: ECDH | undefined
  readonly salt?: Uint8Array | undefined
}

/**
 * The body of one push: `plaintext` encrypted to `target` as a single `aes128gcm` record, padded
 * with zeros so the body is `size` bytes. Throws if `plaintext` doesn't fit, or `target`'s keys
 * aren't the lengths RFC 8291 gives them.
 */
export function encryptPush(
  target: PushTarget,
  plaintext: Uint8Array,
  size = PUSH_BODY,
  fixed: PushFixed = {},
): Uint8Array {
  if (target.p256dh.length !== 65 || target.p256dh[0] !== 0x04)
    throw new Error('p256dh must be an uncompressed P-256 point')
  if (target.auth.length !== 16) throw new Error('auth must be 16 bytes')
  const room = size - HEADER - TAG - 1
  if (size > PUSH_BODY || plaintext.length > room)
    throw new Error('plaintext too long for the push')
  const sender = fixed.sender ?? createECDH('prime256v1')
  if (fixed.sender === undefined) sender.generateKeys()
  const senderPublic = sender.getPublicKey()
  const salt = fixed.salt ?? randomBytes(16)
  if (salt.length !== 16) throw new Error('salt must be 16 bytes')
  // Throws on a point that isn't on the curve.
  const shared = sender.computeSecret(target.p256dh)
  // RFC 8291 §3.3: the auth secret and both public keys go into the key the content key comes from.
  const keyInfo = Buffer.concat([utf8('WebPush: info\0'), target.p256dh, senderPublic])
  const ikm = hkdf(target.auth, shared, keyInfo, 32)
  // RFC 8188 §2.2 and §2.3.
  const cek = hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12)
  // One record, the last: the plaintext, its delimiter 0x02, then zeros up to the size.
  const padded = Buffer.alloc(room + 1)
  padded.set(plaintext, 0)
  padded[plaintext.length] = 0x02
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const sealed = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(HEADER)
  header.set(salt, 0)
  // The record size: 4,096, which the one record, with its tag, always fits in.
  header.writeUInt32BE(PUSH_BODY, 16)
  header[20] = 65
  header.set(senderPublic, 21)
  return new Uint8Array(Buffer.concat([header, sealed]))
}

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const

/** How long a push service has to answer before the push counts as failed. */
export const PUSH_TIMEOUT_MS = 10_000

/** The fetch a sender uses: the global one, or a test's. */
export type PushFetch = (
  url: string,
  init: {
    method: 'POST'
    redirect: 'manual'
    headers: Record<string, string>
    body: Uint8Array
    signal: AbortSignal
  },
) => Promise<{ readonly status: number }>

/**
 * Push for the Node Lighthouse: P-256 from WebCrypto, RFC 8291 from node:crypto, and one HTTPS
 * POST per push, which never follows a redirect.
 */
export function createNodePushPlatform(
  options: { readonly fetch?: PushFetch | undefined; readonly timeoutMs?: number } = {},
): PushPlatform {
  const send = options.fetch ?? (globalThis.fetch as unknown as PushFetch)
  const timeout = options.timeoutMs ?? PUSH_TIMEOUT_MS
  return {
    async verifyEs256(key, data, signature) {
      try {
        const imported = await webcrypto.subtle.importKey(
          'raw',
          new Uint8Array(key),
          ECDSA,
          false,
          ['verify'],
        )
        return await webcrypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          imported,
          new Uint8Array(signature),
          new Uint8Array(data),
        )
      } catch {
        return false
      }
    },
    async onCurve(point) {
      if (point.length !== 65 || point[0] !== 0x04) return false
      try {
        await webcrypto.subtle.importKey('raw', new Uint8Array(point), ECDSA, false, ['verify'])
        return true
      } catch {
        return false
      }
    },
    async send(push) {
      try {
        const body = encryptPush({ p256dh: push.p256dh, auth: push.auth }, push.bell)
        const response = await send(push.endpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            authorization: `vapid t=${push.token}, k=${push.key}`,
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            ttl: String(PUSH_TTL),
            urgency: 'high',
            topic: PUSH_TOPIC,
          },
          body,
          signal: AbortSignal.timeout(timeout),
        })
        if (response.status >= 200 && response.status < 300) return 'sent'
        if (response.status === 404 || response.status === 410) return 'gone'
        return 'failed'
      } catch {
        return 'failed'
      }
    },
  }
}
