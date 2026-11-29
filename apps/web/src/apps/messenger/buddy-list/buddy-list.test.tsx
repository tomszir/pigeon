import { emptyLog } from '@pigeon/core'
import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { ContactList } from '../../../ui/contact-list/contact-list.tsx'
import { tango } from '../../../ui/icons/icons.ts'
import type { GroupView } from '../service/group-spaces.ts'
import type { FriendView, Messenger } from '../service/messenger.ts'
import { BuddyList, friendGroups, groupRow } from './buddy-list.tsx'

const friend = (over: Partial<FriendView>): FriendView => ({
  id: 'x',
  handle: 'X',
  addedAt: 0,
  fingerprint: '0'.repeat(16),
  online: false,
  presence: { status: 'online', message: '' },
  typing: false,
  log: emptyLog('pair:x'),
  unread: 0,
  notes: [],
  devices: 1,
  seesThisDevice: true,
  ...over,
  name: over.name ?? over.handle ?? 'X',
})

it('groups friends by online, marks away and busy, and counts unread as a badge', () => {
  const groups = friendGroups([
    friend({ id: 'a', handle: 'Mika', online: true }),
    friend({ id: 'b', handle: 'Ola', online: true, presence: { status: 'busy', message: '' } }),
    friend({ id: 'c', handle: 'Jo', unread: 2, presence: { status: 'away', message: '' } }),
  ])
  expect(groups).toEqual([
    {
      id: 'online',
      label: 'Online',
      contacts: [
        { id: 'a', name: 'Mika', presence: 'online' },
        { id: 'b', name: 'Ola', presence: 'away', note: '(Busy)' },
      ],
    },
    {
      id: 'offline',
      label: 'Offline',
      contacts: [{ id: 'c', name: 'Jo', presence: 'offline', unread: 2 }],
    },
  ])
  expect(friendGroups([])).toEqual([])
})

const NOW = new Date(2026, 10, 25, 21, 30).getTime()
const entry = (author: string, text: string, at: number) => ({
  author,
  seq: 1,
  lamport: 1,
  at,
  text,
  sig: 'sig',
})

it('shows the last message, yours as "You:", and typing over it', () => {
  const log = (author: string, text: string, at = NOW - 60_000) => ({
    ...emptyLog('pair:x'),
    entries: [entry(author, text, at)],
  })
  const context = { isMine: (author: string) => author === 'me', now: NOW }
  const [group] = friendGroups(
    [
      friend({
        id: 'a',
        handle: 'Mika',
        online: true,
        unread: 3,
        log: log('mika', 'payback\nmore'),
      }),
      friend({ id: 'b', handle: 'Ren', online: true, typing: true, log: log('ren', 'hi') }),
      friend({
        id: 'c',
        handle: 'Ola',
        online: true,
        log: log('me', 'ok, talk later', NOW - 2 * 86_400_000),
      }),
    ],
    () => false,
    new Map(),
    context,
  )
  expect(group?.contacts.map((row) => [row.name, row.preview, row.time, row.unread])).toEqual([
    ['Mika', { text: 'payback', kind: 'unread' }, '21:29', 3],
    ['Ren', { text: 'typing...', kind: 'typing' }, '21:29', undefined],
    ['Ola', { text: 'You: ok, talk later' }, 'Mon', undefined],
  ])
})

it('lists people you asked, until they add you, after your friends', () => {
  const ask = {
    secret: 'a'.repeat(26),
    identity: 'k',
    name: 'Kestrel',
    fingerprint: '',
    keys: [],
    lighthouses: [],
    reply: 'b'.repeat(26),
    expires: NOW,
    maker: 'k',
    at: NOW,
    state: 'waiting' as const,
  }
  const groups = friendGroups([], () => false, new Map(), {}, [ask, { ...ask, state: 'declined' }])
  expect(groups).toEqual([
    {
      id: 'asked',
      label: 'Asked, not added yet',
      contacts: [
        {
          id: `ask:${ask.secret}`,
          name: 'Kestrel',
          presence: 'offline',
          pending: true,
          preview: { text: 'You asked to be friends' },
        },
      ],
    },
  ])
})

