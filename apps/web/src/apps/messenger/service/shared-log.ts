// Your shared log on this device: the signed entries of the changes you made on each of your
// devices (friends added and ended, petnames, mutes, blocks, settings), kept here, folded into
// what this device shows, and passed to your other devices in the self room and by `mail:sync`
// letters in the self mailbox.
//
// A letter goes 5 seconds after the last change, so a burst goes as one, and after a mail check
// that took something your other devices may lack. It's sealed to every other active device on
// your device log. Each carries this device's device log, its summary and the entries its
// recipients aren't known to hold, padded so a Lighthouse sees one of three sizes. What's owed is
// stored until a letter is handed to the outbox, so a reload inside the wait still sends it.
//
// A letter also says which friendships this device holds a pair secret for, and carries friend
// cards (friend-cards.ts) for those another device said it lacks, as many as fit beside the
// entries; the rest go in the next letter.
//
// And it says how far this device holds and has read each chat, and carries history pages a
// device lacks (chat-sync.ts). A letter due only for chats waits `CHAT_WAIT_MS` after the last
// chat change, and at most `CHAT_LETTERS_PER_DAY` go a UTC day, so chatting never runs your self
// mail past what a Lighthouse takes; chat news also rides along with any other letter.
import {
  appendShared,
  batchShared,
  behindShared,
  type Crypto,
  type DeviceLog,
  deviceState,
  everDevices,
  type FoldContext,
  foldShared,
  heardFrom,
  inTurn,
  type Json,
  type Letter,
  MAX_SYNC_BATCH,
  MAX_SYNC_CARDS,
  MAX_SYNC_PAGES,
  missingShared,
  newPeer,
  type PeerId,
  type PeerSync,
  planLetter,
  readSharedSummary,
  readSyncBody,
  removalAt,
  removalsOf,
  type SharedEntry,
  type SharedLog,
  type SharedOp,
  type SharedSummary,
  type SharedView,
  type Signer,
  SYNC_MAIL_KIND,
  type SyncOptions,
  summarizeShared,
  syncBody,
  syncCounts,
  takeSharedEntries,
} from '@pigeon/core'
import { type Accessor, createSignal } from 'solid-js'
import type { Clock } from '../../../platform/clock/clock.ts'
import type { Store } from '../../../platform/storage/storage.ts'
import {
  type ChatPeer,
  type ChatState,
  carriedWith,
  chatStates,
  type HeldChat,
  type Page,
  planPages,
  readChatState,
  readPage,
  statesKey,
} from './chat-sync.ts'
import { type CardPeer, dueCards } from './friend-cards.ts'
import type { Mailbox, Recipient } from './mailbox.ts'
import { KEYS } from './stored.ts'

/** How long after a change a letter waits, for the changes made right after it. */
export const SYNC_WAIT_MS = 5000

/** The sizes a `mail:sync` letter's body is padded to, so its size says little. */
export const SYNC_PADS: readonly number[] = [4096, 16_384, 40_960]

/** Entries' bytes in one `sync-entries` message, well inside one envelope. */
const ROOM_ENTRY_BYTES = 40_000

/** How long a letter due only for chats waits after the last chat change. */
export const CHAT_WAIT_MS = 60 * 1000

/** Letters due only for chats a device sends in one UTC day at most. */
export const CHAT_LETTERS_PER_DAY = 100

/** The most a letter's body holds before its pad: the largest pad, with room for the field. */
const LETTER_BYTES = (SYNC_PADS.at(-1) as number) - 16

/** Friend cards beside the log: what this device holds, and sending and taking cards. */
export interface CardSource {
  /** The friendships this device holds a pair secret for. */
  readonly holds: () => readonly string[]
  /** Those whose cards it sends: held, and live on the friend's side too. */
  readonly sendable: () => readonly string[]
  /** The card for `inc`, or undefined when it no longer has one. */
  readonly card: (inc: string) => Promise<Json | undefined>
  /**
   * Cards from another of your devices, after its entries were taken: `from` sent them, in a
   * letter carrying `log`, its device log then.
   */
  readonly take: (cards: readonly unknown[], from: PeerId, log: DeviceLog) => Promise<void>
}

