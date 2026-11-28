// A group space's two signed forms (ADR-0067): chain entries, which only the owner's list writer
// signs, and tombs, which end one incarnation of a member, signed by a device of the owner or of
// the member.
//
// Both say what they are in their signed bytes (`v`) and name their space. An entry names its
// owner and the owner's device-log epoch too, so it can't pass for another group's, or for the
// same group's under another writer. The verifier builds the signed bytes itself from the fields
// this release knows, and an object carrying any other field is refused, so each signed value has
// one accepted encoding.
//
// Ids, incarnations, checks and signatures are base32 as Pigeon writes it (lowercase, no stray
// bits), so one value has one spelling and comparing that spelling compares the bytes.
import { base32DecodeExact, base32Encode, utf8Encode } from '../encoding/bytes.ts'
import { canonicalBytes, type Json } from '../encoding/canonical.ts'
import type { Crypto, Signer } from '../identity/crypto.ts'
import { isPeerId, type PeerId } from '../identity/identity.ts'

/** What a chain entry's signature is for. */
export const SPACE_ENTRY_CONTEXT = 'pigeon/space-entry/v1'
/** What a tomb's signature is for. */
export const SPACE_TOMB_CONTEXT = 'pigeon/space-tomb/v1'

/** Bytes in a group id, an incarnation and an `open`'s nonce. */
export const SPACE_ID_BYTES = 16
/** Bytes in a space secret. */
export const SPACE_SECRET_BYTES = 32
/** Live members a group holds, the owner included. Only the writer counts them. */
export const MAX_SPACE_MEMBERS = 12
/** Entries a group's chain holds: no entry is numbered past it. */
export const MAX_SPACE_ENTRIES = 1000
/** Tombs one identity (the owner, or a member for their own leaves) signs in one space. */
export const MAX_SPACE_TOMBS = 1000
export const MAX_SPACE_NAME_LENGTH = 32
/** Devices one tomb's `upto` names. */
export const MAX_TOMB_DEVICES = 16

export type SpaceEntryKind = 'open' | 'add' | 'name' | 'rekey' | 'pin' | 'close'

/** What an entry does: its kind and the kind's own fields. */
export type SpaceChange =
  | { readonly kind: 'open'; readonly nonce: string; readonly name: string; readonly check: string }
  | { readonly kind: 'add'; readonly member: PeerId; readonly inc: string; readonly name: string }
  | { readonly kind: 'name'; readonly name: string }
  | { readonly kind: 'rekey'; readonly gen: number; readonly check: string }
  | { readonly kind: 'pin' }
  | { readonly kind: 'close' }

export interface SpaceEntryHead {
  readonly v: 'pigeon/space-entry/v1'
  /** The group id. */
  readonly space: string
  readonly owner: PeerId
  /** The owner's device-log epoch whose writer signs it. */
  readonly epoch: number
  /** From 1. */
  readonly seq: number
  /** The signature of the entry before, "" at `seq` 1. */
  readonly prev: string
  /** The writer's clock: shown, orders nothing. */
  readonly at: number
}

export type UnsignedSpaceEntry = SpaceEntryHead & SpaceChange
export type SpaceEntry = UnsignedSpaceEntry & { readonly sig: string }

export interface UnsignedSpaceTomb {
  readonly v: 'pigeon/space-tomb/v1'
  readonly space: string
  /** Whose incarnation it ends. */
  readonly member: PeerId
  readonly inc: string
  /** `member` for a leave, the owner for a removal. */
  readonly by: PeerId
  /** The device of `by` that signs it. */
  readonly device: PeerId
  /** Each of the member's devices, to the highest chat `seq` of theirs the signer held. */
  readonly upto: Readonly<Record<PeerId, number>>
  readonly at: number
}
export type SpaceTomb = UnsignedSpaceTomb & { readonly sig: string }