/** Only what the buddy list reads of a named Pigeon with no friends. */
function named() {
  const [profile, setProfile] = createSignal({
    handle: 'Rook',
    status: 'online' as const,
    message: '',
  })
  const [look, setLook] = createSignal<{
    at: number | undefined
    state: 'idle' | 'waiting' | 'checking'
  }>({ at: undefined, state: 'idle' })
  const checkNow = vi.fn(() => 0)
  const setProfileSpy = vi.fn(async (next: ReturnType<typeof profile>) => setProfile(next))
  const messenger = {
    self: 'rook',
    profile,
    setProfile: setProfileSpy,
    friends: () => [],
    sentAsks: () => [],
    groups: () => [],
    inviteLinks: () => [],
    inviteLinksElsewhere: () => [],
    decisionOn: () => undefined,
    settings: () => ({ relayOnly: false }),
    deviceStatus: () => 'active',
    onlineCount: () => 0,
    muted: () => false,
    isMine: () => false,
    avatarOf: async () => undefined,
    isFirstDevice: () => false,
    waitingForList: () => false,
    recoveryKey: () => undefined,
    nextEpoch: () => 0,
    canJoin: () => false,
    mailLook: look,
    checkNow,
  } as unknown as Messenger
  return { messenger, setProfile: setProfileSpy, setLook, checkNow }
}

