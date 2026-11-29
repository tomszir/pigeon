// A group's chat in #237's panels (#313): names and colours, one mark per message that opens who
// has it, the gaps named, one envelope for letters from several people, the group's changes as
// lines, who's typing, and the read-only look of a closed group.
import { emptyLog, type LogEntry } from '@pigeon/core'
import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { tango } from '../../../ui/icons/icons.ts'
import type { MessageEntry, SectionEntry } from '../../../ui/transcript/entries.ts'
import { clockTime } from '../live-conversation/clock-text.ts'
import { letterSections, readAtOpen } from '../live-conversation/panels.ts'
import { MUTED_FOREVER } from '../service/friends.ts'
import type { GroupDelivery } from '../service/group-letters.ts'
import type { GroupEvent, GroupMember, GroupView } from '../service/group-spaces.ts'
import type { Messenger } from '../service/messenger.ts'
import {
  deliveryText,
  eventText,
  groupChat,
  groupWay,
  MEMBER_COLOURS,
  memberColours,
  namesText,
  typingText,
} from './group-chat.ts'
import { GroupWindow, LeaveGroup, MuteGroup, RenameGroup } from './groups.tsx'

const NOON = Date.parse('2026-11-24T12:00:00Z')
const MINUTE = 60_000

const member = (id: string, name: string, over: Partial<GroupMember> = {}): GroupMember => ({
  id,
  name,
  owner: false,
  you: false,
  online: false,
  devices: [id],
  active: [id],
  ...over,
})

const entry = (author: string, text: string, at: number, seq = 1): LogEntry => ({
  author,
  seq,
  lamport: at,
  at,
  text,
  sig: `${author}-${seq}`,
})

const event = (over: Partial<GroupEvent> & Pick<GroupEvent, 'kind'>, at: number): GroupEvent =>
  ({ id: `${over.kind}-${at}`, at, by: 'o', ...over }) as GroupEvent

const made = event({ kind: 'open', name: 'Book Club' }, NOON - 60 * MINUTE)
const addRen = event({ kind: 'add', member: 'r', name: 'Ren', again: false }, NOON - 59 * MINUTE)
const addSam = event({ kind: 'add', member: 's', name: 'Sam', again: false }, NOON - 58 * MINUTE)

const group = (over: Partial<GroupView> = {}): GroupView => ({
  id: 'g',
  key: 'space:g',
  name: 'Book Club',
  owner: 'o',
  ownerName: 'Rook',
  status: 'open',
  members: [
    member('o', 'Rook', { owner: true, you: true }),
    member('r', 'Ren'),
    member('s', 'Sam'),
  ],
  live: true,
  isOwner: true,
  canWrite: true,
  canChat: true,
  gen: 0,
  log: emptyLog('space:g'),
  unread: 0,
  events: [made, addRen, addSam],
  added: ['r', 's'],
  past: [],
  ...over,
})

const empty: GroupDelivery = { has: [], mailed: [], notMailed: [], joinedAfter: [] }

const withLog = (entries: LogEntry[], over: Partial<GroupView> = {}) =>
  group({ log: { id: 'space:g', entries }, ...over })

const chatOf = (view: GroupView, deliveries = new Map<string, GroupDelivery>()) =>
  groupChat(view, {
    self: 'o',
    selfName: 'Rook',
    isMine: (author) => author === 'o',
    deliveryOf: (one) => deliveries.get(one.sig),
    now: NOON,
  })

const messagesOf = (entries: ReturnType<typeof chatOf>) =>
  entries.filter((one): one is MessageEntry => one.kind === 'message')

/** A Messenger with only what a group's window asks of it, as `self` (Rook unless said). */
function stub(initial: GroupView, deliveries = new Map<string, GroupDelivery>(), self = 'o') {
  const [view, setView] = createSignal(initial)
  const typingGroup = vi.fn()
  const messenger = {
    self,
    device: self,
    isMine: (author: string) => author === self,
    profile: () => ({ handle: self === 'o' ? 'Rook' : 'Ren' }),
    group: () => view(),
    groupDelivery: (_id: string, one: LogEntry) => deliveries.get(one.sig),
    friends: () => [],
    devices: () => [],
    isFirstDevice: () => true,
    avatarOf: () => new Promise(() => undefined),
    markGroupRead: vi.fn(),
    typingGroup,
    sendGroup: vi.fn(async () => undefined),
    leaveGroup: vi.fn(async () => ({ ok: true })),
    renameGroup: vi.fn(async () => ({ ok: true })),
    muteGroup: vi.fn(async () => undefined),
    removeGroupMember: vi.fn(async () => ({ ok: true })),
    addGroupMember: vi.fn(async () => ({ ok: true })),
    pinGroup: vi.fn(async () => ({ ok: true })),
    dismissGroupNotice: vi.fn(async () => undefined),
  } as unknown as Messenger
  return { messenger, setView, typingGroup }
}