/** Chats beside the log: the ones this device holds, and taking what another said and sent. */
export interface ChatSource {
  readonly held: () => readonly HeldChat[]
  /** Another of your devices' chat states (read marks), then its pages, as `from` sent them. */
  readonly take: (
    states: ReadonlyMap<string, ChatState>,
    pages: readonly Page[],
    from: PeerId,
  ) => Promise<void>
}

export interface SharedLogDeps {
  readonly crypto: Crypto
  readonly signer: Signer
  readonly store: Store
  readonly clock: Clock
  /** Your identity: the log's. */
  readonly self: PeerId
  /** Your device log as this device keeps it, and whether this device is still on it. */
  readonly devices: { readonly own: () => DeviceLog; readonly status: () => string }
  readonly stopped: () => boolean
  /** Where `mail:sync` letters are left; without it, the log goes only in the self room. */
  readonly mailbox?: Pick<Mailbox, 'send'> | undefined
  /** Your devices among `only` to mail: under the self secret, at your Lighthouses. */
  readonly recipient: (only: readonly PeerId[]) => Promise<Recipient | undefined>
  /** Tells your other devices in the self room what the log holds now. */
  readonly announce?: (() => void) | undefined
  /** What this device shows changed. */
  readonly onChange?: ((view: SharedView, before: SharedView) => Promise<void>) | undefined
  /** Friend cards; without them, letters carry the log alone. */
  readonly cards?: CardSource | undefined
  /** Chats; without them, letters say nothing of chats. */
  readonly chats?: ChatSource | undefined
}

