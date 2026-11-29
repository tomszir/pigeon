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
import { createGroupLetters, type GroupLetterSide, type ListHead } from './group-letters.ts'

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
  let verdict: 'take' | 'wait' | 'drop' = 'take'
  const sealed: { member: PeerId; id: string; body: Json }[] = []
  const noKey = new Set<PeerId>()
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
  const letters = createGroupLetters({
    store: createMemoryStore(),
    device: me.id,
    random: (length) => new Uint8Array(length).fill(++made),
    now: clock.now,
    sleep: clock.sleep,
    stopped: () => false,
    groups: side,
    seal: async (_id, member, letter, onStored) => {
      if (noKey.has(member)) return 'no-key'
      sealed.push({ member, ...letter })
      onStored([LIGHTHOUSE])
      return 'queued'
    },
  })
  const write = async (text: string) => {
    const next = await appendMessage(log, me, text, clock.now())
    log = next.log
    letters.wrote(ID)
    return next.entry
  }
  return {
    clock,
    letters,
    write,
    sealed,
    noKey,
    added,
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
})