describe("a group chat's words", () => {
  it('names one, two or more', () => {
    expect(namesText(['Ann'])).toBe('Ann')
    expect(namesText(['Ann', 'Ben'])).toBe('Ann and Ben')
    expect(namesText(['Ann', 'Ben', 'Sam'])).toBe('Ann, Ben and Sam')
  })

  it("says who's typing: one, two, three, and more", () => {
    const typing = (...names: string[]) =>
      typingText({
        members: names.map((name, i) => member(`m${i}`, name, { typing: true })),
      })
    expect(typing()).toBe('')
    expect(typing('Ren')).toBe('Ren is typing...')
    expect(typing('Ren', 'Sam')).toBe('Ren and Sam are typing...')
    expect(typing('Ren', 'Sam', 'Ann')).toBe('Ren, Sam and Ann are typing...')
    expect(typing('Ren', 'Sam', 'Ann', 'Ben', 'Cat')).toBe('Ren, Sam and 3 others are typing...')
    // You're never in it, and nor is anyone not typing.
    expect(typingText({ members: [member('o', 'Rook', { you: true }), member('r', 'Ren')] })).toBe(
      '',
    )
  })

  it('says who has a message, who it went to, who it is not mailed to yet, and who joined since', () => {
    const view = group()
    expect(deliveryText(view, { ...empty, sealing: true })).toBe('Sealing a letter...')
    expect(deliveryText(view, { ...empty, has: ['r', 's'] })).toBe('Everyone has it.')
    expect(deliveryText(view, { ...empty, has: ['r'], notMailed: ['s'] })).toBe(
      'Ren has it. Not mailed to Sam yet.',
    )
    expect(deliveryText(view, { ...empty, mailed: ['r', 's'] })).toBe('Mailed to Ren and Sam.')
    expect(deliveryText(view, { ...empty, has: ['r'], joinedAfter: ['s'] })).toBe(
      'Everyone has it. Written before Sam joined.',
    )
    // Sam joined after, but a sync in the rooms brought it all the same.
    expect(deliveryText(view, { ...empty, has: ['r', 's'], joinedAfter: ['s'] })).toBe(
      'Everyone has it.',
    )
  })
})

