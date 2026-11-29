// A group space's member list (ADR-0067): a chain only the owner's list writer signs, for opening,
// adds, renames, rekeys, pins and closing, and a grow-only set of tombs from the owner or the
// member, for removals and leaves. Neither needs ordering: what a device shows is worked out
// from the entries and tombs it holds and the device logs it holds, whatever order they came in.
//
// The chain:
// - An entry counts only when signed by the writer of its own `epoch`, an epoch in the owner's
//   device log as this device holds it.
// - Each entry names the one before by its signature's bytes, numbered from 1, from an `open`.
//   An entry for a newer epoch than the one before is a `pin`, and only a pin may be.
// - Of two entries under one `seq`, the newer epoch wins, then the lower signature, with
//   everything after it, as device logs settle.
// - Let E be the owner's newest epoch held. The chain counts up to its newest entry for E, with
//   everything it chains back through. Entries for older epochs past that point count for
//   nothing, whoever signed them. With no entry for E (a recovery since the last pin), the group
//   waits, and nothing counts, until E's writer signs a `pin`.
// - Nothing but a pin follows a `close`. A closed group a recovery made wait is closed again once
//   the new writer pins it.
//
// Tombs:
// - A tomb counts when its device is or was on `by`'s device log, under the Removed devices rule
//   (docs/protocol.md): one stamped at or after its device's removal counts for nothing.
// - It ends its incarnation for good. It may come before its `add`, and is kept for it.
// - A member with no live incarnation keeps their chat entries up to the cut, from tombs alone.
//
// Caps: entries are numbered at most 1,000, and a device keeps at most 1,000 per owner epoch;
// each identity signs at most 1,000 tombs in a space, so a member's own can't crowd out the
// owner's. Only the writer counts live members (at most 12), since that depends on tombs a
// device may not hold yet.
import {
  type DeviceLog,
  deviceState,
  everDevices,
  isTailLog,
  removalsOf,
} from '../devices/device-log.ts'
import { base32DecodeExact, bytesEqual } from '../encoding/bytes.ts'
import type { Crypto, Signer } from '../identity/crypto.ts'
import { isPeerId, type PeerId } from '../identity/identity.ts'
import { cleanHandle } from '../messages/envelope.ts'
import { err, ok, type Result } from '../result/result.ts'
import { STAMP_CAP } from '../shared-log/entry.ts'
import {
  isSpaceEntry,
  isSpaceId,
  isSpaceTomb,
  MAX_SPACE_ENTRIES,
  MAX_SPACE_MEMBERS,
  MAX_SPACE_NAME_LENGTH,
  MAX_SPACE_TOMBS,
  MAX_TOMB_DEVICES,
  SPACE_ENTRY_CONTEXT,
  SPACE_SECRET_BYTES,
  SPACE_TOMB_CONTEXT,
  type SpaceEntry,
  type SpaceTomb,
  secretCheck,
  sigKey,
  signSpaceEntry,
  signTomb,
  spaceIdOf,
  type UnsignedSpaceEntry,
  verifySpaceEntry,
  verifySpaceTomb,
} from './space-entry.ts'

/** The device logs a device holds, by identity: the owner's, and each member's. */
export type SpaceLogs = ReadonlyMap<PeerId, DeviceLog>

/** What a device holds of one group: every entry and tomb that held when it arrived. */
export interface Space {
  readonly space: string
  readonly owner: PeerId
  /** In epoch, `seq` and signature order. */
  readonly entries: readonly SpaceEntry[]
  /** In signature order. */
  readonly tombs: readonly SpaceTomb[]
  /** What arrived before its signer's device log, unchecked, to merge once the log is held. */
  readonly pending?: SpacePending
}

/**
 * Entries for an owner epoch this device holds no `recover` for, and tombs from a device not on
 * `by`'s log as held: kept, oldest first, at most `MAX_PENDING` of each, and checked again at
 * every merge, so a leave from a newly linked device or a pin before its recover counts once the
 * log arrives, with no resend.
 */
