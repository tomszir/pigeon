// The worker's table (ADR-0068, What a device keeps): what a closed Pigeon's service worker
// checks a bell against, written by the page into the store the worker opens. For each chat:
// its id, the name shown, and the devices on its list. Rewritten as names and lists change, and
// dropped when push turns off. The sealing key stays where it is, non-extractable.
import { isPeerId, type PeerId } from '@pigeon/core'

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
  readonly id: string
  readonly name: string
  readonly devices: readonly PeerId[]
}

export interface PushTable {
  readonly v: 1
  /** This device's identity: a bell's `to`. */
  readonly to: PeerId
  /** Show Names. */
  readonly names: boolean
  readonly spaces: readonly PushTableSpace[]
}

const isSpace = (value: unknown): value is PushTableSpace => {
  if (typeof value !== 'object' || value === null) return false
  const { id, name, devices } = value as Record<string, unknown>
  return (
    typeof id === 'string' &&
    typeof name === 'string' &&
    Array.isArray(devices) &&
    devices.every((device) => typeof device === 'string' && isPeerId(device))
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