describe('member names and colours', () => {
  it('gives each member a colour of their own, the same however the members are listed', () => {
    const view = group()
    const colours = memberColours(view)
    expect(new Set(colours.values()).size).toBe(3)
    for (const colour of colours.values()) expect(colour).toMatch(/^var\(--pg-member-[0-7]\)$/)
    const shuffled = memberColours({ ...view, members: [...view.members].reverse() })
    expect([...shuffled.entries()].sort()).toEqual([...colours.entries()].sort())
  })

  it("keeps everyone's colour when someone joins or leaves", () => {
    const before = memberColours(group())
    const addAnn = event({ kind: 'add', member: 'a', name: 'Ann', again: false }, NOON)
    const joined = memberColours(
      group({
        members: [...group().members, member('a', 'Ann')],
        events: [made, addRen, addSam, addAnn],
        added: ['r', 's', 'a'],
      }),
    )
    for (const id of ['o', 'r', 's']) expect(joined.get(id)).toBe(before.get(id))
    expect(new Set(joined.values()).size).toBe(4)
    const left = memberColours(
      group({
        members: group().members.filter((one) => one.id !== 'r'),
        events: [made, addRen, addSam, event({ kind: 'leave', member: 'r', name: 'Ren' }, NOON)],
        past: [{ id: 'r', name: 'Ren', devices: ['r'] }],
      }),
    )
    expect(left.get('s')).toBe(before.get('s'))
    // Ren, gone, keeps theirs for what they wrote.
    expect(left.get('r')).toBe(before.get('r'))
  })

  it('takes colours in the order the chain adds people, whatever their clocks say', () => {
    // Sam's add was signed on a clock behind Ren's: the chain still adds Ren first.
    const early = event({ kind: 'add', member: 's', name: 'Sam', again: false }, NOON - 90 * MINUTE)
    const view = group({ events: [made, addRen, early], added: ['r', 's'] })
    expect(memberColours(view)).toEqual(memberColours(group()))
    expect(
      chatOf(view)
        .filter((one) => one.kind === 'system')
        .map((one) => ('text' in one ? one.text : '')),
    ).toEqual([`You made Book Club at ${clockTime(made.at)}.`, 'You added Ren.', 'You added Sam.'])
  })

  it('never repeats a colour among eight people', () => {
    const ids = Array.from({ length: MEMBER_COLOURS }, (_, i) => `member-${i}`)
    const colours = memberColours({
      owner: ids[0] ?? '',
      members: ids.map((id) => member(id, id)),
      added: ids.slice(1),
    })
    expect(new Set(colours.values()).size).toBe(MEMBER_COLOURS)
  })

  it("puts each member's name and colour on their panels, and none on yours", () => {
    const view = withLog([
      entry('r', 'hi all', NOON),
      entry('s', 'hey', NOON + MINUTE),
      entry('o', 'welcome', NOON + 2 * MINUTE),
    ])
    const colours = memberColours(view)
    const [ren, sam, rook] = messagesOf(chatOf(view))
    expect([ren?.from, ren?.accent]).toEqual(['Ren', colours.get('r')])
    expect([sam?.from, sam?.accent]).toEqual(['Sam', colours.get('s')])
    expect(rook?.own).toBe(true)
    expect(rook?.accent).toBeUndefined()
  })

  it('keeps the name and colour of someone who left, on each of their devices', () => {
    const view = withLog([entry('x', 'bye', NOON), entry('x-phone', 'really', NOON + MINUTE)], {
      added: ['r', 's', 'x'],
      past: [{ id: 'x', name: 'Xan', devices: ['x', 'x-phone'] }],
    })
    const [laptop, phone] = messagesOf(chatOf(view))
    expect([laptop?.from, laptop?.accent]).toEqual(['Xan', memberColours(view).get('x')])
    // One run: both are Xan's.
    expect([phone?.from, phone?.author]).toEqual(['Xan', 'x'])
    // A device the group never knew is named as such, in a quiet grey.
    const [stranger] = messagesOf(chatOf(withLog([entry('y', 'hm', NOON)])))
    expect([stranger?.from, stranger?.accent]).toEqual(['Someone who left', 'var(--pg-text-muted)'])
  })
})

