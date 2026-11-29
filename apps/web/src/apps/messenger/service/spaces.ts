// The Messenger's chats as spaces (ADR-0067): one space session per chat runs its rooms, the
// proving and catch-up in them, its letters, the pages your other devices send of it, and its
// `presence`/`typing` channel. Pair chats and group chats both run here.
//
// A pair space is read from the friend record as stored, so nothing on the wire or in storage
// changes for a pair chat:
//
// |          | Pair space                                                         | Group space                                     |
// | -------- | ------------------------------------------------------------------ | ----------------------------------------------- |
// | Key      | the friend's id: sessions, letters and storage go by it             | `space:<id>`                                    |
// | Id       | the friendship's incarnation, as `mail:sync` names it               | the group's 16-byte id                          |
// | Chat id  | the log's id, `pair:<hash of both ids>`, every envelope signed for  | `space:<id>`                                    |
// | Rooms    | `pair:<daily name>` for the pair secret, and the old while replaced | `space:<daily name>` for the newest secret held |
// | Members  | the two friends, fixed: who's who is the friend's devices and yours | the live members, from the chain and tombs      |
//
// The decisions about what a session is told and when stay in service.ts and group-spaces.ts,
// which hand each space the options its session takes.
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
  type SpaceSession,
  type SpaceSessionEvent,
  type SpaceSessionOptions,
  spaceRoomsAt,
  startPairSession,
  startSpaceSession,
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

/** What a group's session is told of the group itself (group-spaces.ts decides it). */
export type GroupSessionParts = Pick<
  SpaceSessionOptions,
  'accepts' | 'authors' | 'summary' | 'missingState' | 'takeState' | 'onDeviceLog'
>

/** A group chat, as a space. */
export interface GroupSpace {
  readonly kind: 'group'
  /** `space:<id>`: what the session, and the group's chat in storage, are keyed by. */
  readonly key: string
  /** The group's id. */
  readonly id: () => string
  /** The group's chat as stored when the session starts. */
  readonly log: ChatLog
  /** The newest secret held, while the group is open and you're in it; none: no rooms. */
  readonly secret: () => Uint8Array | undefined
  readonly parts: GroupSessionParts
}

export type Space = PairSpace | GroupSpace

/** What a space's session takes besides the space: who's who, device logs, mail, your name. */
export type SessionOptions = Omit<
  PairSessionOptions,
  'friend' | 'chat' | 'rooms' | 'log' | 'onEvent'
>

/** What every group session takes alike: who you are, your name, presence and device log. */
export type CommonOptions = Pick<
  SpaceSessionOptions,
  | 'crypto'
  | 'signer'
  | 'handle'
  | 'presence'
  | 'now'
  | 'random'
  | 'avatar'
  | 'deviceLog'
  | 'sealing'
  | 'lighthouses'
  | 'instance'
  | 'onTwin'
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
  readonly options: (space: PairSpace) => SessionOptions
  /** For group sessions: what they take alike. */
  readonly common?: (() => CommonOptions) | undefined
  readonly onEvent: (key: PeerId, event: PairEvent) => void
  readonly onGroupEvent?: ((key: string, event: SpaceSessionEvent) => void) | undefined
  /** This device wrote in a space: a letter may be due. */
  readonly wrote: (key: string) => void
}

export interface Spaces {
  has(key: string): boolean
  /** Starts the space's session and joins its rooms; nothing if it's running. */
  start(space: Space): Promise<void>
  /** Whether one of the other side's devices is connected and proved. */
  online(key: string): boolean
  /** Co-members with a proved connection, in a group. */
  members(key: string): readonly PeerId[]
  /** Joins the rooms the space is met in now, as after its secret changed. */
  sync(key: string): Promise<void>
  /** Lets go of connections from devices no longer taken, as after a removal. */
  recheck(key: string): void
  /** Tells a group's proved devices what this device holds of it now, after a change. */
  announceSpace(key: string): void
  send(key: string, text: string): Promise<void>
  /** Call on every edit of the draft; it throttles what goes on the wire. */
  typing(key: string, active: boolean): void
  /** Buzzes the other side if they're here; whether it was sent. */
  buzz(key: PeerId): boolean
  /** Entries that came by letter, with a sync's checks; false when the space isn't running. */
  takeEntries(key: string, entries: readonly LogEntry[]): Promise<boolean>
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
  stop(key: string): Promise<void>
  stopAll(): Promise<void>
}

type Running =
  | { readonly space: PairSpace; readonly session: PairSession }
  | { readonly space: GroupSpace; readonly session: SpaceSession }

export function createSpaces(deps: SpacesDeps): Spaces {
  const running = new Map<string, Running>()
  const lastTypingSent = new Map<string, number>()
  const paging = new Set<string>()
  const sessionOf = (key: string) => running.get(key)?.session

  const end = (key: string) => {
    const session = sessionOf(key)
    running.delete(key)
    if (session !== undefined) deps.rooms.forget(session)
    return session
  }

  const groupRooms = async (space: GroupSpace) => {
    const secret = space.secret()
    return secret === undefined ? [] : spaceRoomsAt(deps.crypto, secret, deps.now())
  }

  return {
    has: (key) => running.has(key),
    async start(space) {
      if (running.has(space.key)) return
      if (space.kind === 'pair') {
        const session = startPairSession({
          ...deps.options(space),
          friend: space.key,
          chat: space.chat,
          rooms: [],
          log: space.log,
          onEvent: (event) => deps.onEvent(space.key, event),
        })
        running.set(space.key, { space, session })
        // While a secret from before is replaced, its rooms too, until the other side is seen
        // with the new one.
        await deps.rooms.place(session, () => pairRooms(deps.crypto, space.secrets(), deps.now()))
        return
      }
      const common = deps.common?.()
      if (common === undefined) return
      const session = startSpaceSession({
        ...common,
        ...space.parts,
        space: space.id(),
        rooms: [],
        log: space.log,
        onEvent: (event) => deps.onGroupEvent?.(space.key, event),
      })
      running.set(space.key, { space, session })
      await deps.rooms.place(session, () => groupRooms(space))
    },
    online(key) {
      const found = running.get(key)
      if (found === undefined) return false
      return found.space.kind === 'pair'
        ? (found.session as PairSession).online()
        : (found.session as SpaceSession).online().length > 0
    },
    members(key) {
      const found = running.get(key)
      return found?.space.kind === 'group' ? (found.session as SpaceSession).online() : []
    },
    sync(key) {
      const session = sessionOf(key)
      return session === undefined ? Promise.resolve() : deps.rooms.sync(session)
    },
    recheck: (key) => sessionOf(key)?.recheck(),
    announceSpace(key) {
      const found = running.get(key)
      if (found?.space.kind === 'group') (found.session as SpaceSession).announceSpace()
    },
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
      const found = running.get(key)
      if (found?.space.kind !== 'pair') return false
      const session = found.session as PairSession
      if (!session.online()) return false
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
