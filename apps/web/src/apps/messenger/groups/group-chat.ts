// What a group's chat puts on the screen (#313), in #237's panels: each member's runs under their
// name in their own colour, one mark on each message of yours that opens where it stands with
// everyone, the gaps named under it, the group's changes as etched lines among the messages,
// letters that came while you were away folded into one envelope naming everyone who left them,
// and who's typing.
import type { LogEntry, PeerId } from '@pigeon/core'
import type { MarkPerson, MessageEntry, TranscriptEntry } from '../../../ui/transcript/entries.ts'
import { clockTime, dayLabel, fullTime, sameDay } from '../live-conversation/clock-text.ts'
import { showsMark, type Way } from '../live-conversation/panels.ts'
import type { GroupDelivery } from '../service/group-letters.ts'
import { authorOf, type GroupEvent, type GroupView } from '../service/group-spaces.ts'

/** "Ann", "Ann and Ben", "Ann, Ben and Cat". */
export function namesText(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** How many member colours there are: `--pg-member-0` to `--pg-member-7` in tokens.css. */
export const MEMBER_COLOURS = 8

/** The CSS colour of member colour `index`. */
export const memberColour = (index: number): string => `var(--pg-member-${index})`

/** For a sender the group no longer knows: their name, still, in a quiet grey. */
export const UNKNOWN_COLOUR = 'var(--pg-text-muted)'

/** FNV-1a over the id: a slot that's the same on every device. */
function slotOf(id: PeerId): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % MEMBER_COLOURS
}

/**
 * Each member's colour, the same on every device that holds the same chain: the owner, then
 * everyone in the order they were first added, takes the slot their id hashes to, or the next
 * one nobody before them has. Nobody's colour changes when someone joins or leaves. Past eight
 * people, slots repeat.
 */
export function memberColours(view: Pick<GroupView, 'owner' | 'members' | 'events'>) {
  const order = [
    view.owner,
    ...view.events.flatMap((event) => (event.kind === 'add' ? [event.member] : [])),
    ...view.members.map((member) => member.id),
  ]
  const out = new Map<PeerId, string>()
  const taken = new Set<number>()
  for (const id of order) {
    if (out.has(id)) continue
    let slot = slotOf(id)
    if (taken.size < MEMBER_COLOURS) while (taken.has(slot)) slot = (slot + 1) % MEMBER_COLOURS
    taken.add(slot)
    out.set(id, memberColour(slot))
  }
  return out
}

