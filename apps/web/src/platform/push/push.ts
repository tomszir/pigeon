// Push while Pigeon is closed, as the Messenger sees the browser (ADR-0068): its subscription,
// the notification permission, and the push key that signs VAPID tokens. browser-push.ts and
// vapid-tokens.ts are the browser's.

/** The browser's subscription, as `push-add` takes it: unpadded base64url keys. */
export interface PushSubscriptionKeys {
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

/**
 * `yes`; `install` on an iPhone or iPad, where only the Home Screen app can be pushed; `no` in a
 * browser without push.
 */
export type PushSupport = 'yes' | 'install' | 'no'

export interface PushDevice {
  support(): PushSupport
  /** Notifications are allowed for this site. */
  granted(): boolean
  /** Asks to show notifications. Call it straight from a tap: Safari asks only then. */
  ask(): Promise<boolean>
  /** A new subscription for `key` (the VAPID public key), after unsubscribing any before it. */
  subscribe(key: Uint8Array): Promise<PushSubscriptionKeys | undefined>
  /** The subscription the worker has now, if any. */
  current(): Promise<PushSubscriptionKeys | undefined>
  unsubscribe(): Promise<void>
  /** Closes the notifications shown with `tag`: a chat was opened. */
  closeNotifications(tag: string): Promise<void>
}

/** A push key: the private half never leaves WebCrypto, the public half is the VAPID `k`. */
export interface PushKey {
  readonly privateKey: CryptoKey
  /** The raw uncompressed P-256 point, 65 bytes. */
  readonly publicKey: Uint8Array
}