export interface SpacePending {
  readonly entries: readonly SpaceEntry[]
  readonly tombs: readonly SpaceTomb[]
}

/** Entries, and tombs, a device keeps before their signer's log. */
export const MAX_PENDING = 64

export type SpaceStatus = 'waiting' | 'open' | 'closed'
export type MemberStatus = 'out' | 'in' | 'closed'

export interface SpaceMember {
  readonly member: PeerId
  /** Their live incarnations: none for the owner, usually one, two after a re-add. */
  readonly incs: readonly string[]
  /** What the owner called them in their newest live `add`; "" for the owner. */
  readonly name: string
}

export interface SpaceView {
  readonly space: string
  readonly owner: PeerId
  readonly status: SpaceStatus
  /** The owner's newest epoch this device holds. */
  readonly epoch: number
  /** The counting chain, from `open`. Empty while waiting. */
  readonly chain: readonly SpaceEntry[]
  /** From `open` or the newest `name`, as shown; "" while waiting. */
  readonly name: string
  /** The newest secret's `gen`: 0 from `open`; -1 while waiting. */
  readonly gen: number
  /** Each `gen`'s check. */
  readonly checks: ReadonlyMap<number, string>
  /** Live members, the owner included. Nobody while waiting. */
  readonly members: ReadonlyMap<PeerId, SpaceMember>
  /** Every incarnation a counting tomb ends, as `member/inc`. */
  readonly ended: ReadonlySet<string>
  /**
   * The tombs that count, in signature order: signed by a device on `by`'s log before its
   * removal. A tomb may name an incarnation no `add` in `chain` made.
   */
  readonly tombs: readonly SpaceTomb[]
  /** For each member with counting tombs and no live incarnation: device to highest chat seq. */
  readonly cuts: ReadonlyMap<PeerId, ReadonlyMap<PeerId, number>>
}

export const emptySpace = (space: string, owner: PeerId): Space => ({
  space,
  owner,
  entries: [],
  tombs: [],
})

/** Who writes each epoch of the owner's log this device holds. */
function epochWriters(log: DeviceLog): ReadonlyMap<number, PeerId> {
  const out = new Map<number, PeerId>()
  if (!isTailLog(log)) out.set(0, log.identity)
  const from = log.from ?? 1
  for (const [index, epoch] of (log.epochs ?? []).entries())
    out.set(from + index, epoch.recover.writer)
  return out
}

interface Node {
  readonly entry: SpaceEntry
  readonly key: string
  readonly prev: string
  readonly children: Node[]
  valid: boolean
  /** The epochs of this entry and every valid entry chained after it. */
  reach: ReadonlySet<number>
}

/** Every held entry that counts by its signature, linked to the one it names. */
interface Tree {
  readonly epoch: number
  readonly nodes: ReadonlyMap<string, Node>
  readonly roots: readonly Node[]
}

/** Whether `child` may follow `parent`, as `parent`'s chain reads up to it. */
function follows(
  parent: Node,
  child: Node,
  state: { readonly gen: number; readonly closed: boolean; readonly incs: ReadonlySet<string> },
  owner: PeerId,
): boolean {
  const entry = child.entry
  if (entry.seq !== parent.entry.seq + 1 || entry.kind === 'open') return false
  // Only a pin starts a newer epoch, and only a pin follows a close.
  if ((entry.kind === 'pin') !== entry.epoch > parent.entry.epoch) return false
  if (entry.epoch < parent.entry.epoch || (state.closed && entry.kind !== 'pin')) return false
  if (entry.kind === 'add') return entry.member !== owner && !state.incs.has(entry.inc)
  if (entry.kind === 'rekey') return entry.gen === state.gen + 1
  return true
}