export interface SharedLogKeeper {
  readonly view: Accessor<SharedView>
  readonly log: () => SharedLog
  readonly context: () => FoldContext
  /** Writes each op as this device's next entry, in order, and passes them on. */
  readonly write: (ops: readonly SharedOp[]) => Promise<void>
  /** A `mail:sync` letter from another of your devices, its device log already merged. */
  readonly takeLetter: (letter: Letter) => Promise<boolean>
  /** The device log a `mail:sync` letter carries, to be merged before anything is taken. */
  readonly carried: (letter: Letter) => DeviceLog | undefined
  /** What the self room passes. */
  readonly selfRoom: SyncOptions
  /** Sends now what waits to be sent, as at a mail check. */
  readonly flush: () => Promise<void>
  /** Your device log changed: what this device shows is worked out again. */
  readonly deviceLogChanged: () => Promise<void>
  /**
   * The `at` to sign a removal of `removed` with: now, or later than every entry held from them
   * that counts, so what they delivered before keeps counting however fast their clocks ran.
   */
  readonly removalAt: (removed: readonly PeerId[]) => number
  /** The friendships this device holds may have changed: said, and cards sent, at the next send. */
  readonly holdsChanged: () => void
  /**
   * A chat or its read mark changed here: said, and pages sent, after `wait` (`CHAT_WAIT_MS`
   * unless given).
   */
  readonly chatsChanged: (wait?: number) => void
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The signature of a view, to tell whether anything shown changed. */
const viewKey = (view: SharedView): string =>
  JSON.stringify([
    [...view.friendships.keys()].sort(),
    [...view.shown].map(([friend, f]) => `${friend}:${f.inc}`).sort(),
    [...view.petnames].sort(),
    [...view.mutes].sort(),
    [...view.blocked.keys()].sort(),
    view.relay,
    [...view.ended].sort(),
    [...view.said].sort(),
    [...view.decisions]
      .map(
        ([key, list]) => `${key}:${list.map((d) => `${d.kind}/${d.device}/${d.stamp}`).join(',')}`,
      )
      .sort(),
  ])

/** `body` with a `pad` that brings its JSON to the next of `SYNC_PADS`, or as it is past them. */
export function padded(body: Json): Json {
  const size = JSON.stringify(body).length
  const target = SYNC_PADS.find((pad) => pad >= size + 16)
  if (target === undefined || !isObject(body)) return body
  const empty = JSON.stringify({ ...body, pad: '' }).length
  return { ...body, pad: ' '.repeat(target - empty) } as Json
}

export async function loadSharedLog(deps: SharedLogDeps): Promise<SharedLogKeeper> {
  const { crypto, signer, store, clock, self } = deps
  const storedEntries = await store.get(KEYS.sharedLog)
  // Entries were checked when they were taken; read back, they only need their shape.
  const kept = await takeSharedEntries(
    { ...crypto, verify: async () => true },
    { identity: self, entries: [] },
    Array.isArray(storedEntries) ? storedEntries : [],
    everDevices(deps.devices.own()),
  )
  let log: SharedLog = kept.log
  const storedKnown = await store.get(KEYS.sharedKnown)
  /** What this device keeps about each of your other devices, to decide what to mail it. */
  const peers = new Map<PeerId, PeerSync>(
    isObject(storedKnown)
      ? Object.entries(storedKnown).map(([device, summary]) => [
          device,
          newPeer(readSharedSummary(summary)),
        ])
      : [],
  )

  /** Per other device: what it said it holds, the cards carried to it, and what it was told. */
  const storedHolds = await store.get(KEYS.sharedHolds)
  const cardPeers = new Map<PeerId, CardPeer & { readonly told?: string | undefined }>(
    isObject(storedHolds)
      ? Object.entries(storedHolds).flatMap(([device, value]) => {
          if (!isObject(value)) return []
          const holds = Array.isArray(value['holds'])
            ? new Set(value['holds'].filter((inc): inc is string => typeof inc === 'string'))
            : undefined
          const told = typeof value['told'] === 'string' ? value['told'] : undefined
          return [[device, { holds, carried: new Set<string>(), told }]]
        })
      : [],
  )
  const cardPeer = (device: PeerId) =>
    cardPeers.get(device) ?? { holds: undefined, carried: new Set<string>() }
  async function keepHolds() {
    const kept = [...cardPeers].map(([device, peer]) => [
      device,
      {
        ...(peer.holds === undefined ? {} : { holds: [...peer.holds].sort() }),
        ...(peer.told === undefined ? {} : { told: peer.told }),
      },
    ])
    await store.set(KEYS.sharedHolds, Object.fromEntries(kept))
  }

  /** Per other device: what it said of each chat, what was carried to it, and what it was told. */
  interface ChatPeers {
    readonly told?: string | undefined
    readonly chats: ReadonlyMap<string, ChatPeer>
  }
  const storedChats = await store.get(KEYS.sharedChats)
  const chatPeers = new Map<PeerId, ChatPeers>(
    isObject(storedChats)
      ? Object.entries(storedChats).flatMap(([device, value]) => {
          if (!isObject(value) || !isObject(value['chats'])) return []
          const chats = new Map<string, ChatPeer>(
            Object.entries(value['chats']).flatMap(([inc, kept]) =>
              isObject(kept)
                ? [
                    [
                      inc,
                      {
                        summary: readChatState({ summary: kept['summary'] })?.summary ?? {},
                        carried: readChatState({ summary: kept['carried'] })?.summary ?? {},
                        ...(kept['heard'] === true ? { heard: true } : {}),
                      },
                    ],
                  ]
                : [],
            ),
          )
          const told = typeof value['told'] === 'string' ? value['told'] : undefined
          return [[device, { told, chats }]]
        })
      : [],
  )
  const chatPeer = (device: PeerId): ChatPeers => chatPeers.get(device) ?? { chats: new Map() }
  async function keepChats() {
    const kept = [...chatPeers].map(([device, peer]) => [
      device,
      {
        ...(peer.told === undefined ? {} : { told: peer.told }),
        chats: Object.fromEntries(peer.chats),
      },
    ])
    await store.set(KEYS.sharedChats, Object.fromEntries(kept))
  }
  /** Letters sent today that were due only for chats. */
  const storedDay = await store.get(KEYS.chatLetters)
  let chatDay = isObject(storedDay)
    ? {
        day: typeof storedDay['day'] === 'string' ? storedDay['day'] : '',
        count: typeof storedDay['count'] === 'number' ? storedDay['count'] : 0,
      }
    : { day: '', count: 0 }
  const today = () => new Date(clock.now()).toISOString().slice(0, 10)
  const chatRoom = () => chatDay.day !== today() || chatDay.count < CHAT_LETTERS_PER_DAY
  /** Chat news waits to be said: from when it may go alone. */
  let chatOwed = false
  let chatReadyAt = 0
  /** When the pending chat send fires, if one is pending. */
  let chatTimerAt: number | undefined
  /**
   * A chat changed: said after `wait`, `CHAT_WAIT_MS` unless sooner was asked for (what you wrote
   * here goes after `SYNC_WAIT_MS`, as a letter to a friend does).
   */
  function chatsChanged(wait = CHAT_WAIT_MS) {
    if (deps.chats === undefined) return
    const at = clock.now() + wait
    chatOwed = true
    // A send already due by then covers this change: it reads every chat as it is when it goes.
    if (chatTimerAt !== undefined && chatTimerAt <= at) return
    chatReadyAt = at
    chatTimerAt = at
    void clock.sleep(wait).then(() => {
      if (chatTimerAt === at) chatTimerAt = undefined
      return flush()
    })
  }

  const active = () => deps.devices.status() === 'active'
  const context = (): FoldContext => {
    const devices = deps.devices.own()
    return { authors: everDevices(devices), removals: removalsOf(devices) }
  }
  const [view, setView] = createSignal<SharedView>(foldShared(log, context()))

  /** One change to the log at a time, in the order they came. */
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }

