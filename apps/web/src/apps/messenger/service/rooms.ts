// Which rooms each session is in: the Messenger's space sessions, farewells and the self room.
// A session says where it should be, and this joins those rooms and leaves the rest, one change
// at a time. A room is joined once: the transport refuses a second join, so a session that wants
// a room another holds (a farewell and a friendship back on one secret, say) goes without it
// until that one leaves.
import type { PairRoomSpec, Room, RoomName, Transport } from '@pigeon/core'
import type { Clock } from '../../../platform/clock/clock.ts'

/** How long before a room that couldn't be joined is tried again. */
const ROOM_RETRY_MS = 5_000

/** What a session in rooms does about them: a pair session's, a space session's, the self room's. */
export interface Placed {
  rooms(): readonly RoomName[]
  addRoom(room: Room): void
  removeRoom(name: RoomName): Promise<void>
}

export interface RoomPlaces {
  /** Where `session` should be from now on, then joins it there. */
  place(session: Placed, wanted: () => Promise<readonly PairRoomSpec[]>): Promise<void>
  /** Joins the rooms `session` should be in now and leaves the rest; nothing if it has no place. */
  sync(session: Placed): Promise<void>
  /** Every session with a place joins the rooms it should be in now, as after midnight. */
  syncAll(): Promise<void>
  /** `session` is closing: no place, and its rooms are free for another. */
  forget(session: Placed): void
}

export function createRoomPlaces(deps: {
  readonly transport: Transport
  readonly clock: Pick<Clock, 'sleep'>
  readonly closed: () => boolean
}): RoomPlaces {
  const { transport, clock } = deps
  const places = new Map<Placed, () => Promise<readonly PairRoomSpec[]>>()
  const syncing = new Map<Placed, Promise<void>>()
  /** Which session is in each room. */
  const holders = new Map<RoomName, Placed>()

  function sync(session: Placed): Promise<void> {
    const place = places.get(session)
    if (place === undefined) return Promise.resolve()
    let retry = false
    const next = (syncing.get(session) ?? Promise.resolve()).then(async () => {
      const wanted = await place()
      const have = session.rooms()
      // New rooms first, so a friend moving between them is never dropped.
      for (const spec of wanted) {
        if (have.includes(spec.name) || holders.has(spec.name)) continue
        // Taken before the join's await, so a second spec of the same name waits its turn.
        holders.set(spec.name, session)
        try {
          session.addRoom(
            await transport.join(
              spec.name,
              spec.password === undefined ? {} : { password: spec.password },
            ),
          )
        } catch {
          // Tried again shortly (the room's last holder may still be leaving it): one room that
          // fails never stops the rest, or a start.
          holders.delete(spec.name)
          retry = true
        }
      }
      const names = new Set<RoomName>(wanted.map((spec) => spec.name))
      for (const name of have)
        if (!names.has(name)) {
          await session.removeRoom(name)
          if (holders.get(name) === session) holders.delete(name)
        }
    })
    syncing.set(
      session,
      next.catch(() => undefined),
    )
    void next
      .then(async () => {
        if (!retry) return
        await clock.sleep(ROOM_RETRY_MS)
        if (!deps.closed() && places.has(session)) await sync(session)
      })
      .catch(() => undefined)
    return next
  }

  return {
    place(session, wanted) {
      places.set(session, wanted)
      return sync(session)
    },
    sync,
    async syncAll() {
      await Promise.all([...places.keys()].map((session) => sync(session).catch(() => undefined)))
    },
    forget(session) {
      places.delete(session)
      syncing.delete(session)
      for (const [name, holder] of holders) if (holder === session) holders.delete(name)
    },
  }
}
