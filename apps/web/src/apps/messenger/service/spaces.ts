// The Messenger's chats as spaces (ADR-0067): one space session per chat runs its rooms, the
// proving and catch-up in them, its letters, the pages your other devices send of it, and its
// `presence`/`typing` channel. Pair chats are spaces now. Group chats will be later.
//
// A pair space is read from the friend record as stored, so nothing on the wire or in storage
// changes for a pair chat:
//
// |          | Pair space                                                        |
// | -------- | ----------------------------------------------------------------- |
// | Key      | the friend's id: sessions, letters and storage go by it           |
// | Id       | the friendship's incarnation, as `mail:sync` names it             |
// | Chat id  | the log's id, `pair:<hash of both ids>`, every envelope signed for |
// | Rooms    | `pair:<daily name>` for the pair secret, and the old while replaced |
// | Members  | the two friends, fixed: who's who is the friend's devices and yours |
//
// The decisions about what a session is told and when stay in service.ts, which hands each
// space the options its session takes.
import {
  type ChatLog,
  type Crypto,
  entryKey,
  type LogEntry,
  type PairEvent,
  type PairRoomSpec,
  type PairSession,
  type PairSessionOptions,
  type PeerId,
  pairRoomsAt,
  startPairSession,
} from '@pigeon/core'
import type { RoomPlaces } from './rooms.ts'

/** How often a "typing" is sent again while it lasts. */
export const TYPING_REFRESH_MS = 3000

/** A pair chat, as a space: what one space session runs on. */
export interface PairSpace {
  readonly kind: 'pair'
  /** The friend: what the session, its letters and its storage are keyed by. */
  readonly key: PeerId
  /** The friendship's incarnation, read when asked: pairing again begins a new one. */
  readonly id: () => string | undefined
  /** What every envelope is signed for: the chat log's id. */
  readonly chat: string
  /** The chat as stored when the session starts. */
  readonly log: ChatLog
  /** The secrets it's met under now: the pair secret, and the old one while it's replaced. */
  readonly secrets: () => readonly string[]
}

export type Space = PairSpace

/** What a space's session takes besides the space: who's who, device logs, mail, your name. */
export type SessionOptions = Omit<
  PairSessionOptions,
  'friend' | 'chat' | 'rooms' | 'log' | 'onEvent'
>

/** The rooms a pair secret is met in at `now`, for each secret. */
export async function pairRooms(
  crypto: Crypto,
  secrets: readonly string[],
  now: number,
): Promise<readonly PairRoomSpec[]> {
  const rooms = await Promise.all(secrets.map((secret) => pairRoomsAt(crypto, secret, now)))
  return rooms.flat()
}

export interface SpacesDeps {
  readonly crypto: Crypto
  readonly now: () => number
  readonly rooms: RoomPlaces
  readonly options: (space: Space) => SessionOptions
  readonly onEvent: (key: PeerId, event: PairEvent) => void
  /** This device wrote in a space: a letter may be due. */
  readonly wrote: (key: PeerId) => void
}

export interface Spaces {
  has(key: PeerId): boolean
  /** Starts the space's session and joins its rooms; nothing if it's running. */
  start(space: Space): Promise<void>
  /** Whether one of the other side's devices is connected and proved. */
  online(key: PeerId): boolean
  /** Joins the rooms the space is met in now, as after its secret changed. */
  sync(key: PeerId): Promise<void>
  /** Lets go of connections from devices no longer taken, as after a removal. */
  recheck(key: PeerId): void
  send(key: PeerId, text: string): Promise<void>
  /** Call on every edit of the draft; it throttles what goes on the wire. */
  typing(key: PeerId, active: boolean): void
  /** Buzzes the other side if they're here; whether it was sent. */
  buzz(key: PeerId): boolean
  /** Entries that came by letter, with a sync's checks; false when the space isn't running. */
  takeEntries(key: PeerId, entries: readonly LogEntry[]): Promise<boolean>
  /** A page of a space's chat from another of your devices, named by the space's id. */
  takePage(id: string, entries: readonly LogEntry[]): Promise<void>
  /** Whether a page is bringing this entry in right now: not news, so nobody is told of it. */
  paged(entry: LogEntry): boolean
  /** Your name, presence or Lighthouses changed. */
  announce(): void
  /** Your device log changed: connections are checked again and every room is sent it. */
  devicesChanged(): void
  /** For a closing tab: everyone sees you go at once. */
  goodbye(): void
  /** Ends the space's session and leaves its rooms. */
  stop(key: PeerId): Promise<void>
  stopAll(): Promise<void>
}

export function createSpaces(deps: SpacesDeps): Spaces {
  const running = new Map<PeerId, { readonly space: Space; readonly session: PairSession }>()
  const lastTypingSent = new Map<PeerId, number>()
  const paging = new Set<string>()
  const sessionOf = (key: PeerId) => running.get(key)?.session

  const end = (key: PeerId) => {
    const session = sessionOf(key)
    running.delete(key)
    if (session !== undefined) deps.rooms.forget(session)
    return session
  }

  return {
    has: (key) => running.has(key),
    async start(space) {
      if (running.has(space.key)) return
      const session = startPairSession({
        ...deps.options(space),
        friend: space.key,
        chat: space.chat,
        rooms: [],
        log: space.log,
        onEvent: (event) => deps.onEvent(space.key, event),
      })
      running.set(space.key, { space, session })
      // While a secret from before is replaced, its rooms too, until the other side is seen with
      // the new one.
      await deps.rooms.place(session, () => pairRooms(deps.crypto, space.secrets(), deps.now()))
    },
    online: (key) => sessionOf(key)?.online() === true,
    sync(key) {
      const session = sessionOf(key)
      return session === undefined ? Promise.resolve() : deps.rooms.sync(session)
    },
    recheck: (key) => sessionOf(key)?.recheck(),
    async send(key, text) {
      lastTypingSent.delete(key)
      await sessionOf(key)?.send(text)
      deps.wrote(key)
    },
    typing(key, active) {
      const session = sessionOf(key)
      if (session === undefined) return
      const last = lastTypingSent.get(key)
      if (!active) {
        if (last !== undefined) session.typing(false)
        lastTypingSent.delete(key)
        return
      }
      if (last !== undefined && deps.now() - last < TYPING_REFRESH_MS) return
      lastTypingSent.set(key, deps.now())
      session.typing(true)
    },
    buzz(key) {
      const session = sessionOf(key)
      if (session === undefined || !session.online()) return false
      session.buzz()
      return true
    },
    async takeEntries(key, entries) {
      const session = sessionOf(key)
      if (session === undefined) return false
      await session.takeEntries(entries)
      return true
    },
    async takePage(id, entries) {
      const found = [...running.values()].find((each) => each.space.id() === id)
      if (found === undefined) return
      const keys = entries.map(entryKey)
      for (const key of keys) paging.add(key)
      try {
        await found.session.takeEntries(entries)
      } finally {
        for (const key of keys) paging.delete(key)
      }
    },
    paged: (entry) => paging.has(entryKey(entry)),
    announce() {
      for (const { session } of running.values()) session.announce()
    },
    devicesChanged() {
      for (const { session } of running.values()) {
        session.recheck()
        session.shareDevices()
      }
    },
    goodbye() {
      for (const { session } of running.values()) session.goodbye()
    },
    async stop(key) {
      await end(key)?.close()
    },
    async stopAll() {
      const all = [...running.keys()].map(end)
      await Promise.all(all.map((session) => session?.close()))
    },
  }
}