it('saves a new name and personal message from File, Change my name', async () => {
  const { messenger, setProfile } = named()
  render(() => (
    <BuddyList
      messenger={messenger}
      onOpenConversation={() => undefined}
      onAddFriend={() => undefined}
      onAbout={() => undefined}
      onClose={() => undefined}
    />
  ))
  fireEvent.click(screen.getByRole('menuitem', { name: 'File' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Change my name...' }))
  // The labels' access keys split their text, so the fields are found by order.
  const fields = screen.getAllByRole('textbox')
  fireEvent.input(fields[0] as HTMLElement, {
    target: { value: 'Rook II' },
  })
  fireEvent.input(fields[1] as HTMLElement, {
    target: { value: 'on the roof' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'OK' }))
  // The form closes at once, and the new name is saved, not lost to the form going away.
  expect(screen.queryByRole('form', { name: /^Your/ })).toBeNull()
  expect(setProfile).toHaveBeenCalledWith({
    handle: 'Rook II',
    status: 'online',
    message: 'on the roof',
  })
  expect(await screen.findByText('Rook II')).toBeTruthy()
  expect(screen.getByText('on the roof')).toBeTruthy()
})

describe('looking for mail', () => {
  const show = () => {
    const world = named()
    render(() => (
      <BuddyList
        messenger={world.messenger}
        onOpenConversation={() => undefined}
        onAddFriend={() => undefined}
        onAbout={() => undefined}
        onClose={() => undefined}
      />
    ))
    return world
  }

  it('says when it last looked, and Check Now looks', () => {
    const { checkNow, setLook } = show()
    expect(screen.getByText('Not looked for mail yet')).toBeTruthy()
    setLook({ at: new Date(2026, 10, 24, 18, 38).getTime(), state: 'idle' })
    expect(screen.getByText('Looked for mail at 6:38 PM')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Check Now' }))
    expect(checkNow).toHaveBeenCalledOnce()
  })

  it('shows a look under way or waiting, and offers no second one', () => {
    const { setLook } = show()
    setLook({ at: undefined, state: 'waiting' })
    expect(screen.getByText('Looking for mail in a moment...')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Check Now' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    setLook({ at: undefined, state: 'checking' })
    expect(screen.getByText('Looking for mail...')).toBeTruthy()
  })

  it('offers Check for Mail Now in the Actions menu', () => {
    const { checkNow } = show()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Check for Mail Now' }))
    expect(checkNow).toHaveBeenCalledOnce()
  })
})

const group = (over: Partial<GroupView>): GroupView => ({
  id: 'g',
  key: 'space:g',
  name: 'Book Club',
  owner: 'o',
  ownerName: 'Rook',
  status: 'open',
  members: [
    { id: 'o', name: 'Rook', owner: true, you: false, online: true, devices: ['o'], active: ['o'] },
    { id: 'm', name: 'Mika', owner: false, you: true, online: true, devices: ['m'], active: ['m'] },
  ],
  live: true,
  isOwner: false,
  canWrite: false,
  gen: 0,
  log: emptyLog('space:g'),
  unread: 0,
  canChat: true,
  events: [],
  added: [],
  past: [],
  ...over,
})

it('lists groups apart, by their `space:` key, saying who added you and when one waits', () => {
  expect(groupRow(group({ addedBy: 'Rook' }))).toEqual({
    id: 'space:g',
    name: 'Book Club',
    presence: 'online',
    icon: tango('network-workgroup', 22),
    note: '(new)',
    preview: { text: '2 members' },
  })
  expect(groupRow(group({ status: 'waiting', members: [] })).note).toBe('(waiting)')
  const groups = friendGroups([], () => false, new Map(), {}, [], [group({})])
  expect(groups.map((one) => one.id)).toEqual(['groups'])
})

it("says who's typing in a group in place of its last message, and when it's muted", () => {
  const typing = group({
    members: [
      {
        id: 'o',
        name: 'Rook',
        owner: true,
        you: false,
        online: true,
        devices: ['o'],
        active: ['o'],
      },
      {
        id: 'm',
        name: 'Mika',
        owner: false,
        you: true,
        online: true,
        devices: ['m'],
        active: ['m'],
      },
      {
        id: 'r',
        name: 'Ren',
        owner: false,
        you: false,
        online: true,
        devices: ['r'],
        active: ['r'],
        typing: true,
      },
    ],
    log: {
      id: 'space:g',
      entries: [{ author: 'o', seq: 1, lamport: 1, at: 1, text: 'hi', sig: 's' }],
    },
  })
  expect(groupRow(typing).preview).toEqual({ text: 'Ren is typing...', kind: 'typing' })
  expect(groupRow(group({}), {}, true).note).toBe('(muted)')
  const muted = friendGroups(
    [],
    () => false,
    new Map(),
    {},
    [],
    [group({})],
    () => true,
  )
  expect(muted[0]?.contacts[0]?.note).toBe('(muted)')
})

it("draws a group's icon in the frame a friend's bird has, with its dot", () => {
  render(() => (
    <ContactList
      label="Friends"
      groups={[{ id: 'groups', label: 'Groups', contacts: [groupRow(group({}))] }]}
      pictures
    />
  ))
  const row = screen.getByRole('button', { name: /Book Club/ })
  const icon = row.querySelector(`img[src="${tango('network-workgroup', 22)}"]`)
  expect(icon).not.toBeNull()
  // Inside the 2003 frame, with the online dot beside it.
  expect(icon?.parentElement?.querySelector('[aria-hidden="true"]')).not.toBeNull()
})

it("opens a group's own menu on a right-click of its row", () => {
  const { messenger } = named()
  const withGroup = { ...messenger, groups: () => [group({})] } as unknown as Messenger
  const menuFor = vi.fn((id: string) =>
    id === 'space:g' ? [{ label: '&Open Group', onSelect: () => undefined }] : [],
  )
  render(() => (
    <BuddyList
      messenger={withGroup}
      onOpenConversation={() => undefined}
      onAddFriend={() => undefined}
      menuFor={menuFor}
      onAbout={() => undefined}
      onClose={() => undefined}
    />
  ))
  fireEvent.contextMenu(screen.getByRole('button', { name: /Book Club/ }))
  expect(menuFor).toHaveBeenCalledWith('space:g')
  expect(screen.getByRole('menuitem', { name: 'Open Group' })).toBeTruthy()
})
