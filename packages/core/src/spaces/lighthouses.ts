// A member's Lighthouse statement (ADR-0067, The space mailbox): where to leave mail for them, in
// their own devices' word. Members pass each other's statements in `mail:space`, so a statement
// counts by its own signature, from a device on that identity's device log, never by who passed
// it on: a member relaying for others can't send anyone's mail to a Lighthouse they never chose.
//
// - `{ v: "pigeon/lighthouses/v1", identity, device, list, changedAt, sig }`, signed by `device`
//   over everything but `sig`. Up to 4 addresses.
// - It counts while `device` is active on `identity`'s newest log. Once that device is removed
//   its statements count for nothing, however they're dated: a stolen device can't keep a
//   member's mail at its Lighthouse. The member's other devices sign a new one.
// - The newest `changedAt` wins, then the lower signature. One more than a day ahead of this
//   device's clock is refused.

import { type DeviceLog, deviceState } from '../devices/device-log.ts'
import { base32DecodeExact, base32Encode } from '../encoding/bytes.ts'
import { canonicalBytes, type Json } from '../encoding/canonical.ts'
import type { Crypto, Signer } from '../identity/crypto.ts'
import { isPeerId, type PeerId } from '../identity/identity.ts'
import { isLighthouseAddress, type LighthouseAddress } from '../lighthouse/address.ts'
import { STAMP_CAP } from '../shared-log/entry.ts'

/** What a Lighthouse statement's signature is for. */
export const LIGHTHOUSES_CONTEXT = 'pigeon/lighthouses/v1'
/** Addresses one statement names. */
export const MAX_STATEMENT_LIGHTHOUSES = 4
/** How far ahead of this device's clock a statement may be dated. */
export const STATEMENT_AHEAD_MS: number = 24 * 60 * 60 * 1000

export interface LighthouseStatement {
  readonly v: 'pigeon/lighthouses/v1'
  /** Whose mail goes there. */
  readonly identity: PeerId
  /** The device of `identity` that signs it. */
  readonly device: PeerId
  readonly list: readonly LighthouseAddress[]
  /** The signer's clock when the list last changed. */
  readonly changedAt: number
  readonly sig: string
}

const FIELDS = ['v', 'identity', 'device', 'list', 'changedAt', 'sig']
const ADDRESS_FIELDS = ['id', 'name', 'url', 'pass']

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isSig = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= 256 && base32DecodeExact(value).ok
/** An address with only the fields an address has, so a statement has one spelling. */
const isPlainAddress = (value: unknown): value is LighthouseAddress =>
  isRecord(value) &&
  Object.keys(value).every((key) => ADDRESS_FIELDS.includes(key)) &&
  isLighthouseAddress(value)

/** The shape of a statement, as it arrives or is read back. Its signature is checked apart. */
export function isLighthouseStatement(value: unknown): value is LighthouseStatement {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== FIELDS.length || !FIELDS.every((field) => Object.hasOwn(value, field)))
    return false
  const { v, identity, device, list, changedAt, sig } = value
  return (
    v === LIGHTHOUSES_CONTEXT &&
    typeof identity === 'string' &&
    isPeerId(identity) &&
    typeof device === 'string' &&
    isPeerId(device) &&
    Array.isArray(list) &&
    list.length <= MAX_STATEMENT_LIGHTHOUSES &&
    list.every(isPlainAddress) &&
    isCount(changedAt) &&
    isSig(sig)
  )
}

const addressPart = (address: LighthouseAddress): Json => ({
  id: address.id,
  name: address.name,
  url: address.url,
  ...(address.pass === undefined ? {} : { pass: address.pass }),
})

/** The bytes a statement is signed over: what it is, whose, by which device, and the list. */
export const statementBytes = (statement: Omit<LighthouseStatement, 'sig'>): Uint8Array =>
  canonicalBytes({
    v: LIGHTHOUSES_CONTEXT,
    identity: statement.identity,
    device: statement.device,
    list: statement.list.map(addressPart),
    changedAt: statement.changedAt,
  })

/**
 * Signs where mail for `identity` goes, as `signer`, one of its devices. Undefined for a list no
 * device would take: more than 4 addresses, or one that isn't an address.
 */
export async function signLighthouses(
  signer: Signer,
  identity: PeerId,
  list: readonly LighthouseAddress[],
  changedAt: number,
): Promise<LighthouseStatement | undefined> {
  if (list.length > MAX_STATEMENT_LIGHTHOUSES || !list.every(isLighthouseAddress)) return undefined
  if (!isCount(changedAt) || changedAt > STAMP_CAP) return undefined
  const unsigned = {
    v: LIGHTHOUSES_CONTEXT,
    identity,
    device: signer.id,
    list: list.map((address) => addressPart(address) as unknown as LighthouseAddress),
    changedAt,
  } as const
  return { ...unsigned, sig: base32Encode(await signer.sign(statementBytes(unsigned))) }
}

/**
 * Whether a statement counts on a device holding `log` for its identity, at `now`: its shape,
 * its device active on the log, dated no more than a day ahead, and signed.
 */
export async function statementCounts(
  crypto: Crypto,
  statement: unknown,
  log: DeviceLog | undefined,
  now: number,
): Promise<boolean> {
  if (!isLighthouseStatement(statement)) return false
  if (log === undefined || log.identity !== statement.identity) return false
  if (statement.changedAt > now + STATEMENT_AHEAD_MS || statement.changedAt > STAMP_CAP)
    return false
  // Only while its device is on the list: a removed device's statement, backdated or not, would
  // keep a member's mail at a Lighthouse they never chose until they happened to sign another.
  if (!deviceState(log).active.has(statement.device)) return false
  const signature = base32DecodeExact(statement.sig)
  return (
    signature.ok &&
    signature.value.length > 0 &&
    crypto.verify(statement.device, signature.value, statementBytes(statement))
  )
}

const sigOrder = (a: string, b: string) => {
  const [x, y] = [base32DecodeExact(a), base32DecodeExact(b)]
  const left = x.ok ? base32Encode(x.value) : a
  const right = y.ok ? base32Encode(y.value) : b
  return left < right ? -1 : left > right ? 1 : 0
}

/** Of two counting statements for one identity, the one kept: the newer, then the lower sig. */
export function newerStatement(
  kept: LighthouseStatement | undefined,
  heard: LighthouseStatement,
): LighthouseStatement {
  if (kept === undefined) return heard
  if (heard.changedAt !== kept.changedAt) return heard.changedAt > kept.changedAt ? heard : kept
  return sigOrder(heard.sig, kept.sig) < 0 ? heard : kept
}