async function readTree(crypto: Crypto, space: Space, log: DeviceLog | undefined): Promise<Tree> {
  const nodes = new Map<string, Node>()
  if (log === undefined || log.identity !== space.owner) return { epoch: 0, nodes, roots: [] }
  const writers = epochWriters(log)
  const epoch = deviceState(log).epoch
  for (const entry of space.entries) {
    if (entry.space !== space.space || entry.owner !== space.owner) continue
    const writer = writers.get(entry.epoch)
    const key = sigKey(entry.sig)
    const prev = entry.prev === '' ? '' : sigKey(entry.prev)
    if (writer === undefined || key === undefined || prev === undefined || nodes.has(key)) continue
    if (!(await verifySpaceEntry(crypto, writer, entry))) continue
    nodes.set(key, { entry, key, prev, children: [], valid: false, reach: new Set() })
  }
  const roots: Node[] = []
  for (const node of nodes.values()) {
    const { entry } = node
    if (node.prev !== '') nodes.get(node.prev)?.children.push(node)
    else if (entry.kind === 'open' && entry.seq === 1)
      if ((await spaceIdOf(crypto, space.owner, entry.nonce)) === space.space) roots.push(node)
  }
  // Each entry names one before it, so every entry has one way back to an `open`: walk down from
  // each, carrying what its chain has read so far, and keep the entries that may follow it.
  const incs = new Set<string>()
  const visit = (node: Node, gen: number, closed: boolean): ReadonlySet<number> => {
    node.valid = true
    const { entry } = node
    const added = entry.kind === 'add' ? entry.inc : undefined
    if (added !== undefined) incs.add(added)
    const state = {
      gen: entry.kind === 'rekey' ? entry.gen : gen,
      closed: closed || entry.kind === 'close',
      incs,
    }
    const reach = new Set([entry.epoch])
    for (const child of node.children)
      if (follows(node, child, state, space.owner))
        for (const reached of visit(child, state.gen, state.closed)) reach.add(reached)
    if (added !== undefined) incs.delete(added)
    node.reach = reach
    return reach
  }
  for (const root of roots) visit(root, 0, false)
  return { epoch, nodes, roots }
}

/** The better of two entries under one `seq`: the newer epoch, then the lower signature. */
const better = (a: Node, b: Node) =>
  a.entry.epoch !== b.entry.epoch ? a.entry.epoch > b.entry.epoch : a.key < b.key

/**
 * The chain as it counts up to epoch `epoch`: from an `open`, at each step the best entry that
 * leads to one for `epoch`, and on to the end of that epoch's entries. Empty if none leads there.
 */
function chainTo(tree: Tree, epoch: number): readonly Node[] {
  const out: Node[] = []
  let options = tree.roots
  for (;;) {
    let best: Node | undefined
    for (const node of options)
      if (node.valid && node.entry.epoch <= epoch && node.reach.has(epoch))
        if (best === undefined || better(node, best)) best = node
    if (best === undefined) return out
    out.push(best)
    options = best.children
  }
}

const incKey = (member: PeerId, inc: string) => `${member}/${inc}`

/** Each tomb that counts: signed by its device, on `by`'s log, before that device's removal. */
async function countingTombs(crypto: Crypto, space: Space, logs: SpaceLogs) {
  const out: SpaceTomb[] = []
  const seen = new Set<string>()
  const known = new Map<
    PeerId,
    { ever: ReadonlySet<PeerId>; removals: ReturnType<typeof removalsOf> }
  >()
  for (const tomb of space.tombs) {
    if (tomb.space !== space.space || tomb.member === space.owner) continue
    if (tomb.by !== space.owner && tomb.by !== tomb.member) continue
    const key = sigKey(tomb.sig)
    if (key === undefined || seen.has(key) || tomb.at > STAMP_CAP) continue
    let signers = known.get(tomb.by)
    if (signers === undefined) {
      const log = logs.get(tomb.by)
      if (log === undefined || log.identity !== tomb.by) continue
      signers = { ever: everDevices(log), removals: removalsOf(log) }
      known.set(tomb.by, signers)
    }
    if (!signers.ever.has(tomb.device)) continue
    const removal = signers.removals.get(tomb.device)
    if (removal !== undefined && tomb.at >= removal.at) continue
    if (!(await verifySpaceTomb(crypto, tomb))) continue
    seen.add(key)
    out.push(tomb)
  }
  return out
}