describe('one mark per message of yours, and the gaps named', () => {
  it('marks a message received by everyone, by some, mailed, or not mailed to someone yet', () => {
    const view = group()
    expect(groupWay(view, undefined)).toBeUndefined()
    expect(groupWay(view, { ...empty, sealing: true })?.mark?.state).toBe('sealing')
    const all = groupWay(view, { ...empty, has: ['r', 's'] })
    expect([all?.mark?.state, all?.mark?.text, all?.note]).toEqual([
      'received',
      'Received by everyone',
      undefined,
    ])
    const some = groupWay(view, { ...empty, has: ['r'], mailed: ['s'] })
    expect([some?.mark?.state, some?.mark?.text]).toEqual(['mailed', 'Received by 1 of 2'])
    expect(some?.mark?.people).toEqual([
      { name: 'Ren', text: 'has it', accent: memberColours(view).get('r') },
      { name: 'Sam', text: 'mailed, not received yet', accent: memberColours(view).get('s') },
    ])
    const gap = groupWay(view, { ...empty, has: ['r'], notMailed: ['s'] })
    expect([gap?.mark?.state, gap?.mark?.text]).toEqual(['failed', 'Not mailed to Sam yet'])
    expect(gap?.note).toEqual({ text: 'Not mailed to Sam yet.', bad: false })
  })

  it('lists a member added after a message in its mark, with no line under every older one', () => {
    const view = group()
    const way = groupWay(view, { ...empty, has: ['r'], joinedAfter: ['s'] })
    expect(way?.mark?.state).toBe('received')
    expect(way?.mark?.people?.find((one) => one.name === 'Sam')?.text).toBe(
      'joined after it was written',
    )
    expect(way?.mark?.detail).toBe('Everyone has it. Written before Sam joined.')
    expect(way?.note).toBeUndefined()
    // A sync in the rooms brought it to Sam anyway: Sam has it.
    const synced = groupWay(view, { ...empty, has: ['r', 's'], joinedAfter: ['s'] })
    expect(synced?.mark?.people?.find((one) => one.name === 'Sam')?.text).toBe('has it')
    expect(synced?.mark?.detail).toBe('Everyone has it.')
    expect(synced?.note).toBeUndefined()
  })

  it('settles: only the newest of yours and any not yet with everyone keep their mark', () => {
    const view = withLog([
      entry('o', 'one', NOON, 1),
      entry('o', 'two', NOON + MINUTE, 2),
      entry('o', 'three', NOON + 2 * MINUTE, 3),
    ])
    const everyone = { ...empty, has: ['r', 's'] }
    const marks = messagesOf(
      chatOf(
        view,
        new Map([
          ['o-1', everyone],
          ['o-2', { ...empty, has: ['r'], mailed: ['s'] }],
          ['o-3', everyone],
        ]),
      ),
    ).map((one) => one.mark?.state)
    expect(marks).toEqual([undefined, 'mailed', 'received'])
  })

  it('opens the list of who has it from the mark, and names the gap under the panel', () => {
    const view = withLog([entry('o', 'Chapter one by Friday', NOON)])
    const deliveries = new Map([['o-1', { ...empty, has: ['r'], notMailed: ['s'] }]])
    const { messenger } = stub(view, deliveries)
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    const chat = screen.getByRole('region', { name: 'Chat in Book Club' })
    expect(within(chat).getByText('Not mailed to Sam yet.')).toBeTruthy()
    const mark = within(chat).getByRole('button', { name: 'Not mailed to Sam yet: who has it' })
    expect(mark.getAttribute('aria-expanded')).toBe('false')
    expect(within(chat).queryByRole('list', { name: 'Who has it' })).toBeNull()
    fireEvent.click(mark)
    expect(mark.getAttribute('aria-expanded')).toBe('true')
    const list = within(chat).getByRole('list', { name: 'Who has it' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((one) => one.textContent),
    ).toEqual(['Ren has it', 'Sam not mailed yet'])
    fireEvent.keyDown(mark, { key: 'Escape' })
    expect(mark.getAttribute('aria-expanded')).toBe('false')
  })
})

describe('letters that came while you were away', () => {
  const letter = { ...empty, through: 'Dovecote' }

  it('folds unread letters from several people into one envelope that names them all', () => {
    const view = withLog(
      [
        entry('o', 'see you all', NOON - 5 * MINUTE),
        entry('r', 'one', NOON, 1),
        entry('s', 'two', NOON + MINUTE, 1),
        entry('r', 'three', NOON + 2 * MINUTE, 2),
      ],
      { unread: 3 },
    )
    const deliveries = new Map([
      ['r-1', letter],
      ['s-1', letter],
      ['r-2', letter],
    ])
    const folded = letterSections(
      chatOf(view, deliveries),
      readAtOpen(view, (author) => author === 'o'),
    )
    const sections = folded.filter((one): one is SectionEntry => one.kind === 'section')
    expect(sections).toHaveLength(1)
    expect(sections[0]?.title).toBe('Ren and Sam left 3 messages while you were away')
    expect(sections[0]?.label).toBe('3 messages by letter, through Dovecote')
    expect(sections[0]?.author).toBeUndefined()
    expect(sections[0]?.entries.map((one) => one.text)).toEqual(['one', 'two', 'three'])
  })

  it('draws the envelope in the window, and keeps it when one person left them all', () => {
    const view = withLog([entry('r', 'one', NOON, 1), entry('s', 'two', NOON + MINUTE, 1)], {
      unread: 2,
    })
    const { messenger } = stub(
      view,
      new Map([
        ['r-1', letter],
        ['s-1', letter],
      ]),
    )
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    expect(
      screen.getByRole('button', {
        name: 'Open the letter from Ren and Sam, 2 messages by letter, through Dovecote',
      }),
    ).toBeTruthy()
    const alone = letterSections(
      chatOf(withLog([entry('r', 'one', NOON)], { unread: 1 }), new Map([['r-1', letter]])),
      new Set(),
    ).find((one): one is SectionEntry => one.kind === 'section')
    expect([alone?.title, alone?.author]).toEqual(['Ren left 1 message while you were away', 'r'])
  })

  it('names each sender once by who they are, two of one name twice', () => {
    const view = withLog(
      [
        entry('r', 'one', NOON, 1),
        entry('r2', 'two', NOON + MINUTE, 1),
        entry('r', 'three', NOON + 2 * MINUTE, 2),
      ],
      {
        unread: 3,
        members: [
          member('o', 'Rook', { owner: true, you: true }),
          member('r', 'Ren'),
          member('r2', 'Ren'),
        ],
        added: ['r', 'r2'],
      },
    )
    const folded = letterSections(
      chatOf(
        view,
        new Map([
          ['r-1', letter],
          ['r2-1', letter],
          ['r-2', letter],
        ]),
      ),
      new Set(),
    ).find((one): one is SectionEntry => one.kind === 'section')
    expect(folded?.title).toBe('Ren and Ren left 3 messages while you were away')
  })

  it('shows letters read before the window opened as plain panels', () => {
    const view = withLog([entry('r', 'one', NOON)], { unread: 0 })
    const folded = letterSections(
      chatOf(view, new Map([['r-1', letter]])),
      readAtOpen(view, (author) => author === 'o'),
    )
    expect(folded.some((one) => one.kind === 'section')).toBe(false)
  })
})

describe("the group's changes as lines", () => {
  it('says who made it, joined, left, was removed, added again, renamed and closed it', () => {
    const view = group()
    const say = (one: Partial<GroupEvent> & Pick<GroupEvent, 'kind'>, self = 'o') =>
      eventText(view, event(one, NOON), self)
    expect(say({ kind: 'open', name: 'Book Club' })).toBe(
      `You made Book Club at ${clockTime(NOON)}.`,
    )
    expect(say({ kind: 'open', name: 'Book Club' }, 'r')).toBe(
      `Rook made Book Club at ${clockTime(NOON)}.`,
    )
    expect(say({ kind: 'add', member: 's', name: 'Sam', again: false })).toBe('You added Sam.')
    expect(say({ kind: 'add', member: 'r', name: 'Ren', again: false }, 'r')).toBe(
      'Rook added you.',
    )
    expect(say({ kind: 'add', member: 's', name: 'Sam', again: true }, 'r')).toBe(
      'Rook added Sam again.',
    )
    expect(say({ kind: 'leave', member: 'r', name: 'Ren', by: 'r' })).toBe('Ren left the group.')
    expect(say({ kind: 'leave', member: 'r', name: 'Ren', by: 'r' }, 'r')).toBe(
      'You left the group.',
    )
    expect(say({ kind: 'remove', member: 's', name: 'Sam' }, 'r')).toBe('Rook removed Sam.')
    expect(say({ kind: 'name', name: 'Readers' }, 'r')).toBe('Rook renamed the group Readers.')
    expect(say({ kind: 'close' }, 'r')).toBe('Rook closed the group. Its chat stays here to read.')
    expect(say({ kind: 'pin' }, 'r')).toBe('Rook opened the group again on a new device.')
  })

  it('puts each change among the messages by when it happened, the messages in log order', () => {
    const view = withLog(
      [entry('r', 'hi', NOON - 30 * MINUTE), entry('s', 'bye', NOON + 10 * MINUTE)],
      {
        events: [
          made,
          addRen,
          addSam,
          event({ kind: 'leave', member: 's', name: 'Sam', by: 's' }, NOON + 20 * MINUTE),
          event({ kind: 'add', member: 's', name: 'Sam', again: true }, NOON + 30 * MINUTE),
        ],
      },
    )
    expect(
      chatOf(view)
        .filter((one) => one.kind !== 'day')
        .map((one) => ('text' in one ? one.text : '')),
    ).toEqual([
      `You made Book Club at ${clockTime(made.at)}.`,
      'You added Ren.',
      'You added Sam.',
      'hi',
      'bye',
      'Sam left the group.',
      'You added Sam again.',
    ])
  })

  it("says the group waits for its owner's new device, and draws no change it can't trust", () => {
    // The chain held while it waits may be one the new device never pins: none of it is drawn.
    const unpinned = event({ kind: 'add', member: 'm', name: 'Mallory', again: false }, NOON)
    const waiting = group({
      status: 'waiting',
      isOwner: false,
      canWrite: false,
      canChat: false,
      events: [made, addRen, addSam, unpinned],
    })
    expect(chatOf(waiting).filter((one) => one.kind === 'system')).toEqual([
      { kind: 'system', id: 'waiting', text: "Waiting for Rook's new device." },
    ])
  })

  it('tells someone added to a group that was going what letters never bring them', () => {
    const view = withLog([entry('o', 'Chapter one by Friday', NOON - 30 * MINUTE)], {
      ownerName: 'Rook',
      isOwner: false,
      canWrite: false,
      members: [
        member('o', 'Rook', { owner: true }),
        member('r', 'Ren', { you: true }),
        member('s', 'Sam'),
      ],
      events: [made, addSam, event({ kind: 'add', member: 'r', name: 'Ren', again: false }, NOON)],
      added: ['s', 'r'],
    })
    const { messenger } = stub(view, new Map(), 'r')
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    const chat = screen.getByRole('region', { name: 'Chat in Book Club' })
    expect(
      within(chat).getByText("Rook added you. Earlier messages aren't mailed to you."),
    ).toBeTruthy()
    // Added again: what was written while they were out.
    const back = eventText(
      view,
      event({ kind: 'add', member: 'r', name: 'Ren', again: true }, NOON),
      'r',
      true,
    )
    expect(back).toBe(
      "Rook added you again. Messages from while you were out aren't mailed to you.",
    )
  })

  it('says nothing of a gap to someone the group was made with', () => {
    // New Group signs the open and its adds together.
    const withRen = event({ kind: 'add', member: 'r', name: 'Ren', again: false }, made.at + 1000)
    const view = group({
      events: [made, withRen],
      isOwner: false,
      members: [
        member('o', 'Rook', { owner: true }),
        member('r', 'Ren', { you: true }),
        member('s', 'Sam'),
      ],
    })
    const lines = groupChat(view, {
      self: 'r',
      selfName: 'Ren',
      isMine: (author) => author === 'r',
      deliveryOf: () => undefined,
      now: NOON,
    }).map((one) => ('text' in one ? one.text : ''))
    expect(lines).toContain('Rook added you.')
  })

  it("keeps the owner's check after a recovery, with no waiting line in its place", () => {
    const view = group({
      status: 'waiting',
      canChat: false,
      review: [{ id: 's', name: 'Sam', at: NOON }],
      reviewHead: 'head',
    })
    expect(chatOf(view).some((one) => one.id === 'waiting')).toBe(false)
    const { messenger } = stub(view)
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    expect(screen.getByRole('checkbox', { name: /Sam, added/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open the group' }))
    expect(messenger.pinGroup).toHaveBeenCalledWith('g', [], 'head')
  })

  it('draws the lines in the window', () => {
    const { messenger } = stub(group())
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    const chat = screen.getByRole('region', { name: 'Chat in Book Club' })
    expect(within(chat).getByText('You added Ren.')).toBeTruthy()
    expect(within(chat).getByText('You added Sam.')).toBeTruthy()
  })
})

describe('why nothing can be written', () => {
  const said = (view: GroupView) => {
    const { messenger } = stub(view)
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    return screen.getAllByRole('status').map((one) => one.textContent ?? '')
  }

  it('tells the owner checking a recovery to check, not to wait for their own new device', () => {
    const text = said(
      group({
        status: 'waiting',
        canChat: false,
        review: [{ id: 's', name: 'Sam', at: NOON }],
        reviewHead: 'head',
      }),
    )
    expect(text.some((one) => one.includes('Waiting for your new device'))).toBe(false)
    expect(text.some((one) => one.includes('Check everyone in it above'))).toBe(true)
  })

  it("tells someone who left a waiting group they're out, not that they'll write again", () => {
    const text = said(
      group({
        status: 'waiting',
        isOwner: false,
        live: false,
        canChat: false,
        members: [member('o', 'Rook', { owner: true }), member('s', 'Sam')],
      }),
    )
    expect(text).toContain("You're no longer in this group. Its chat stays here to read.")
    expect(text.some((one) => one.includes('You can write again'))).toBe(false)
  })

  it('draws an ampersand in a group name as itself, not as an access key', () => {
    const { messenger } = stub(group({ name: 'Rock & Roll' }))
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    expect(screen.getByRole('textbox', { name: 'Message to Rock & Roll' })).toBeTruthy()
  })
})

describe('typing and a closed group', () => {
  it("shows who's typing as a panel at the end of the chat, and tells the others you are", () => {
    const { messenger, setView, typingGroup } = stub(group())
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    const chat = screen.getByRole('region', { name: 'Chat in Book Club' })
    expect(within(chat).queryByText(/typing/)).toBeNull()
    setView(
      group({
        members: [
          member('o', 'Rook', { owner: true, you: true }),
          member('r', 'Ren', { typing: true }),
          member('s', 'Sam', { typing: true }),
        ],
      }),
    )
    expect(within(chat).getByText('Ren and Sam are typing...')).toBeTruthy()
    fireEvent.input(screen.getByRole('textbox', { name: 'Message to Book Club' }), {
      target: { value: 'hello' },
    })
    expect(typingGroup).toHaveBeenCalledWith('g', true)
  })

  it('reads as read-only once closed: the compose box gives way to a line saying so', () => {
    const closed = withLog([entry('r', 'last words', NOON)], {
      status: 'closed',
      canChat: false,
      events: [made, addRen, addSam, event({ kind: 'close' }, NOON + MINUTE)],
    })
    const { messenger } = stub(closed)
    render(() => <GroupWindow messenger={messenger} id="g" onClose={() => undefined} />)
    expect(screen.queryByRole('textbox', { name: 'Message to Book Club' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
    expect(
      screen.getByText(
        'This group is closed. Its chat stays here to read, and nobody can write in it.',
      ),
    ).toBeTruthy()
    const chat = screen.getByRole('region', { name: 'Chat in Book Club' })
    expect(within(chat).getByText('last words')).toBeTruthy()
    expect(
      within(chat).getByText('You closed the group. Its chat stays here to read.'),
    ).toBeTruthy()
  })
})

describe("a group's window, laid out as a friend's conversation", () => {
  const open = (view: GroupView, self = 'o') => {
    const world = stub(view, new Map(), self)
    const calls = { close: vi.fn(), about: vi.fn(), rename: vi.fn(), mute: vi.fn(), leave: vi.fn() }
    render(() => (
      <GroupWindow
        messenger={world.messenger}
        id="g"
        onClose={calls.close}
        onAbout={calls.about}
        onRename={calls.rename}
        onMute={calls.mute}
        onLeave={calls.leave}
        now={() => NOON}
      />
    ))
    return { ...world, ...calls }
  }
  const pick = (menu: string, item: string) => {
    fireEvent.click(screen.getByRole('menuitem', { name: menu }))
    fireEvent.click(screen.getByRole('menuitem', { name: item }))
  }
  const asMember = (over: Partial<GroupView> = {}) =>
    group({
      isOwner: false,
      canWrite: false,
      members: [
        member('o', 'Rook', { owner: true }),
        member('r', 'Ren', { you: true }),
        member('s', 'Sam'),
      ],
      ...over,
    })

  it('heads it "To:" the group, with its icon framed and lit while anyone else is online', () => {
    const { setView } = open(group())
    const to = screen.getByText('Book Club', { selector: 'strong' }).parentElement
    expect(to?.textContent).toBe('To: Book Club (3 members)')
    expect(screen.getByText('offline')).toBeTruthy()
    const icon = document.querySelector(`img[src="${tango('network-workgroup', 32)}"]`)
    expect(icon?.parentElement?.querySelector('[aria-hidden="true"]')).not.toBeNull()
    expect(screen.getByText("Messages wait at members' Lighthouses as letters.")).toBeTruthy()
    setView(
      group({
        members: [
          member('o', 'Rook', { owner: true, you: true, online: true }),
          member('r', 'Ren', { online: true }),
          member('s', 'Sam'),
        ],
      }),
    )
    expect(screen.getByText('1 online, encrypted')).toBeTruthy()
    expect(
      screen.getByText("Messages go straight to who's here and wait as letters for the rest."),
    ).toBeTruthy()
  })

  it("says it waits for the owner's new device, and where changes are made", () => {
    open(
      group({
        status: 'waiting',
        canChat: false,
        canWrite: false,
        writerDevice: 'Laptop',
      }),
    )
    expect(screen.getByText("waiting for owner's new device")).toBeTruthy()
    expect(screen.getByText(/from Laptop, the device that made your list/)).toBeTruthy()
  })

  it('keeps who is in it in a drawer, closed until Members opens it', () => {
    const { messenger } = open(group())
    expect(screen.queryByRole('list', { name: 'Members' })).toBeNull()
    const members = screen.getByRole('button', { name: 'Members' })
    fireEvent.click(members)
    expect(members.getAttribute('aria-pressed')).toBe('true')
    const list = screen.getByRole('list', { name: 'Members' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    fireEvent.click(within(list).getAllByRole('button', { name: 'Remove' })[0] as HTMLElement)
    expect(messenger.removeGroupMember).toHaveBeenCalledWith('g', 'r')
    fireEvent.click(members)
    expect(screen.queryByRole('list', { name: 'Members' })).toBeNull()
    // Actions, Members... does the same.
    pick('Actions', 'Members...')
    expect(screen.getByRole('list', { name: 'Members' })).toBeTruthy()
  })

  it('opens the drawer on its friend picker from Invite, only where the list is written', async () => {
    open(group())
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    expect(screen.getByRole('list', { name: 'Members' })).toBeTruthy()
    const add = screen.getByRole('combobox', { name: 'Add:' })
    await Promise.resolve()
    expect(document.activeElement).toBe(add)
  })

  it('offers no Invite, Add or Rename to a member who can only read the list', () => {
    open(asMember())
    expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Add Friend...' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Rename Group...' })).toBeNull()
  })

  it('composes with only the message box and Send: no Leave or Close beside it', () => {
    open(group())
    const send = screen.getByRole('button', { name: 'Send' })
    const compose = send.parentElement?.parentElement as HTMLElement
    expect(within(compose).getAllByRole('button')).toEqual([send])
    expect(within(compose).getByRole('textbox', { name: 'Message to Book Club' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /leave|close group/i })).toBeNull()
  })

  it('leaves or closes only from Actions, through a window that asks first', () => {
    const owner = open(group())
    pick('Actions', 'Close Group...')
    expect(owner.leave).toHaveBeenCalledOnce()
    expect(owner.messenger.leaveGroup).not.toHaveBeenCalled()
  })

  it('offers a member Leave Group..., which asks first too', () => {
    const them = open(asMember())
    pick('Actions', 'Leave Group...')
    expect(them.leave).toHaveBeenCalledOnce()
    expect(them.messenger.leaveGroup).not.toHaveBeenCalled()
  })

  it('has no Leave or Close for a closed group', () => {
    open(group({ status: 'closed', canChat: false }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Close Group...' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Leave Group...' })).toBeNull()
  })

  it('renames and mutes through their windows, unmutes at once, and has File and Help', () => {
    const first = open(group())
    pick('Actions', 'Rename Group...')
    expect(first.rename).toHaveBeenCalledOnce()
    pick('Actions', 'Mute...')
    expect(first.mute).toHaveBeenCalledOnce()
    first.setView(group({ mutedUntil: MUTED_FOREVER }))
    pick('Actions', 'Unmute')
    expect(first.messenger.muteGroup).toHaveBeenCalledWith('g', undefined)
    pick('File', 'Close')
    expect(first.close).toHaveBeenCalledOnce()
    pick('Help', 'About Pigeon')
    expect(first.about).toHaveBeenCalledOnce()
  })

  it('clears your draft from Edit, and tells the others you stopped', () => {
    const { typingGroup } = open(group())
    const box = screen.getByRole('textbox', { name: 'Message to Book Club' }) as HTMLTextAreaElement
    fireEvent.input(box, { target: { value: 'hello' } })
    pick('Edit', 'Clear my draft')
    expect(box.value).toBe('')
    expect(typingGroup).toHaveBeenLastCalledWith('g', false)
  })
})

describe("a group's small windows", () => {
  it('asks before a member leaves, and leaves only on Leave Group', async () => {
    const { messenger } = stub(
      group({ isOwner: false, members: [member('o', 'Rook', { owner: true })] }),
    )
    const onClose = vi.fn()
    render(() => <LeaveGroup messenger={messenger} id="g" onClose={onClose} />)
    expect(screen.getByText(/only Rook can add you again/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(messenger.leaveGroup).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Leave Group' }))
    expect(messenger.leaveGroup).toHaveBeenCalledWith('g')
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2))
  })

  it("asks before the owner closes it for everyone, and says why it didn't", async () => {
    const { messenger } = stub(group())
    vi.mocked(messenger.leaveGroup).mockResolvedValue({ ok: false, error: 'not-writer' })
    const onClose = vi.fn()
    render(() => <LeaveGroup messenger={messenger} id="g" onClose={onClose} />)
    expect(screen.getByText(/for everyone in it/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close Group' }))
    expect(await screen.findByText('Only the device that made your list can do that.')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('mutes for the time picked, as Mute Friend does', async () => {
    const { messenger } = stub(group())
    const onClose = vi.fn()
    render(() => <MuteGroup messenger={messenger} id="g" onClose={onClose} now={() => NOON} />)
    fireEvent.click(screen.getByRole('radio', { name: 'For 8 hours' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }))
    expect(messenger.muteGroup).toHaveBeenCalledWith('g', NOON + 8 * 60 * MINUTE)
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it('renames it for everyone', async () => {
    const { messenger } = stub(group())
    const onClose = vi.fn()
    render(() => <RenameGroup messenger={messenger} id="g" onClose={onClose} />)
    const field = screen.getByRole('textbox') as HTMLInputElement
    expect(field.value).toBe('Book Club')
    fireEvent.input(field, { target: { value: 'Readers' } })
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(messenger.renameGroup).toHaveBeenCalledWith('g', 'Readers')
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })
})
