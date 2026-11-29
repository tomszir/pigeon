import { describe, expect, it } from 'vitest'
import { base32Encode, utf8Encode } from '../encoding/bytes.ts'
import type { Crypto } from '../identity/crypto.ts'
import { pairPassword } from '../pairing/pair-rooms.ts'
import { fakeCrypto } from '../testing/testing.ts'
import { spaceChat, spaceRoomsAt } from './space-rooms.ts'

/** The test runner's WebCrypto. Core has no DOM or Node types, so this names the calls used. */
interface Subtle {
  importKey(
    format: 'raw',
    key: Uint8Array,
    algorithm: string | { name: string; hash: string },
    extractable: false,
    usages: string[],
  ): Promise<unknown>
  sign(algorithm: string, key: unknown, data: Uint8Array): Promise<ArrayBuffer>
  deriveBits(
    algorithm: { name: 'HKDF'; hash: string; salt: Uint8Array; info: Uint8Array },
    key: unknown,
    bits: number,
  ): Promise<ArrayBuffer>
}
const subtle = (globalThis as unknown as { crypto: { subtle: Subtle } }).crypto.subtle

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const imported = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return new Uint8Array(await subtle.sign('HMAC', imported, data))
}
async function hkdf(ikm: Uint8Array, info: string): Promise<Uint8Array> {
  const imported = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8Encode(info) }
  return new Uint8Array(await subtle.deriveBits(params as never, imported, 256))
}

/** Real HMAC, so names and passwords can be checked against WebCrypto's own HKDF. */
const nodeCrypto: Crypto = { ...fakeCrypto, hmacSha256: hmac }
const secret = new Uint8Array(32).fill(7)
const at = (iso: string) => Date.parse(iso)

describe('space rooms', () => {
  it('are named from the secret and the UTC day, and locked with HKDF of the secret', async () => {
    const mac = await hmac(secret, utf8Encode('pigeon/space/v1/2026-11-24'))
    const okm = await hkdf(secret, 'pigeon/space/password')
    const rooms = await spaceRoomsAt(nodeCrypto, secret, at('2026-11-24T12:00:00Z'))
    expect(rooms).toEqual([
      {
        name: `space:${base32Encode(mac)}`,
        password: base32Encode(okm),
      },
    ])
    // The secret's base32 spelling names the same rooms; a pair room's password isn't the same.
    expect(
      await spaceRoomsAt(nodeCrypto, base32Encode(secret), at('2026-11-24T12:00:00Z')),
    ).toEqual(rooms)
    expect(rooms[0]?.password).not.toBe(await pairPassword(nodeCrypto, base32Encode(secret)))
    expect(spaceChat('abc')).toBe('space:abc')
  })

  it('join the neighbouring day in the hour either side of midnight', async () => {
    const day = async (iso: string) => (await spaceRoomsAt(nodeCrypto, secret, at(iso)))[0]?.name
    const late = await spaceRoomsAt(nodeCrypto, secret, at('2026-11-24T23:30:00Z'))
    const early = await spaceRoomsAt(nodeCrypto, secret, at('2026-11-25T00:30:00Z'))
    const both = [await day('2026-11-24T12:00:00Z'), await day('2026-11-25T12:00:00Z')]
    expect(late.map((room) => room.name)).toEqual(both)
    expect(early.map((room) => room.name)).toEqual(both)
    expect(await spaceRoomsAt(nodeCrypto, secret, at('2026-11-25T01:00:00Z'))).toHaveLength(1)
  })

  it('refuse a secret of another length or spelling', async () => {
    for (const bad of [
      new Uint8Array(31),
      new Uint8Array(33),
      base32Encode(secret).toUpperCase(),
      base32Encode(new Uint8Array(16)),
    ])
      await expect(spaceRoomsAt(nodeCrypto, bad, 0)).rejects.toThrow('not a space secret')
  })
})