  async function refresh() {
    const before = view()
    const next = foldShared(log, context())
    if (viewKey(next) === viewKey(before)) return
    setView(next)
    await deps.onChange?.(next, before)
    // Shows a friendship this device lacks, however its add came: its card is asked for.
    if (lacksCards()) soon()
  }

  async function changed(entries: readonly SharedEntry[]) {
    if (entries.length === 0) return
    await store.set(KEYS.sharedLog, log.entries)
    deps.announce?.()
    soon()
    await refresh()
  }

  /** Your other devices on the list now. */
  const others = (): PeerId[] =>
    [...deviceState(deps.devices.own()).active.keys()]
      .filter((device) => device !== signer.id)
      .sort()

  let waiting = false
  /** May hold something its other devices lack: worked out at the next send, and stored. */
  let owed = (await store.get(KEYS.syncOwed)) === true
  /** Counts each `soon`, so a send clears only what was owed when it began. */
  let owedAt = 0
  async function settle(at: number) {
    if (owedAt !== at) return
    owed = false
    await store.delete(KEYS.syncOwed)
  }
  function soon() {
    owedAt++
    if (!owed) void store.set(KEYS.syncOwed, true).catch(() => undefined)
    owed = true
    if (waiting) return
    waiting = true
    void clock.sleep(SYNC_WAIT_MS).then(() => {
      waiting = false
      return flush()
    })
  }

