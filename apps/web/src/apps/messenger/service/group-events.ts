// A group's changes as its chat's lines draw them (#313), from what counts (ADR-0067): the
// counting chain in its own order, and the counting tombs among it.
//
// - Nothing while the group waits after an owner recovery: the chain held then may be one the
//   new writer never pins.
// - Chain entries keep the chain's order. `at` is the signer's clock and orders nothing.
// - A tomb draws a line only for an incarnation an `add` in the chain made, once, from its
//   earliest counting tomb, and only when it ends the member's last live incarnation. It goes
//   after its own `add`, and among the later entries by `at`, its only clock.
import { cleanHandle, type PeerId, type SpaceTomb, type SpaceView } from '@pigeon/core'

/**
 * What happened to a group, for the chat's lines: who made it, added (`again` for a re-add), left
 * or was removed, a rename, a close, and the pin a new owner device opened it with after a
 * recovery. `id` is the entry's or tomb's signature, `by` the signer's identity, `at` the signer's
 * clock.
 */
export type GroupEvent = {
  readonly id: string
  readonly at: number
  readonly by: PeerId
} & (
  | { readonly kind: 'open' | 'name'; readonly name: string }
  | {
      readonly kind: 'add'
      readonly member: PeerId
      readonly name: string
      readonly again: boolean
    }
  | { readonly kind: 'leave' | 'remove'; readonly member: PeerId; readonly name: string }
  | { readonly kind: 'close' | 'pin' }
)

const incKey = (member: PeerId, inc: string) => `${member}/${inc}`
const bySig = (a: SpaceTomb, b: SpaceTomb) => (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0)

/** The group's changes, oldest first. `nameOf` names a member, in it or not. */
export function groupEvents(view: SpaceView, nameOf: (member: PeerId) => string): GroupEvent[] {
  if (view.status === 'waiting') return []
  const chain: { readonly event: GroupEvent; readonly inc?: string }[] = []
  const addedAt = new Map<string, number>()
  const seen = new Set<PeerId>()
  for (const entry of view.chain) {
    const head = { id: entry.sig, at: entry.at, by: view.owner }
    switch (entry.kind) {
      case 'open':
      case 'name':
        chain.push({
          event: { ...head, kind: entry.kind, name: cleanHandle(entry.name) || 'Group' },
        })
        break
      case 'add':
        addedAt.set(incKey(entry.member, entry.inc), chain.length)
        chain.push({
          event: {
            ...head,
            kind: 'add',
            member: entry.member,
            name: nameOf(entry.member),
            again: seen.has(entry.member),
          },
          inc: entry.inc,
        })
        seen.add(entry.member)
        break
      case 'close':
      case 'pin':
        chain.push({ event: { ...head, kind: entry.kind } })
        break
      case 'rekey':
        break
    }
  }
  // Per incarnation the chain made, the earliest tomb that ends it.
  const ends = new Map<string, SpaceTomb>()
  for (const tomb of view.tombs) {
    const key = incKey(tomb.member, tomb.inc)
    if (!addedAt.has(key)) continue
    const held = ends.get(key)
    if (held === undefined || tomb.at < held.at || (tomb.at === held.at && bySig(tomb, held) < 0))
      ends.set(key, tomb)
  }
  let pending = [...ends.values()].sort((a, b) => a.at - b.at || bySig(a, b))
  const live = new Map<PeerId, Set<string>>()
  const out: GroupEvent[] = []
  const end = (tomb: SpaceTomb) => {
    const incs = live.get(tomb.member)
    incs?.delete(tomb.inc)
    // Still in by another incarnation: nobody left.
    if (incs !== undefined && incs.size > 0) return
    out.push({
      id: tomb.sig,
      at: tomb.at,
      by: tomb.by,
      kind: tomb.by === tomb.member ? 'leave' : 'remove',
      member: tomb.member,
      name: nameOf(tomb.member),
    })
  }
  chain.forEach(({ event, inc }, index) => {
    const due = pending.filter(
      (tomb) => (addedAt.get(incKey(tomb.member, tomb.inc)) ?? index) < index && tomb.at < event.at,
    )
    if (due.length > 0) {
      pending = pending.filter((tomb) => !due.includes(tomb))
      for (const tomb of due) end(tomb)
    }
    out.push(event)
    if (event.kind === 'add' && inc !== undefined)
      live.set(event.member, new Set([...(live.get(event.member) ?? []), inc]))
  })
  for (const tomb of pending) end(tomb)
  return out
}