/** Each kind's own fields, beside the head every entry has. */
const KIND_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['open', ['nonce', 'name', 'check']],
  ['add', ['member', 'inc', 'name']],
  ['name', ['name']],
  ['rekey', ['gen', 'check']],
  ['pin', []],
  ['close', []],
])
const HEAD_FIELDS = ['v', 'space', 'owner', 'epoch', 'seq', 'prev', 'kind', 'at', 'sig']
const TOMB_FIELDS = ['v', 'space', 'member', 'inc', 'by', 'device', 'upto', 'at', 'sig']

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
/** Exactly these own fields, no more and none missing. */
const hasFields = (value: Record<string, unknown>, fields: readonly string[]) => {
  const keys = Object.keys(value)
  return keys.length === fields.length && fields.every((field) => Object.hasOwn(value, field))
}
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isBase32Of = (value: unknown, length: number): value is string => {
  if (typeof value !== 'string') return false
  const bytes = base32DecodeExact(value)
  return bytes.ok && bytes.value.length === length
}
/** A group id, an incarnation or a nonce: 16 bytes. */
export const isSpaceId = (value: unknown): value is string => isBase32Of(value, SPACE_ID_BYTES)
const isCheck = (value: unknown): value is string => isBase32Of(value, 32)
const isSig = (value: unknown): value is string => {
  if (typeof value !== 'string' || value === '' || value.length > 256) return false
  return base32DecodeExact(value).ok
}
const isId = (value: unknown): value is PeerId => typeof value === 'string' && isPeerId(value)
/** A name as it travels: 1 to 32 characters, not only spaces. Shown with `cleanHandle`. */
const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_SPACE_NAME_LENGTH && value.trim() !== ''

/** The shape of a chain entry, as it arrives or is read back. Its signature is checked apart. */
export function isSpaceEntry(value: unknown): value is SpaceEntry {
  if (!isRecord(value)) return false
  const { v, space, owner, epoch, seq, prev, kind, at, sig } = value
  if (typeof kind !== 'string') return false
  const own = KIND_FIELDS.get(kind)
  if (own === undefined || !hasFields(value, [...HEAD_FIELDS, ...own])) return false
  if (
    !(
      v === SPACE_ENTRY_CONTEXT &&
      isSpaceId(space) &&
      isId(owner) &&
      isCount(epoch) &&
      isCount(seq) &&
      seq >= 1 &&
      seq <= MAX_SPACE_ENTRIES &&
      (seq === 1 ? prev === '' : isSig(prev)) &&
      isCount(at) &&
      isSig(sig)
    )
  )
    return false
  switch (kind) {
    case 'open':
      return (
        seq === 1 && isSpaceId(value['nonce']) && isName(value['name']) && isCheck(value['check'])
      )
    case 'add':
      return isId(value['member']) && isSpaceId(value['inc']) && isName(value['name'])
    case 'name':
      return isName(value['name'])
    case 'rekey':
      return isCount(value['gen']) && (value['gen'] as number) >= 1 && isCheck(value['check'])
    default:
      return true
  }
}

/** The shape of a tomb, as it arrives or is read back. Its signature is checked apart. */
export function isSpaceTomb(value: unknown): value is SpaceTomb {
  if (!isRecord(value) || !hasFields(value, TOMB_FIELDS)) return false
  const { v, space, member, inc, by, device, upto, at, sig } = value
  if (!isRecord(upto)) return false
  const named = Object.entries(upto)
  return (
    v === SPACE_TOMB_CONTEXT &&
    isSpaceId(space) &&
    isId(member) &&
    isSpaceId(inc) &&
    isId(by) &&
    isId(device) &&
    named.length <= MAX_TOMB_DEVICES &&
    named.every(([key, seq]) => isId(key) && isCount(seq)) &&
    isCount(at) &&
    isSig(sig)
  )
}