  /**
   * Mails your other devices what's due to them (exchange.ts says what that is). What's owed is
   * cleared only once a letter is queued or nothing is due, so one that couldn't be sealed for now
   * goes at the next mail check; a page that didn't fit goes after the next wait.
   */
  async function flush(): Promise<void> {
    if ((!owed && !chatOwed) || deps.stopped() || !active() || deps.mailbox === undefined) return
    const to = others()
    if (to.length === 0) return
    const at = owedAt
    const listed = new Set(deviceState(deps.devices.own()).active.keys())
    const due = new Map(to.map((device) => [device, peers.get(device) ?? newPeer()]))
    const letter = await planLetter(crypto, log, due, listed)
    const { cards } = deps
    const holds = cards === undefined ? [] : [...new Set(cards.holds())].sort()
    const told = holds.join(',')
    const owedCards = cards === undefined ? [] : dueCards(cards.sendable(), to.map(cardPeer))
    // What it holds goes in every letter, and in one of its own only when the log shows a
    // friendship this device lacks and a device wasn't told since: that's how it asks for cards.
    // A device holding friendships says so once too, so your other devices send it their chats.
    const asks = lacksCards() || lacksHeld() || (deps.chats !== undefined && holds.length > 0)
    const tell = asks && to.some((device) => cardPeer(device).told !== told)
    // Chats: what this device holds and has read of each, and the pages your devices lack.
    const { chats } = deps
    const held = chats?.held() ?? []
    const states = chats === undefined ? {} : chatStates(held)
    const statesSaid = statesKey(states)
    const chatPeerList = to.map((device) => ({
      holds: cardPeer(device).holds,
      chat: (inc: string) => chatPeer(device).chats.get(inc),
    }))
    const chatNews =
      chats !== undefined &&
      (to.some((device) => chatPeer(device).told !== statesSaid) ||
        planPages(held, chatPeerList, LETTER_BYTES, 1).pages.length > 0)
    const chatAlone = chatOwed && clock.now() >= chatReadyAt && chatRoom() && chatNews
    if (!chatNews) chatOwed = false
    const otherwise = letter !== undefined || owedCards.length > 0 || tell
    if (!otherwise && !chatAlone) return owed ? settle(at) : undefined
    const recipient = await deps.recipient(to)
    if (recipient === undefined) return
    const base = {
      log: deps.devices.own(),
      summary: letter?.summary ?? (await summarizeShared(crypto, log)),
      entries: letter?.entries ?? [],
      holds,
    }
    // As many cards as fit beside the entries; the rest go in the next letter. One that couldn't
    // fit even alone is never sent, rather than tried for ever.
    let size = JSON.stringify(syncBody({ ...base, cards: [] })).length
    const sent: string[] = []
    const carded: Json[] = []
    let moreCards = false
    for (const inc of owedCards) {
      if (carded.length >= MAX_SYNC_CARDS) {
        moreCards = true
        break
      }
      const card = await cards?.card(inc)
      if (card === undefined) continue
      const bytes = JSON.stringify(card).length + 1
      if (size + bytes > LETTER_BYTES) {
        if (carded.length === 0 && base.entries.length === 0) sent.push(inc)
        else moreCards = true
        continue
      }
      carded.push(card)
      sent.push(inc)
      size += bytes
    }
    // Chat states, then as many pages as fit in what's left.
    const withStates = JSON.stringify(states).length + 12
    const room = Math.max(0, LETTER_BYTES - size - withStates)
    const planned =
      chats === undefined
        ? { pages: [], more: false }
        : planPages(held, chatPeerList, room, MAX_SYNC_PAGES)
    const body = syncBody({
      ...base,
      cards: carded,
      ...(chats === undefined
        ? {}
        : { chats: states, pages: planned.pages as unknown as readonly Json[] }),
    })
    // For them alone when put again, and kept until each has taken it: each letter carries only
    // what earlier ones didn't, so none takes another's place.
    await deps.mailbox.send(SYNC_MAIL_KIND, recipient, padded(body), { pinned: true })
    for (const [device, peer] of letter?.peers ?? []) peers.set(device, peer)
    if (cards !== undefined) {
      for (const device of to) {
        const peer = cardPeer(device)
        const lacks = sent.filter((inc) => peer.holds !== undefined && !peer.holds.has(inc))
        cardPeers.set(device, { ...peer, carried: new Set([...peer.carried, ...lacks]), told })
      }
      await keepHolds()
    }
    if (chats !== undefined) {
      for (const device of to) {
        const peer = chatPeer(device)
        const next = new Map(peer.chats)
        const holdsThere = cardPeer(device).holds
        for (const page of planned.pages)
          if (holdsThere === undefined || holdsThere.has(page.inc))
            next.set(page.inc, carriedWith(next.get(page.inc), page))
        chatPeers.set(device, { told: statesSaid, chats: next })
      }
      await keepChats()
      if (!otherwise) {
        chatDay =
          chatDay.day === today()
            ? { day: chatDay.day, count: chatDay.count + 1 }
            : { day: today(), count: 1 }
        await store.set(KEYS.chatLetters, chatDay)
      }
      chatOwed = false
      if (planned.more) chatsChanged()
    }
    if (owed) await settle(at)
    if (letter?.more === true || moreCards) soon()
  }

