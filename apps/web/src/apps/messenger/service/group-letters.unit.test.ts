// The group letters engine on its own, against a stand-in for the group (#311): what a letter
// carries for each member, what each message says of its way, and a letter left for a newer
// device log.
import {
  appendMessage,
  type ChatLog,
  emptyLog,
  type Json,
  type Letter,
  type LighthouseAddress,
  type LogEntry,
  mergeEntries,
  type PeerId,
} from '@pigeon/core'
import { fakeCrypto, fakeSigner, flush } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../../../platform/storage/memory-storage.ts'
import { fakeClock, NOON } from '../testing/messengers.ts'
import {
  createGroupLetters,
  type GroupLetterSide,
  type LetterVerdict,
  type ListHead,
} from './group-letters.ts'
import { MAX_LETTER_ENTRIES, MAX_LETTERS_WAITING } from './letters.ts'

const ID = 'AAAAAAAAAAAAAAAAAAAAAAAAAA'
const LIGHTHOUSE: LighthouseAddress = { id: fakeSigner('l').id, name: 'Harbour', url: 'wss://l/' }
const me = fakeSigner('rook')
const ann = fakeSigner('ann').id
const ben = fakeSigner('ben').id
const sam = fakeSigner('sam').id

function setup() {
  const clock = fakeClock(NOON)
  let log: ChatLog = emptyLog(`space:${ID}`)
  /** Members and where their add is in the chain; the chain's head as `seq`. */
  const added = new Map<PeerId, number>([
    [me.id, -1],
    [ann, 1],
    [ben, 2],
  ])
  let head: ListHead = { epoch: 0, seq: 3 }
  let verdict: LetterVerdict = 'take'
  const sealed: { member: PeerId; id: string; body: Json }[] = []
  const noKey = new Set<PeerId>()
  /** Members whose Lighthouses are down: their blobs wait in the outbox. */
  const down = new Set<PeerId>()
  /** Members whose next blob can't go. */
  const failOnce = new Set<PeerId>()
  /** While set, every seal waits for it: a put under way. */
  let gate: Promise<void> | undefined
  const side: GroupLetterSide = {
    chat: () => log,
    recipients: () =>
      new Map([...added.keys()].filter((id) => id !== me.id).map((id) => [id, [id]])),
    head: () => head,
    indexOf: (_id, list) => (list.epoch === 0 && list.seq <= head.seq ? list.seq - 1 : undefined),
    addedAt: () => added,
    online: () => [],
    check: () => verdict,
    takeEntries: async (_id, entries) => {
      log = await mergeEntries(fakeCrypto, log, entries, () => true)
      return true
    },
  }
  let made = 0
  const store = createMemoryStore()
  const engine = () =>
    createGroupLetters({
      store,
      device: me.id,
      random: (length) => new Uint8Array(length).fill(++made % 251),
      now: clock.now,
      sleep: clock.sleep,
      stopped: () => false,
      groups: side,
      seal: async (_id, member, letter, onStored) => {
        if (gate !== undefined) await gate
        if (noKey.has(member)) return 'no-key'
        if (failOnce.delete(member)) return 'no'
        sealed.push({ member, ...letter })
        if (down.has(member)) return 'queued'
        onStored([LIGHTHOUSE])
        return 'stored'
      },
    })
  const letters = engine()
  let current = letters
  /** Appends a message of this device's, as a write does, without saying it was written. */
  const append = async (text: string) => {
    const next = await appendMessage(log, me, text, clock.now())
    log = next.log
    return next.entry
  }
  const write = async (text: string) => {
    const entry = await append(text)
    current.wrote(ID)
    return entry
  }
  return {
    clock,
    letters,
    write,
    append,
    sealed,
    noKey,
    down,
    failOnce,
    added,
    /** Pigeon closes and opens again on the same store. */
    restart: () => {
      current = engine()
      return current
    },
    /** Holds every seal until the returned function is called. */
    hold: () => {
      let release: () => void = () => undefined
      gate = new Promise<void>((resolve) => {
        release = resolve
      })
      return () => {
        gate = undefined
        release()
      }
    },
    setHead: (seq: number) => {
      head = { epoch: 0, seq }
    },
    setVerdict: (next: typeof verdict) => {
      verdict = next
    },
    log: () => log,
  }
}

const entriesOf = (body: Json) =>
  (body as unknown as { entries: LogEntry[] }).entries.map((e) => e.text)
const listOf = (body: Json) => (body as unknown as { list: ListHead }).list
const textsTo = (sealed: readonly { member: PeerId; body: Json }[], member: PeerId) =>
  sealed.filter((one) => one.member === member).flatMap((one) => entriesOf(one.body))