/**
 * The counting tombs that decide something: per incarnation, each tomb that has the lowest `upto`
 * for some device it names, or the one with the lowest signature when none names a device. The
 * same ends and cuts follow from these as from every tomb held, so a space card needn't carry a
 * member's thousand leaves of one incarnation.
 */
export async function decidingTombs(
  crypto: Crypto,
  space: Space,
  logs: SpaceLogs,
): Promise<readonly SpaceTomb[]> {
  const groups = new Map<string, SpaceTomb[]>()
  for (const tomb of await countingTombs(crypto, space, logs)) {
    const key = incKey(tomb.member, tomb.inc)
    groups.set(key, [...(groups.get(key) ?? []), tomb])
  }
  const out: SpaceTomb[] = []
  for (const group of groups.values()) {
    const sorted = [...group].sort(compareTombs)
    const lowest = new Map<PeerId, { readonly seq: number; readonly tomb: SpaceTomb }>()
    for (const tomb of sorted)
      for (const [device, seq] of Object.entries(tomb.upto)) {
        const best = lowest.get(device)
        if (best === undefined || seq < best.seq) lowest.set(device, { seq, tomb })
      }
    const chosen = new Set([...lowest.values()].map((best) => best.tomb))
    if (chosen.size === 0 && sorted[0] !== undefined) chosen.add(sorted[0])
    out.push(...chosen)
  }
  return out.sort(compareTombs)
}

/**
 * The cut for each member with counting tombs and no live incarnation: per incarnation, the
 * lowest `upto` over its tombs for each device they name; then per device the highest of those
 * over the member's incarnations. A device no tomb names gets nothing.
 */
function cutsOf(tombs: readonly SpaceTomb[], live: ReadonlySet<PeerId>) {
  const perInc = new Map<PeerId, Map<string, Map<PeerId, number>>>()
  for (const tomb of tombs) {
    if (live.has(tomb.member)) continue
    const incs = perInc.get(tomb.member) ?? new Map<string, Map<PeerId, number>>()
    perInc.set(tomb.member, incs)
    const lowest = incs.get(tomb.inc) ?? new Map<PeerId, number>()
    incs.set(tomb.inc, lowest)
    for (const [device, seq] of Object.entries(tomb.upto))
      lowest.set(device, Math.min(lowest.get(device) ?? Number.POSITIVE_INFINITY, seq))
  }
  const cuts = new Map<PeerId, ReadonlyMap<PeerId, number>>()
  for (const [member, incs] of perInc) {
    const cut = new Map<PeerId, number>()
    for (const lowest of incs.values())
      for (const [device, seq] of lowest) cut.set(device, Math.max(cut.get(device) ?? -1, seq))
    cuts.set(member, cut)
  }
  return cuts
}

/** What a group shows on this device, from what it holds and the device logs it holds. */
export async function spaceView(crypto: Crypto, space: Space, logs: SpaceLogs): Promise<SpaceView> {
  const tree = await readTree(crypto, space, logs.get(space.owner))
  const chain = chainTo(tree, tree.epoch).map((node) => node.entry)
  return viewOf(space, tree.epoch, chain, await countingTombs(crypto, space, logs), false)
}

/**
 * The view, but while the group waits after a recovery, read from the best head this device holds
 * rather than from nothing: still `waiting`, with the members, names and checks that chain gives.
 * Who to pass the group's state to, and which secrets hold, while the new writer hasn't pinned.
 * Nothing is sealed by it.
 */
export async function heldView(crypto: Crypto, space: Space, logs: SpaceLogs): Promise<SpaceView> {
  const tree = await readTree(crypto, space, logs.get(space.owner))
  const counting = chainTo(tree, tree.epoch).map((node) => node.entry)
  const tombs = await countingTombs(crypto, space, logs)
  if (counting.length > 0) return viewOf(space, tree.epoch, counting, tombs, false)
  return viewOf(space, tree.epoch, bestOlder(tree), tombs, true)
}

