// Chats by mail between your devices: what each says of its chats, and the pages it sends.
import { appendMessage, type ChatLog, emptyLog, markOf } from '@pigeon/core'
import { fakeSigner } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import {
  type ChatPeer,
  carriedWith,
  chatStates,
  type HeldChat,
  HISTORY_DEPTH,
  lacking,
  MAX_PAGE_ENTRIES,
  planPages,
  readChatState,
  readPage,
} from './chat-sync.ts'

const rook = fakeSigner('chats:rook')
const mika = fakeSigner('chats:mika')
const incA = 'aaaaaaaaaaaaaaaaaaaaaaaaaa'
const incB = 'bbbbbbbbbbbbbbbbbbbbbbbbbb'

async function chatOf(id: string, count: number, from = 0): Promise<ChatLog> {
  let log = emptyLog(id)
  for (let i = 0; i < count; i++)
    log = (await appendMessage(log, i % 2 === 0 ? rook : mika, `m${from + i}`, i)).log
  return log
}

const peer = (holds: readonly string[] | undefined, chats: Record<string, ChatPeer> = {}) => ({
  holds: holds === undefined ? undefined : new Set(holds),
  chat: (inc: string) => chats[inc],
})

describe('what a device says of its chats', () => {
  it('is each chat’s summary and read mark', async () => {
    const log = await chatOf('pair:a', 3)
    const read = markOf(log.entries[1] as never)
    const states = chatStates([{ inc: incA, log, read }])
    expect(states[incA]).toEqual({ summary: { [rook.id]: 2, [mika.id]: 1 }, read })
    expect(readChatState(states[incA])).toEqual({ summary: { [rook.id]: 2, [mika.id]: 1 }, read })
    // A mark that doesn't hold is left out; the summary is kept.
    expect(readChatState({ summary: { [rook.id]: 1 }, read: { lamport: -1 } })).toEqual({
      summary: { [rook.id]: 1 },
    })
    expect(readChatState('nonsense')).toBeUndefined()
  })
})

describe('the entries a device lacks', () => {
  it('are out of the most recent ones, above what it said and what was carried', async () => {
    const log = await chatOf('pair:a', HISTORY_DEPTH + 10)
    const chat: HeldChat = { inc: incA, log }
    expect(lacking(chat, undefined)).toHaveLength(HISTORY_DEPTH)
    expect(lacking(chat, undefined)[0]).toBe(log.entries[10])
    const said = { summary: { [rook.id]: 105 }, carried: { [mika.id]: 105 } }
    // Rook's from 106 and Mika's from 106, of the most recent 200.
    expect(lacking(chat, said).every((entry) => entry.seq > 105)).toBe(true)
  })
})

describe('pages', () => {
  it('go oldest first within a chat, most active chats first, only where held', async () => {
    const quiet: HeldChat = { inc: incA, log: await chatOf('pair:a', 2) }
    const busy: HeldChat = { inc: incB, log: await chatOf('pair:b', 5) }
    const { pages, more } = planPages([quiet, busy], [peer([incA, incB])], 40_000, 50)
    expect(pages.map((page) => page.inc)).toEqual([incB, incA])
    expect(pages[0]?.entries.map((entry) => entry.text)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
    expect(more).toBe(false)
    // A device holding only one chat gets only its pages.
    expect(planPages([quiet, busy], [peer([incA])], 40_000, 50).pages.map((p) => p.inc)).toEqual([
      incA,
    ])
    // One that hasn't said what it holds may hold any.
    expect(planPages([quiet, busy], [peer(undefined)], 40_000, 50).pages).toHaveLength(2)
  })

  it('split a chat into pages and stop at the room left, saying more is due', async () => {
    const chat: HeldChat = { inc: incA, log: await chatOf('pair:a', MAX_PAGE_ENTRIES + 5) }
    const whole = planPages([chat], [peer([incA])], 1_000_000, 50)
    expect(whole.pages.map((page) => page.entries.length)).toEqual([MAX_PAGE_ENTRIES, 5])
    const cut = planPages([chat], [peer([incA])], 1_000, 50)
    expect(cut.more).toBe(true)
    expect(cut.pages.length).toBeLessThan(2)
    expect(planPages([chat], [peer([incA])], 1_000_000, 1).more).toBe(true)
  })

  it('are cut by size, and a chat whose page doesn’t fit never holds back the rest', async () => {
    let long = emptyLog('pair:long')
    for (let i = 0; i < 12; i++)
      long = (await appendMessage(long, rook, 'w'.repeat(4000), 100 + i)).log
    const heavy: HeldChat = { inc: incA, log: long }
    const light: HeldChat = { inc: incB, log: await chatOf('pair:b', 3) }
    const { pages, more } = planPages([heavy, light], [peer([incA, incB])], 30_000, 50)
    expect(more).toBe(true)
    // Some of the long chat, within the room, and all of the short one after it.
    expect(pages.filter((page) => page.inc === incA).length).toBeGreaterThan(0)
    expect(pages.find((page) => page.inc === incB)?.entries).toHaveLength(3)
    const bytes = pages.reduce((sum, page) => sum + JSON.stringify(page).length, 0)
    expect(bytes).toBeLessThanOrEqual(30_000)
  })

  it('aren’t sent again once carried', async () => {
    const chat: HeldChat = { inc: incA, log: await chatOf('pair:a', 4) }
    const [page] = planPages([chat], [peer([incA])], 40_000, 50).pages
    if (page === undefined) throw new Error('no page')
    const carried = carriedWith(undefined, page)
    expect(planPages([chat], [peer([incA], { [incA]: carried })], 40_000, 50).pages).toEqual([])
  })

  it('are read from elsewhere entry by entry', async () => {
    const log = await chatOf('pair:a', 2)
    const read = readPage({ inc: incA, entries: [log.entries[0], 'junk', log.entries[1]] })
    expect(read?.entries).toEqual(log.entries)
    expect(readPage({ inc: 7, entries: [] })).toBeUndefined()
  })
})