  /** `device` said how far it holds and has read each chat, and sent pages. */
  async function heardChats(
    device: PeerId,
    said: ReadonlyMap<string, unknown>,
    raw: readonly unknown[],
  ) {
    const { chats } = deps
    if (chats === undefined) return
    const states = new Map<string, ChatState>()
    for (const [inc, value] of said) {
      const state = readChatState(value)
      if (state !== undefined) states.set(inc, state)
    }
    const peer = chatPeer(device)
    const next = new Map(peer.chats)
    for (const [inc, state] of states) {
      // Its first word on a chat since pages began going to it: a page it dropped before it held
      // the friendship is sent again, from what it says now.
      const before = next.get(inc)
      next.set(inc, {
        summary: state.summary,
        carried: before?.heard === true ? before.carried : {},
        heard: true,
      })
    }
    chatPeers.set(device, { ...peer, chats: next })
    await keepChats()
    const pages = raw.flatMap((value) => {
      const page = readPage(value)
      return page === undefined ? [] : [page]
    })
    await chats.take(states, pages, device)
    // It lacks something this device holds: said and sent after the wait.
    const list = [{ holds: cardPeer(device).holds, chat: (inc: string) => next.get(inc) }]
    if (planPages(chats.held(), list, LETTER_BYTES, 1).pages.length > 0) chatsChanged()
  }

  /** The log shows a friendship this device holds no pair secret for. */
  function lacksCards(): boolean {
    if (deps.cards === undefined) return false
    const held = new Set(deps.cards.holds())
    return [...view().shown.values()].some((friendship) => !held.has(friendship.inc))
  }

  /**
   * Another device said it holds something this one doesn't (a group, which the log doesn't
   * name): this device says what it holds, so that one sends its card.
   */
  function lacksHeld(): boolean {
    if (deps.cards === undefined) return false
    const held = new Set(deps.cards.holds())
    return [...cardPeers.values()].some(
      (peer) => peer.holds !== undefined && [...peer.holds].some((inc) => !held.has(inc)),
    )
  }

  /** `device` said which friendships it holds: what it lacks that this device can send goes soon. */
  async function heardHolds(device: PeerId, holds: ReadonlySet<string>) {
    const peer = cardPeer(device)
    const carried = new Set([...peer.carried].filter((inc) => !holds.has(inc)))
    cardPeers.set(device, { ...peer, holds, carried })
    await keepHolds()
    const sendable = deps.cards?.sendable() ?? []
    const held = new Set(deps.cards?.holds() ?? [])
    if (
      sendable.some((inc) => !holds.has(inc) && !carried.has(inc)) ||
      [...holds].some((inc) => !held.has(inc) && peer.holds?.has(inc) !== true)
    )
      soon()
  }