/** While waiting: the chain as it counts to the newest older epoch that has one. */
function bestOlder(tree: Tree): readonly SpaceEntry[] {
  const older = [...tree.nodes.values()]
    .filter((node) => node.valid)
    .map((node) => node.entry.epoch)
  return chainTo(tree, Math.max(-1, ...older)).map((node) => node.entry)
}

function viewOf(
  space: Space,
  epoch: number,
  chain: readonly SpaceEntry[],
  tombs: readonly SpaceTomb[],
  waiting: boolean,
): SpaceView {
  const ended = new Set(tombs.map((tomb) => incKey(tomb.member, tomb.inc)))
  const members = new Map<PeerId, SpaceMember>()
  const checks = new Map<number, string>()
  let name = ''
  let gen = -1
  let closed = false
  for (const entry of chain) {
    switch (entry.kind) {
      case 'open':
        members.set(space.owner, { member: space.owner, incs: [], name: '' })
        name = entry.name
        gen = 0
        checks.set(0, entry.check)
        break
      case 'add': {
        if (ended.has(incKey(entry.member, entry.inc))) break
        const incs = members.get(entry.member)?.incs ?? []
        members.set(entry.member, {
          member: entry.member,
          incs: [...incs, entry.inc],
          name: cleanHandle(entry.name) || 'Friend',
        })
        break
      }
      case 'name':
        name = entry.name
        break
      case 'rekey':
        gen = entry.gen
        checks.set(entry.gen, entry.check)
        break
      case 'close':
        closed = true
        break
      case 'pin':
        break
    }
  }
  return {
    space: space.space,
    owner: space.owner,
    status: waiting || chain.length === 0 ? 'waiting' : closed ? 'closed' : 'open',
    epoch,
    chain,
    name: cleanHandle(name) || (chain.length === 0 ? '' : 'Group'),
    gen,
    checks,
    members,
    ended,
    tombs: [...tombs].sort(compareTombs),
    cuts: cutsOf(tombs, new Set(members.keys())),
  }
}

/**
 * The chain a device passes on: the counting chain, or, while the group waits after a recovery,
 * the best head it holds, so the new writer's pin finds what it chains to.
 */
export async function heldChain(
  crypto: Crypto,
  space: Space,
  logs: SpaceLogs,
): Promise<readonly SpaceEntry[]> {
  const tree = await readTree(crypto, space, logs.get(space.owner))
  const counting = chainTo(tree, tree.epoch)
  if (counting.length > 0) return counting.map((node) => node.entry)
  return bestOlder(tree)
}

/** A member's state in ADR-0067's table: `in` while live, `closed` once the group is. */
export function memberStatus(view: SpaceView, member: PeerId): MemberStatus {
  const added =
    member === view.owner ||
    view.chain.some((entry) => entry.kind === 'add' && entry.member === member)
  if (view.status === 'closed' && added) return 'closed'
  return view.members.has(member) ? 'in' : 'out'
}

/** Whether a member device's chat entry numbered `seq` counts: all while live, else to the cut. */
export function chatCounts(view: SpaceView, member: PeerId, device: PeerId, seq: number): boolean {
  if (view.members.has(member)) return true
  const cut = view.cuts.get(member)?.get(device)
  return cut !== undefined && seq <= cut
}

/** Whether `secret` is the group's secret numbered `gen`, by that gen's check in the chain. */
export async function secretHolds(
  crypto: Crypto,
  view: SpaceView,
  gen: number,
  secret: Uint8Array,
): Promise<boolean> {
  const check = view.checks.get(gen)
  if (check === undefined) return false
  const want = base32DecodeExact(check)
  const got = base32DecodeExact(await secretCheck(crypto, secret))
  return want.ok && got.ok && bytesEqual(want.value, got.value)
}

const compareEntries = (a: SpaceEntry, b: SpaceEntry) =>
  a.epoch - b.epoch || a.seq - b.seq || (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0)
const compareTombs = (a: SpaceTomb, b: SpaceTomb) => (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0)