/** "Ren is typing...", "Ren and Sam are typing...", "Ren, Sam and 2 others are typing...". */
export function typingText(view: Pick<GroupView, 'members'>): string {
  const names = view.members.filter((member) => member.typing === true).map((one) => one.name)
  if (names.length === 0) return ''
  if (names.length === 1) return `${names[0]} is typing...`
  if (names.length <= 3) return `${namesText(names)} are typing...`
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} others are typing...`
}

/**
 * What a message of yours says of its way in one sentence: who has it, who it's mailed to, who
 * it isn't mailed to yet, and who joined after it was written. The mark's tooltip.
 */
export function deliveryText(view: GroupView, delivery: GroupDelivery | undefined): string {
  if (delivery === undefined) return ''
  if (delivery.sealing === true) return 'Sealing a letter...'
  const name = nameIn(view)
  const lines: string[] = []
  if (receivedByAll(view, delivery)) lines.push('Everyone has it.')
  else if (delivery.has.length > 0)
    lines.push(
      `${namesText(delivery.has.map(name))} ${delivery.has.length === 1 ? 'has' : 'have'} it.`,
    )
  if (delivery.mailed.length > 0) lines.push(`Mailed to ${namesText(delivery.mailed.map(name))}.`)
  if (delivery.notMailed.length > 0)
    lines.push(`Not mailed to ${namesText(delivery.notMailed.map(name))} yet.`)
  if (delivery.joinedAfter.length > 0)
    lines.push(`Written before ${namesText(delivery.joinedAfter.map(name))} joined.`)
  return lines.join(' ')
}

const nameIn = (view: GroupView) => (id: PeerId) =>
  view.members.find((member) => member.id === id)?.name ?? 'Someone'

/** Everyone it was written to has it: every other member but those who joined after. */
function receivedByAll(view: GroupView, delivery: GroupDelivery): boolean {
  const to = view.members.filter(
    (member) => !member.you && !delivery.joinedAfter.includes(member.id),
  )
  return to.length > 0 && to.every((member) => delivery.has.includes(member.id))
}

/**
 * The mark of a message of yours, with the list it opens, and a line under the panel naming each
 * gap: who it isn't mailed to yet, and who joined after it was written and why that's no fault.
 * Nothing for a message with no word from the mail yet.
 */
export function groupWay(
  view: GroupView,
  delivery: GroupDelivery | undefined,
  colours: ReadonlyMap<PeerId, string> = memberColours(view),
): Way | undefined {
  if (delivery === undefined) return undefined
  if (delivery.sealing === true) return { mark: { state: 'sealing', text: 'Sealing' } }
  const name = nameIn(view)
  const others = view.members.filter((member) => !member.you)
  const people: MarkPerson[] = others.map((member) => ({
    name: member.name,
    text: delivery.has.includes(member.id)
      ? 'has it'
      : delivery.joinedAfter.includes(member.id)
        ? 'joined after it was written'
        : delivery.mailed.includes(member.id)
          ? 'mailed, not received yet'
          : delivery.notMailed.includes(member.id)
            ? 'not mailed yet'
            : 'no word yet',
    ...((accent) => (accent === undefined ? {} : { accent }))(colours.get(member.id)),
  }))
  const gaps: string[] = []
  if (delivery.notMailed.length > 0)
    gaps.push(`Not mailed to ${namesText(delivery.notMailed.map(name))} yet.`)
  if (delivery.joinedAfter.length > 0) {
    const joined = delivery.joinedAfter.map(name)
    gaps.push(
      `${namesText(joined)} joined after this was written, so it isn't on its way to ${joined.length === 1 ? 'them' : 'them all'}.`,
    )
  }
  const note = gaps.length === 0 ? {} : { note: { text: gaps.join(' '), bad: false } }
  const detail = deliveryText(view, delivery)
  const reached = others.filter((member) => !delivery.joinedAfter.includes(member.id)).length
  if (receivedByAll(view, delivery))
    return { mark: { state: 'received', text: 'Received by everyone', detail, people }, ...note }
  if (delivery.notMailed.length > 0)
    return {
      mark: {
        state: 'failed',
        text: `Not mailed to ${namesText(delivery.notMailed.map(name))} yet`,
        detail,
        people,
      },
      ...note,
    }
  if (delivery.has.length > 0)
    return {
      mark: {
        state: 'mailed',
        text: `Received by ${delivery.has.length} of ${reached}`,
        detail,
        people,
      },
      ...note,
    }
  if (delivery.mailed.length > 0)
    return { mark: { state: 'mailed', text: 'Mailed', detail, people }, ...note }
  return gaps.length === 0 ? undefined : note
}

/** A change to the group, as its etched line says it. `self` is your identity. */
export function eventText(view: GroupView, event: GroupEvent, self: PeerId): string {
  const owner = event.by === self ? 'You' : view.ownerName
  const who = (member: PeerId, name: string) => (member === self ? 'you' : name)
  const at = clockTime(event.at)
  switch (event.kind) {
    case 'open':
      return `${owner} made ${event.name} at ${at}.`
    case 'name':
      return `${owner} renamed the group ${event.name}.`
    case 'add':
      return `${owner} added ${who(event.member, event.name)}${event.again ? ' again' : ''}.`
    case 'leave':
      return event.member === self ? 'You left the group.' : `${event.name} left the group.`
    case 'remove':
      return `${owner} removed ${who(event.member, event.name)}.`
    case 'close':
      return `${owner} closed the group. Its chat stays here to read.`
    case 'pin':
      return event.by === self
        ? 'You opened the group again on your new device.'
        : `${view.ownerName} opened the group again on a new device.`
  }
}