/** The fields an entry's signature covers, built from what this release knows. */
function entryFields(entry: UnsignedSpaceEntry): Record<string, Json> {
  const head: Record<string, Json> = {
    v: SPACE_ENTRY_CONTEXT,
    space: entry.space,
    owner: entry.owner,
    epoch: entry.epoch,
    seq: entry.seq,
    prev: entry.prev,
    kind: entry.kind,
    at: entry.at,
  }
  switch (entry.kind) {
    case 'open':
      return { ...head, nonce: entry.nonce, name: entry.name, check: entry.check }
    case 'add':
      return { ...head, member: entry.member, inc: entry.inc, name: entry.name }
    case 'name':
      return { ...head, name: entry.name }
    case 'rekey':
      return { ...head, gen: entry.gen, check: entry.check }
    default:
      return head
  }
}

/** The bytes a chain entry is signed over: what it is, its space, owner and epoch, and itself. */
export const spaceEntryBytes = (entry: UnsignedSpaceEntry): Uint8Array =>
  canonicalBytes(entryFields(entry))

/** The bytes a tomb is signed over: what it is, its space, and itself. */
export const spaceTombBytes = (tomb: UnsignedSpaceTomb): Uint8Array =>
  canonicalBytes({
    v: SPACE_TOMB_CONTEXT,
    space: tomb.space,
    member: tomb.member,
    inc: tomb.inc,
    by: tomb.by,
    device: tomb.device,
    upto: Object.fromEntries(Object.entries(tomb.upto)),
    at: tomb.at,
  })

async function signedBy(crypto: Crypto, signer: PeerId, sig: string, bytes: Uint8Array) {
  const signature = base32DecodeExact(sig)
  return signature.ok && signature.value.length > 0 && crypto.verify(signer, signature.value, bytes)
}

/** Whether `writer` signed this entry, over the bytes this release builds for it. */
export const verifySpaceEntry = (
  crypto: Crypto,
  writer: PeerId,
  entry: SpaceEntry,
): Promise<boolean> => signedBy(crypto, writer, entry.sig, spaceEntryBytes(entry))

/** Whether the tomb's own `device` signed it. */
export const verifySpaceTomb = (crypto: Crypto, tomb: SpaceTomb): Promise<boolean> =>
  signedBy(crypto, tomb.device, tomb.sig, spaceTombBytes(tomb))

export async function signSpaceEntry(
  signer: Signer,
  entry: UnsignedSpaceEntry,
): Promise<SpaceEntry> {
  return { ...entry, sig: base32Encode(await signer.sign(spaceEntryBytes(entry))) }
}

export async function signTomb(signer: Signer, tomb: UnsignedSpaceTomb): Promise<SpaceTomb> {
  return { ...tomb, sig: base32Encode(await signer.sign(spaceTombBytes(tomb))) }
}

/** A signature as Pigeon compares it: its decoded bytes, spelled back; undefined if malformed. */
export function sigKey(sig: string): string | undefined {
  const bytes = base32DecodeExact(sig)
  return bytes.ok && bytes.value.length > 0 ? base32Encode(bytes.value) : undefined
}

/**
 * A group's id: base32 of the first 16 bytes of SHA-256(`pigeon/space/v1/id/` + owner + `/` +
 * nonce). It names its owner, so nobody else can open a group under it.
 */
export async function spaceIdOf(crypto: Crypto, owner: PeerId, nonce: string): Promise<string> {
  const hash = await crypto.sha256(utf8Encode(`pigeon/space/v1/id/${owner}/${nonce}`))
  return base32Encode(hash.subarray(0, SPACE_ID_BYTES))
}

/**
 * A secret's `check`: base32 HMAC-SHA256(secret, `pigeon/space/v1/check`). The chain carries
 * it, never the secret, so anyone holding the chain can check a secret a member forwarded.
 */
export async function secretCheck(crypto: Crypto, secret: Uint8Array): Promise<string> {
  return base32Encode(await crypto.hmacSha256(secret, utf8Encode('pigeon/space/v1/check')))
}
