// The worker's table (ADR-0068, What a device keeps): what a closed Pigeon's service worker
// checks a bell against, written by the page into the store the worker opens. For each chat:
// its id, the name shown, and the devices on its list. A group's (#314) also says who each of
// its devices writes as. Rewritten as names and lists change, and dropped when push turns off.
// The sealing key stays where it is, non-extractable.
import { type BellSpace, isPeerId, type PeerId } from '@pigeon/core'

export const PUSH_TABLE = 'pushTable'

/** Where push keeps what it needs, in the same store the worker opens. */
export const PUSH_KEYS = {
  state: 'push',
  key: 'pushKey',
  /** Set by the worker after five junk pushes in a day, once it unsubscribed. */
  junked: 'pushJunked',
  /** Set by the worker when the browser changed or ended the subscription. */
  lost: 'pushLost',
} as const

export interface PushTableSpace {
  /** A friend's chat id, or `space:<id>` for a group: a bell's `space`. */
  readonly id: string
  readonly name: string
  readonly devices: readonly PeerId[]
  /** A group's: the member each of `devices` writes as, by device (#314). */
  readonly writers?: Readonly<Record<PeerId, string>>
}

export interface PushTable {
  readonly v: 1
  /** This device's identity: a bell's `to`. */
  readonly to: PeerId
  /** Show Names. */
  readonly names: boolean
  readonly spaces: readonly PushTableSpace[]
}

const isWriters = (value: unknown): value is Readonly<Record<PeerId, string>> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.entries(value).every(([device, name]) => isPeerId(device) && typeof name === 'string')

const isSpace = (value: unknown): value is PushTableSpace => {
  if (typeof value !== 'object' || value === null) return false
  const { id, name, devices, writers } = value as Record<string, unknown>
  return (
    typeof id === 'string' &&
    typeof name === 'string' &&
    Array.isArray(devices) &&
    devices.every((device) => typeof device === 'string' && isPeerId(device)) &&
    (writers === undefined || isWriters(writers))
  )
}

export function isPushTable(value: unknown): value is PushTable {
  if (typeof value !== 'object' || value === null) return false
  const { v, to, names, spaces } = value as Record<string, unknown>
  return (
    v === 1 &&
    typeof to === 'string' &&
    isPeerId(to) &&
    typeof names === 'boolean' &&
    Array.isArray(spaces) &&
    spaces.every(isSpace)
  )
}

/** What `checkBell` takes of the table: each space by id, a group's writers by device. */
export function bellSpaces(table: PushTable): ReadonlyMap<string, BellSpace> {
  return new Map(
    table.spaces.map((space) => [
      space.id,
      {
        name: space.name,
        devices: space.devices,
        ...(space.writers === undefined
          ? {}
          : { writers: new Map(Object.entries(space.writers) as [PeerId, string][]) }),
      },
    ]),
  )
}