/** The newest `MAX_PENDING` of `items`, one per signature, oldest first. */
function keepPending<T extends { readonly sig: string }>(items: readonly T[]): readonly T[] {
  const seen = new Map<string, T>()
  for (const item of items) {
    const key = sigKey(item.sig)
    if (key === undefined) continue
    seen.delete(key)
    seen.set(key, item)
  }
  return [...seen.values()].slice(-MAX_PENDING)
}

const sameItems = (a: readonly { sig: string }[], b: readonly { sig: string }[]) =>
  a.length === b.length && a.every((item, index) => item.sig === b[index]?.sig)

/**
 * Ours with whatever of theirs holds, from any member: an entry signed by its epoch's writer, a
 * tomb signed by a device that is or was on `by`'s log. What can't be checked yet, an entry for
 * an epoch whose `recover` isn't held or a tomb from a device not on `by`'s log as held, is kept
 * pending and checked again at every merge, so merging a newer device log with nothing else
 * (`theirs` empty) takes it. Anything else is dropped, and ours is returned as it was when
 * nothing is new.
 */
export async function mergeSpace(
  crypto: Crypto,
  ours: Space,
  theirs: { readonly entries?: readonly unknown[]; readonly tombs?: readonly unknown[] },
  logs: SpaceLogs,
): Promise<Space> {
  const entries = [...ours.entries]
  const tombs = [...ours.tombs]
  const held = new Set([...entries, ...tombs].map((item) => sigKey(item.sig)))
  const ownerLog = logs.get(ours.owner)
  const writers =
    ownerLog?.identity === ours.owner ? epochWriters(ownerLog) : new Map<number, PeerId>()
  const perEpoch = new Map<number, number>()
  for (const entry of entries) perEpoch.set(entry.epoch, (perEpoch.get(entry.epoch) ?? 0) + 1)
  const perSigner = new Map<PeerId, number>()
  for (const tomb of tombs) perSigner.set(tomb.by, (perSigner.get(tomb.by) ?? 0) + 1)
  const waitingEntries: SpaceEntry[] = []
  const waitingTombs: SpaceTomb[] = []
  let changed = false

  for (const entry of [...(ours.pending?.entries ?? []), ...(theirs.entries ?? [])]) {
    if (!isSpaceEntry(entry) || entry.space !== ours.space || entry.owner !== ours.owner) continue
    const writer = writers.get(entry.epoch)
    const key = sigKey(entry.sig)
    if (key === undefined || held.has(key)) continue
    if (writer === undefined) {
      waitingEntries.push(entry)
      continue
    }
    if ((perEpoch.get(entry.epoch) ?? 0) >= MAX_SPACE_ENTRIES) continue
    if (!(await verifySpaceEntry(crypto, writer, entry))) continue
    held.add(key)
    perEpoch.set(entry.epoch, (perEpoch.get(entry.epoch) ?? 0) + 1)
    entries.push(entry)
    changed = true
  }
  const signers = new Map<PeerId, ReadonlySet<PeerId>>()
  for (const tomb of [...(ours.pending?.tombs ?? []), ...(theirs.tombs ?? [])]) {
    if (!isSpaceTomb(tomb) || tomb.space !== ours.space || tomb.member === ours.owner) continue
    if (tomb.by !== ours.owner && tomb.by !== tomb.member) continue
    const key = sigKey(tomb.sig)
    if (key === undefined || held.has(key)) continue
    const log = logs.get(tomb.by)
    let ever = signers.get(tomb.by)
    if (ever === undefined && log?.identity === tomb.by) {
      ever = everDevices(log)
      signers.set(tomb.by, ever)
    }
    if (ever?.has(tomb.device) !== true) {
      waitingTombs.push(tomb)
      continue
    }
    if ((perSigner.get(tomb.by) ?? 0) >= MAX_SPACE_TOMBS) continue
    if (!(await verifySpaceTomb(crypto, tomb))) continue
    held.add(key)
    perSigner.set(tomb.by, (perSigner.get(tomb.by) ?? 0) + 1)
    tombs.push(tomb)
    changed = true
  }
  const pending = {
    entries: keepPending(waitingEntries.filter((entry) => !held.has(sigKey(entry.sig)))),
    tombs: keepPending(waitingTombs.filter((tomb) => !held.has(sigKey(tomb.sig)))),
  }
  const pendingChanged =
    !sameItems(pending.entries, ours.pending?.entries ?? []) ||
    !sameItems(pending.tombs, ours.pending?.tombs ?? [])
  if (!changed && !pendingChanged) return ours
  const { pending: _, ...rest } = ours
  return {
    ...rest,
    entries: changed ? entries.sort(compareEntries) : ours.entries,
    tombs: changed ? tombs.sort(compareTombs) : ours.tombs,
    ...(pending.entries.length + pending.tombs.length === 0 ? {} : { pending }),
  }
}

