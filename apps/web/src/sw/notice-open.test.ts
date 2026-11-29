// Which chat a tapped notification opens (#314): what the worker puts in a notice's data, posts
// to an open Pigeon, or puts in the address it opens, and what the page reads back.
import { describe, expect, it } from 'vitest'
import { chatOfMessage, openAddress, openMessage, openOf } from './notice-open.ts'

describe('the chat a notification opens', () => {
  it('reads back the chat it was given, by message or by address', () => {
    const chat = 'space:book-club-0001'
    expect(openOf({ open: chat })).toBe(chat)
    expect(chatOfMessage(openMessage(chat))).toBe(chat)
    const address = new URL(openAddress(chat), 'https://pigeon.test/')
    expect(address.pathname).toBe('/')
    expect(address.searchParams.get('open')).toBe(chat)
  })

  it('reads nothing from data that names no chat', () => {
    for (const data of [undefined, null, 'space:x', {}, { open: '' }, { open: 7 }])
      expect(openOf(data)).toBeUndefined()
    expect(openOf({ open: 'x'.repeat(129) })).toBeUndefined()
    expect(chatOfMessage({ type: 'other', chat: 'space:x' })).toBeUndefined()
    expect(chatOfMessage({ type: 'pigeon-open' })).toBeUndefined()
  })
})
