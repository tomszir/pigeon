// Where a Lighthouse keeps push subscriptions (ADR-0068), as an interface: the Node runner keeps
// them in SQLite beside its mail. A subscription is the one thing a Lighthouse writes down about a
// device: its endpoint and the browser's keys, the VAPID tokens its push key signed, the hash of
// the value that drops it, when it ends, and the prints of the tags it hears about. No address,
// name or identity.

/** A VAPID token as held: the JWT as the device signed it, and its `exp` in seconds. */
export interface PushToken {
  readonly token: string
  readonly exp: number
}

export interface StoredPush {
  /** The push endpoint, an https URL at an allowed push service. Unique. */
  readonly endpoint: string
  /** The browser's keys, base64url, as given. */
  readonly p256dh: string
  readonly auth: string
  /** The device's push key, base64url: the `k` a push is sent with. */
  readonly key: string
  /** Its tokens, soonest `exp` first, a day apart. */
  readonly tokens: readonly PushToken[]
  /** SHA-256 of the drop value, base32. Unique. */
  readonly drop: string
  /** When it ends, in ms. */
  readonly until: number
  /** The prints of the tags it hears about. */
  readonly tags: readonly string[]
  /** Pushes that failed in a row. */
  readonly failures: number
}

export interface PushStore {
  /** The live subscription at `endpoint`. */
  get(endpoint: string, now: number): Promise<StoredPush | undefined>
  /** The live subscription whose drop hash is `drop`. */
  byDrop(drop: string, now: number): Promise<StoredPush | undefined>
  /**
   * Adds a subscription, or replaces the one at its endpoint, tags and all. An ended one at the
   * same endpoint or with the same drop hash goes.
   */
  set(push: StoredPush): Promise<void>
  /** Removes the subscription at `endpoint`; says whether there was one. */
  remove(endpoint: string): Promise<boolean>
  /** Live subscriptions that hear about `print`, by endpoint. */
  on(print: string, now: number): Promise<readonly StoredPush[]>
  /** Sets how many pushes to `endpoint` failed in a row. */
  setFailures(endpoint: string, failures: number): Promise<void>
  /** Tags in all live subscriptions together. */
  tags(now: number): Promise<number>
  /** Deletes the subscriptions that have ended; says how many. */
  expire(now: number): Promise<number>
}
