// What a group's window says of who's typing and where each of your messages is (#311).
import { emptyLog } from '@pigeon/core'
import { describe, expect, it } from 'vitest'
import type { GroupMember, GroupView } from '../service/group-spaces.ts'
import { deliveryText, namesText, typingText } from './groups.tsx'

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

const view: GroupView = {
  id: 'g',
  key: 'space:g',
  name: 'Book Club',
  owner: 'o',
  ownerName: 'Rook',
  status: 'open',
  members: [
    member('o', 'Rook', { owner: true, you: true }),
    member('a', 'Ann', { typing: true }),
    member('b', 'Ben'),
    member('s', 'Sam', { typing: true }),
  ],
  live: true,
  isOwner: true,
  canWrite: true,
  canChat: true,
  gen: 0,
  log: emptyLog('space:g'),
  unread: 0,
}

describe("a group window's words", () => {
  it('names one, two or more', () => {
    expect(namesText(['Ann'])).toBe('Ann')
    expect(namesText(['Ann', 'Ben'])).toBe('Ann and Ben')
    expect(namesText(['Ann', 'Ben', 'Sam'])).toBe('Ann, Ben and Sam')
  })

  it("says who's typing", () => {
    expect(typingText(view)).toBe('Ann and Sam are typing...')
  })

  it('says who has a message, who it went to, who it is not mailed to yet, and who joined since', () => {
    const empty = { has: [], mailed: [], notMailed: [], joinedAfter: [] }
    expect(deliveryText(view, { ...empty, sealing: true })).toBe('Sealing a letter...')
    expect(deliveryText(view, { ...empty, has: ['a', 'b', 's'] })).toBe('Everyone has it.')
    expect(deliveryText(view, { ...empty, has: ['a'], mailed: ['b'], notMailed: ['s'] })).toBe(
      'Ann has it. Mailed to Ben. Not mailed to Sam yet.',
    )
    expect(deliveryText(view, { ...empty, has: ['a', 'b'], joinedAfter: ['s'] })).toBe(
      'Ann and Ben have it. Written before Sam joined.',
    )
  })
})