/** A name as the writer signs it: stripped as handles are, at most 32 characters. */
const signedName = (name: string) =>
  cleanHandle(name)
    .slice(0, MAX_SPACE_NAME_LENGTH)
    .replace(/[\ud800-\udbff]$/, '')
    .trim()

const validAt = (at: number) => Number.isSafeInteger(at) && at >= 0

export type SpaceWriteError =
  | 'not-writer'
  | 'waiting'
  | 'closed'
  | 'full'
  | 'too-many-members'
  | 'not-allowed'

/** A change the writer signs into an open group, or the `pin` that ends a wait. */
export type SpaceWrite =
  | { readonly kind: 'add'; readonly member: PeerId; readonly inc: string; readonly name: string }
  | { readonly kind: 'name'; readonly name: string }
  | { readonly kind: 'rekey'; readonly secret: Uint8Array }
  /** After a recovery: chain to `after` (the head held when signing the recover), or the best. */
  | { readonly kind: 'pin'; readonly after?: string }
  | { readonly kind: 'close' }

export type SpaceWritten = { readonly space: Space; readonly entry: SpaceEntry }

/**
 * Starts a group, signed by the writer of the owner's newest epoch. The caller makes the 16-byte
 * nonce and the 32-byte secret; the secret stays out of the entry, which holds only its check.
 */
export async function openSpace(
  crypto: Crypto,
  ownerLog: DeviceLog,
  signer: Signer,
  change: { readonly nonce: string; readonly name: string; readonly secret: Uint8Array },
  at: number,
): Promise<Result<SpaceWritten, SpaceWriteError>> {
  const state = deviceState(ownerLog)
  if (signer.id !== state.writer) return err('not-writer')
  const name = signedName(change.name)
  if (!validAt(at) || name === '' || !isSpaceId(change.nonce)) return err('not-allowed')
  if (change.secret.length !== SPACE_SECRET_BYTES) return err('not-allowed')
  const owner = ownerLog.identity
  const space = await spaceIdOf(crypto, owner, change.nonce)
  const entry = await signSpaceEntry(signer, {
    v: SPACE_ENTRY_CONTEXT,
    space,
    owner,
    epoch: state.epoch,
    seq: 1,
    prev: '',
    kind: 'open',
    nonce: change.nonce,
    name,
    check: await secretCheck(crypto, change.secret),
    at,
  })
  return ok({ space: { space, owner, entries: [entry], tombs: [] }, entry })
}

/**
 * Signs one change onto the chain this device holds, as the writer of the owner's newest epoch.
 * After a recovery the only change taken is the `pin`; after a close, nothing.
 */
