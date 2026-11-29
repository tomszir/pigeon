// Where a group's member devices meet (ADR-0067, The room and the ephemeral channel): a room
// named from the space secret and the UTC date, locked with a password derived from the secret,
// joined for the neighbouring day too around midnight, as pair rooms are. Envelopes in it name
// `space:<id>` as their room, whichever daily room carried them.
import { base32DecodeExact, base32Encode, concatBytes, utf8Encode } from '../encoding/bytes.ts'
import type { Crypto } from '../identity/crypto.ts'
import { type PairRoomSpec, pairDaysAt } from '../pairing/pair-rooms.ts'
import type { RoomName } from '../transport/transport.ts'
import { SPACE_SECRET_BYTES } from './space-entry.ts'

/** What every envelope in a space's rooms is signed for: `space:<id>`, the same in every room. */
export const spaceChat = (space: string): string => `space:${space}`

/** The secret's bytes, from `SPACE_SECRET_BYTES` bytes or their one base32 spelling. */
function secretBytes(secret: Uint8Array | string): Uint8Array {
  const bytes = typeof secret === 'string' ? base32DecodeExact(secret) : { ok: true, value: secret }
  if (!bytes.ok || bytes.value.length !== SPACE_SECRET_BYTES) throw new Error('not a space secret')
  return bytes.value
}

/** HKDF-SHA256 (RFC 5869) of `ikm` with no salt, for one 32-byte block. */
async function hkdfBlock(crypto: Crypto, ikm: Uint8Array, info: string): Promise<Uint8Array> {
  const prk = await crypto.hmacSha256(new Uint8Array(32), ikm)
  return crypto.hmacSha256(prk, concatBytes(utf8Encode(info), new Uint8Array([1])))
}

/**
 * The rooms to be in for one space secret at `now`: `space:<base32 HMAC-SHA256(secret,
 * "pigeon/space/v1/" + day)>` for each day `pairDaysAt` names, locked with base32
 * HKDF-SHA256(secret, no salt, info `pigeon/space/password`, 32 bytes).
 */
export async function spaceRoomsAt(
  crypto: Crypto,
  secret: Uint8Array | string,
  now: number,
): Promise<readonly PairRoomSpec[]> {
  const bytes = secretBytes(secret)
  const password = base32Encode(await hkdfBlock(crypto, bytes, 'pigeon/space/password'))
  return Promise.all(
    pairDaysAt(now).map(async (day) => {
      const mac = await crypto.hmacSha256(bytes, utf8Encode(`pigeon/space/v1/${day}`))
      return { name: `space:${base32Encode(mac)}` as RoomName, password }
    }),
  )
}