export interface GroupChatOptions {
  /** Your identity. */
  readonly self: PeerId
  /** Your handle, on your own panels. */
  readonly selfName: string
  /** Which entries are yours: written on any of your devices. */
  readonly isMine: (author: PeerId) => boolean
  /** Where each message stands with the mail. */
  readonly deliveryOf: (entry: LogEntry) => GroupDelivery | undefined
  /** For the day lines: "Today", "Yesterday". */
  readonly now?: number
}

/**
 * The chat's entries: its messages as panels in the log's order and its changes as lines among
 * them by when each happened,
 * with a day line between days, then, while the group waits after an owner recovery, the line
 * that says so. Fold its letters with `letterSections`.
 */
export function groupChat(view: GroupView, options: GroupChatOptions): TranscriptEntry[] {
  const colours = memberColours(view)
  const now = options.now ?? Date.now()
  // Messages keep the log's order, which never trusts a clock; each change goes in before the
  // first message written after it.
  type Item = { at: number; event: GroupEvent } | { at: number; entry: LogEntry; index: number }
  const events = [...view.events]
  const items: Item[] = []
  view.log.entries.forEach((entry, index) => {
    while (events[0] !== undefined && events[0].at <= entry.at) {
      const event = events.shift() as GroupEvent
      items.push({ at: event.at, event })
    }
    items.push({ at: entry.at, entry, index })
  })
  for (const event of events) items.push({ at: event.at, event })
  const newestOwn = view.log.entries.findLastIndex((entry) => options.isMine(entry.author))
  const out: TranscriptEntry[] = []
  let before: number | undefined
  for (const item of items) {
    if (before === undefined || !sameDay(before, item.at)) {
      const id = 'event' in item ? item.event.id : item.entry.sig
      out.push({ kind: 'day', id: `day-${id}`, text: dayLabel(item.at, now) })
    }
    before = item.at
    if ('event' in item) {
      out.push({
        kind: 'system',
        id: `event-${item.event.id}`,
        text: eventText(view, item.event, options.self),
      })
      continue
    }
    out.push(message(view, item.entry, item.index === newestOwn, colours, options))
  }
  if (view.status === 'waiting' && view.review === undefined)
    out.push({
      kind: 'system',
      id: 'waiting',
      text: `Waiting for ${view.isOwner ? 'your' : `${view.ownerName}'s`} new device.`,
    })
  return out
}

function message(
  view: GroupView,
  entry: LogEntry,
  newest: boolean,
  colours: ReadonlyMap<PeerId, string>,
  options: GroupChatOptions,
): MessageEntry {
  const own = options.isMine(entry.author)
  const author = own ? undefined : authorOf(view, entry.author)
  const delivery = options.deliveryOf(entry)
  const way = own ? groupWay(view, delivery, colours) : undefined
  const mark =
    way?.mark !== undefined && showsMark(way.mark, newest) ? { mark: way.mark } : undefined
  return {
    kind: 'message',
    id: entry.sig,
    from: own ? options.selfName : (author?.name ?? 'Someone who left'),
    own,
    // Runs are kept by member, whichever of their devices wrote: their identity.
    author: author?.id ?? entry.author,
    text: entry.text,
    at: entry.at,
    time: clockTime(entry.at),
    when: fullTime(entry.at),
    ...(own ? {} : { accent: (author && colours.get(author.id)) ?? UNKNOWN_COLOUR }),
    ...(!own && delivery?.through !== undefined ? { letter: { through: delivery.through } } : {}),
    ...(mark ?? {}),
    ...(way?.note === undefined ? {} : { note: way.note }),
  }
}