  /** `device` said what it holds; `behind`, it holds more than this device does now. */
  async function heardSummary(device: PeerId, summary: SharedSummary, behind = false) {
    peers.set(device, heardFrom(peers.get(device), summary, behind))
    const known = [...peers].flatMap(([id, peer]) =>
      peer.known === undefined ? [] : [[id, peer.known]],
    )
    await store.set(KEYS.sharedKnown, Object.fromEntries(known))
  }

  const take = (entries: readonly unknown[]) =>
    serial(async () => {
      const taken = await takeSharedEntries(crypto, log, entries, everDevices(deps.devices.own()))
      log = taken.log
      await changed(taken.taken)
    })

  /** A device that sent from your list as it is now, merged with what it carried. */
  const counts = (device: PeerId) => syncCounts(deps.devices.own(), device, signer.id)

  // Owed before a reload, or a friendship shown that this device lacks: sent after the wait, or
  // at the next mail check.
  if (owed || lacksCards()) soon()
  // What changed in chats before a reload is said once the wait has passed.
  if (deps.chats !== undefined) chatsChanged()

  return {
    view,
    log: () => log,
    context,
    write: (ops) =>
      serial(async () => {
        if (!active() || ops.length === 0) return
        const written: SharedEntry[] = []
        for (const op of ops) {
          const next = await appendShared(log, signer, op, clock.now(), context())
          if (next === undefined) break
          log = next.log
          written.push(next.entry)
        }
        await changed(written)
      }),
    async takeLetter(letter) {
      const body = readSyncBody(self, letter.body)
      // Nothing that could ever be taken: dropped, so it isn't fetched again.
      if (body === undefined) return true
      if (deps.stopped() || !counts(letter.from)) return false
      await take(body.entries)
      // Cards after entries, so the adds that came with them show first.
      if (deps.cards !== undefined) {
        if (body.cards.length > 0) await deps.cards.take(body.cards, letter.from, body.log)
        if (body.holds !== undefined) await heardHolds(letter.from, body.holds)
      }
      // Chats after cards, so a friendship a card just brought takes its pages.
      if (deps.chats !== undefined) await heardChats(letter.from, body.chats, body.pages)
      // It holds more than it carried, perhaps for what it thought this device held: it's
      // answered with this device's summary, so it learns what to send.
      const behind = await behindShared(crypto, log, body.summary)
      await heardSummary(letter.from, body.summary, behind)
      // Or it lacks something this device holds: sent at the next send.
      if (behind || (await missingShared(crypto, log, body.summary)).length > 0) soon()
      return true
    },
    carried: (letter) =>
      letter.kind === SYNC_MAIL_KIND ? readSyncBody(self, letter.body)?.log : undefined,
    selfRoom: {
      summary: () => summarizeShared(crypto, log),
      async missing(device, summary) {
        if (!counts(device)) return []
        const theirs = readSharedSummary(summary)
        await heardSummary(device, theirs)
        const listed = new Set(deviceState(deps.devices.own()).active.keys())
        const entries = inTurn(await missingShared(crypto, log, theirs), listed)
        return batchShared(entries, ROOM_ENTRY_BYTES).flatMap((batch) => {
          const out: SharedEntry[][] = []
          for (let i = 0; i < batch.length; i += MAX_SYNC_BATCH)
            out.push(batch.slice(i, i + MAX_SYNC_BATCH))
          return out
        }) as unknown as readonly (readonly Json[])[]
      },
      async take(device, entries) {
        if (counts(device)) await take(entries)
      },
      behind: async (device, summary) =>
        counts(device) && behindShared(crypto, log, readSharedSummary(summary)),
    },
    flush,
    // A device just linked may lack everything: what's due to it goes at the next send.
    deviceLogChanged: () =>
      serial(async () => {
        await refresh()
        soon()
      }),
    removalAt: (removed) => removalAt(log, removed, clock.now()),
    holdsChanged: () => {
      if (deps.cards !== undefined) soon()
    },
    chatsChanged: (wait) => chatsChanged(wait),
  }
}