describe('group letters, one device', () => {
  it('mails each member their own blob under one id, naming the list, and says where each message stands', async () => {
    const { clock, letters, write, sealed, noKey } = setup()
    noKey.add(ben)
    const hello = await write('Hello')
    expect(letters.delivery(ID, hello, [ann, ben]).sealing).toBe(true)
    await clock.tick(6000)
    await flush()
    expect(sealed.map((one) => one.member)).toEqual([ann])
    expect(sealed[0]?.body).toMatchObject({ log: `space:${ID}`, list: { epoch: 0, seq: 3 } })
    expect(entriesOf(sealed[0]?.body as Json)).toEqual(['Hello'])
    // Ben has no key yet: "Not mailed to Ben yet".
    expect(letters.delivery(ID, hello, [ann, ben])).toMatchObject({
      has: [],
      mailed: [ann],
      notMailed: [ben],
      joinedAfter: [],
      list: { epoch: 0, seq: 3 },
    })
    // Ann's device receipts it: she has it. Ben's key comes, and the next look mails him.
    await letters.receipted(ann, sealed[0]?.id as string)
    noKey.delete(ben)
    await letters.resume(ID)
    await clock.tick(6000)
    await flush()
    expect(sealed.map((one) => one.member)).toEqual([ann, ben])
    expect(letters.delivery(ID, hello, [ann, ben])).toMatchObject({
      has: [ann],
      mailed: [ben],
      notMailed: [],
    })
    // Ben's device says in a sync it holds it.
    letters.synced(ID, ben, { [me.id]: 1 })
    await flush()
    expect(letters.delivery(ID, hello, [ann, ben]).has).toEqual([ann, ben])
  })

  it('keeps an earlier message out of "sealing" while the next one is sealed', async () => {
    const { clock, letters, write, sealed } = setup()
    const hello = await write('Hello')
    await clock.tick(6000)
    await flush()
    await letters.receipted(ann, sealed[0]?.id as string)
    expect(letters.delivery(ID, hello, [ann, ben])).toMatchObject({ has: [ann], mailed: [ben] })
    // The second waits its few seconds; the first stays received by Ann and mailed to Ben.
    const again = await write('Again')
    expect(letters.delivery(ID, again, [ann, ben]).sealing).toBe(true)
    const first = letters.delivery(ID, hello, [ann, ben])
    expect(first.sealing).toBeUndefined()
    expect(first).toMatchObject({ has: [ann], mailed: [ben], notMailed: [] })
  })

  it('mails a member only what was written once their add was in the list', async () => {
    const { clock, letters, write, sealed, added, setHead } = setup()
    const before = await write('Before Sam')
    await clock.tick(6000)
    await flush()
    // Sam is added at chain index 3: the list now reaches seq 4.
    added.set(sam, 3)
    setHead(4)
    const after = await write('With Sam')
    await clock.tick(6000)
    await flush()
    const toSam = sealed.filter((one) => one.member === sam)
    expect(toSam.flatMap((one) => entriesOf(one.body))).toEqual(['With Sam'])
    expect(letters.delivery(ID, before, [ann, ben, sam]).joinedAfter).toEqual([sam])
    expect(letters.delivery(ID, after, [ann, ben, sam]).joinedAfter).toEqual([])
    // Sam's device syncs it from the rooms: Sam has it, though it was written before Sam joined.
    letters.synced(ID, sam, { [me.id]: 2 })
    await flush()
    expect(letters.delivery(ID, before, [ann, ben, sam])).toMatchObject({
      joinedAfter: [sam],
    })
    expect(letters.delivery(ID, before, [ann, ben, sam]).has).toContain(sam)
  })

  it('leaves a letter ahead of its sender’s device log, and takes it once that log is held', async () => {
    const { letters, setVerdict, log } = setup()
    const annSigner = fakeSigner('ann')
    const { entry } = await appendMessage(emptyLog(`space:${ID}`), annSigner, 'Hi all', NOON)
    const letter: Letter = {
      kind: 'letter',
      sender: ann,
      to: me.id,
      date: '2026-11-24',
      id: 'BBBBBBBBBBBBBBBB',
      head: { epoch: 0, seq: 2 },
      from: ann,
      at: NOON,
      body: { log: `space:${ID}`, entries: [entry], list: { epoch: 0, seq: 3 } } as unknown as Json,
    }
    setVerdict('wait')
    expect(await letters.take(ID, letter, LIGHTHOUSE)).toBe(false)
    expect(log().entries).toEqual([])
    await letters.resume(ID)
    expect(log().entries).toEqual([])
    setVerdict('take')
    await letters.resume(ID)
    expect(log().entries.map((one) => one.text)).toEqual(['Hi all'])
    expect(letters.delivery(ID, entry, [ann, ben])).toMatchObject({
      through: 'Harbour',
      list: { epoch: 0, seq: 3 },
    })
    // A body in any other shape is dropped unread.
    const odd = { ...letter, body: { log: `space:${ID}`, entries: [entry] } as unknown as Json }
    expect(await letters.take(ID, odd, LIGHTHOUSE)).toBe(true)
  })

  it('goes on mailing the others while one member away has as many letters out as wait', async () => {
    const { clock, letters, write, sealed } = setup()
    const count = MAX_LETTERS_WAITING + 5
    for (let i = 0; i < count; i++) {
      await write(`Message ${i}`)
      await clock.tick(6000)
      await flush()
      // Ann's device receipts each; Ben is away and receipts nothing.
      for (const one of sealed.filter((letter) => letter.member === ann))
        await letters.receipted(ann, one.id)
    }
    expect(textsTo(sealed, ann)).toHaveLength(count)
    expect(textsTo(sealed, ben)).toHaveLength(MAX_LETTERS_WAITING)
    // Ben comes back and receipts what he got: the rest is mailed to him.
    for (const one of sealed.filter((letter) => letter.member === ben))
      await letters.receipted(ben, one.id)
    await letters.resume(ID)
    await clock.tick(6000)
    await flush()
    expect(textsTo(sealed, ben)).toHaveLength(count)
  })

  it('keeps each message’s list as it’s written, while a put is under way, one list a letter', async () => {
    const { clock, write, sealed, added, setHead, hold } = setup()
    const release = hold()
    await write('First')
    await clock.tick(6000)
    await flush()
    // The first run is putting. Meanwhile one more is written, Sam is added, and one after.
    await write('Second')
    added.set(sam, 3)
    setHead(4)
    await write('With Sam')
    release()
    await flush()
    await clock.tick(6000)
    await flush()
    expect(textsTo(sealed, sam)).toEqual(['With Sam'])
    expect(
      sealed
        .filter((one) => one.member === ann)
        .map((one) => [entriesOf(one.body), listOf(one.body).seq]),
    ).toEqual([
      [['First'], 3],
      [['Second'], 3],
      [['With Sam'], 4],
    ])
  })

  it('gives a message whose list wasn’t kept before a close none later, so it isn’t mailed', async () => {
    const { clock, write, append, sealed, added, setHead, restart } = setup()
    await write('Hello')
    await clock.tick(6000)
    await flush()
    // Written just before the tab closed: in the chat, its list never kept.
    await append('Before the close')
    const again = restart()
    await again.load(ID)
    added.set(sam, 3)
    setHead(4)
    await again.resume(ID)
    await write('After')
    await clock.tick(6000)
    await flush()
    expect(textsTo(sealed, ann)).toEqual(['Hello', 'After'])
    expect(textsTo(sealed, sam)).toEqual(['After'])
  })

  it('says a blob no Lighthouse took isn’t mailed yet, until a put again is taken', async () => {
    const { clock, letters, write, sealed, down } = setup()
    down.add(ann)
    const hello = await write('Hello')
    await clock.tick(6000)
    await flush()
    expect(letters.delivery(ID, hello, [ann, ben])).toMatchObject({
      mailed: [ben],
      notMailed: [ann],
    })
    // It waits in the outbox, put again at each mail check: no second letter is sealed.
    await letters.resume(ID)
    await clock.tick(6000)
    await flush()
    expect(textsTo(sealed, ann)).toEqual(['Hello'])
    await letters.stored(ann, sealed[0]?.id as string, [LIGHTHOUSE])
    expect(letters.delivery(ID, hello, [ann, ben])).toMatchObject({
      mailed: [ann, ben],
      notMailed: [],
    })
  })

  it('stops a member at a blob that can’t go, so nothing after it skips ahead', async () => {
    const { clock, letters, write, sealed, failOnce } = setup()
    // More than one letter carries: the first blob to Ben fails.
    const count = MAX_LETTER_ENTRIES + 1
    for (let i = 0; i < count; i++) await write(`Message ${i}`)
    failOnce.add(ben)
    await clock.tick(6000)
    await flush()
    expect(textsTo(sealed, ann)).toHaveLength(count)
    expect(textsTo(sealed, ben)).toEqual([])
    await letters.resume(ID)
    await clock.tick(6000)
    await flush()
    expect(textsTo(sealed, ben)).toHaveLength(count)
  })

  it('neither takes nor keeps a letter whose sender didn’t send it', async () => {
    const { letters, setVerdict, log } = setup()
    const { entry } = await appendMessage(emptyLog(`space:${ID}`), fakeSigner('ann'), 'Hi', NOON)
    const forged: Letter = {
      kind: 'letter',
      sender: ann,
      to: me.id,
      date: '2026-11-24',
      id: 'BBBBBBBBBBBBBBBB',
      head: { epoch: 0, seq: 2 },
      from: fakeSigner('ben').id,
      at: NOON,
      body: { log: `space:${ID}`, entries: [entry], list: { epoch: 0, seq: 3 } } as unknown as Json,
    }
    setVerdict('forged')
    expect(await letters.take(ID, forged, LIGHTHOUSE)).toBe(false)
    setVerdict('take')
    await letters.resume(ID)
    expect(log().entries).toEqual([])
  })
})