export async function appendSpaceEntry(
  crypto: Crypto,
  space: Space,
  logs: SpaceLogs,
  signer: Signer,
  write: SpaceWrite,
  at: number,
): Promise<Result<SpaceWritten, SpaceWriteError>> {
  const ownerLog = logs.get(space.owner)
  if (ownerLog?.identity !== space.owner) return err('not-writer')
  const state = deviceState(ownerLog)
  if (signer.id !== state.writer) return err('not-writer')
  if (!validAt(at)) return err('not-allowed')
  const view = await spaceView(crypto, space, logs)
  const head = { v: SPACE_ENTRY_CONTEXT, space: space.space, owner: space.owner, at } as const

  let unsigned: UnsignedSpaceEntry
  if (write.kind === 'pin') {
    if (view.status !== 'waiting') return err('not-allowed')
    const tree = await readTree(crypto, space, ownerLog)
    let last: Node | undefined
    if (write.after !== undefined) {
      const named = sigKey(write.after)
      last = named === undefined ? undefined : tree.nodes.get(named)
      if (last?.valid !== true || last.entry.epoch >= tree.epoch) return err('not-allowed')
    } else {
      // The best head held: the chain as it counts to the newest older epoch that has one.
      const older = [...tree.nodes.values()]
        .filter((node) => node.valid)
        .map((node) => node.entry.epoch)
      last = chainTo(tree, Math.max(-1, ...older)).at(-1)
    }
    if (last === undefined) return err('not-allowed')
    if (last.entry.seq >= MAX_SPACE_ENTRIES) return err('full')
    unsigned = {
      ...head,
      epoch: state.epoch,
      seq: last.entry.seq + 1,
      prev: last.entry.sig,
      kind: 'pin',
    }
  } else {
    if (view.status === 'waiting') return err('waiting')
    if (view.status === 'closed') return err('closed')
    const last = view.chain.at(-1)
    if (last === undefined) return err('waiting')
    // The last two numbers are kept for a close and the pin after it, so a full group can still
    // be closed, and pinned after its owner's recovery.
    const room = write.kind === 'close' ? MAX_SPACE_ENTRIES - 1 : MAX_SPACE_ENTRIES - 2
    if (last.seq >= room) return err('full')
    const next = { ...head, epoch: state.epoch, seq: last.seq + 1, prev: last.sig }
    switch (write.kind) {
      case 'add': {
        const name = signedName(write.name)
        const used = view.chain.some((entry) => entry.kind === 'add' && entry.inc === write.inc)
        if (!isPeerId(write.member) || write.member === space.owner) return err('not-allowed')
        if (!isSpaceId(write.inc) || used || name === '') return err('not-allowed')
        if (!view.members.has(write.member) && view.members.size >= MAX_SPACE_MEMBERS)
          return err('too-many-members')
        unsigned = { ...next, kind: 'add', member: write.member, inc: write.inc, name }
        break
      }
      case 'name': {
        const name = signedName(write.name)
        if (name === '') return err('not-allowed')
        unsigned = { ...next, kind: 'name', name }
        break
      }
      case 'rekey':
        if (write.secret.length !== SPACE_SECRET_BYTES) return err('not-allowed')
        unsigned = {
          ...next,
          kind: 'rekey',
          gen: view.gen + 1,
          check: await secretCheck(crypto, write.secret),
        }
        break
      case 'close':
        unsigned = { ...next, kind: 'close' }
        break
    }
  }
  const entry = await signSpaceEntry(signer, unsigned)
  const entries = [...space.entries, entry].sort(compareEntries)
  return ok({ space: { ...space, entries }, entry })
}

/**
 * Signs a tomb ending `member`'s incarnation `inc`: a leave when `by` is the member, a removal
 * when it is the owner. Undefined for one that could never count. Merge it in with `mergeSpace`,
 * which checks the signing device is on `by`'s log.
 */
export async function signSpaceTomb(
  signer: Signer,
  space: Space,
  change: {
    readonly member: PeerId
    readonly inc: string
    readonly by: PeerId
    readonly upto: Readonly<Record<PeerId, number>>
  },
  at: number,
): Promise<SpaceTomb | undefined> {
  const { member, inc, by } = change
  if (!isPeerId(member) || member === space.owner || !isSpaceId(inc)) return undefined
  if (by !== space.owner && by !== member) return undefined
  const upto = Object.entries(change.upto)
  if (upto.length > MAX_TOMB_DEVICES || !validAt(at)) return undefined
  if (!upto.every(([device, seq]) => isPeerId(device) && validAt(seq))) return undefined
  return signTomb(signer, {
    v: SPACE_TOMB_CONTEXT,
    space: space.space,
    member,
    inc,
    by,
    device: signer.id,
    upto: Object.fromEntries(upto),
    at,
  })
}
