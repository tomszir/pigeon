// Pigeon's service worker, served as /sw.js (service-worker-file.ts bundles it). It's registered
// only once push is turned on (ADR-0068), and does three things: shows what a push's bell says,
// opens Pigeon when a notification is tapped, and notes a subscription the browser changed. It
// caches nothing and fetches nothing.

import { PUSH_KEYS } from '../apps/messenger/service/push-table.ts'
import { createBrowserCrypto } from '../platform/crypto/browser-crypto.ts'
import { createWebSealCrypto } from '../platform/crypto/seal-crypto.ts'
import { createBrowserStore } from '../platform/storage/browser-storage.ts'
import { openAddress, openMessage, openOf } from './notice-open.ts'
import { handlePush, type Notice } from './push-worker.ts'

/** The few parts of the worker's global this file uses, so it needs no webworker lib. */
interface WorkerScope {
  addEventListener(type: string, listener: (event: WorkerEvent) => void): void
  skipWaiting(): Promise<void>
  readonly registration: {
    showNotification(title: string, options: Record<string, unknown>): Promise<void>
    readonly pushManager: { getSubscription(): Promise<{ unsubscribe(): Promise<boolean> } | null> }
  }
  readonly clients: {
    claim(): Promise<void>
    matchAll(options: Record<string, unknown>): Promise<readonly WindowClient[]>
    openWindow(url: string): Promise<unknown>
  }
}
interface WindowClient {
  readonly visibilityState: string
  focus(): Promise<unknown>
  postMessage(message: unknown): void
}
interface WorkerEvent {
  waitUntil(promise: Promise<unknown>): void
  readonly data?: { arrayBuffer(): ArrayBuffer } | null
  readonly notification?: { close(): void; readonly data?: unknown }
}

const worker = globalThis as unknown as WorkerScope
const store = createBrowserStore().then((opened) => opened.store)
const crypto = createBrowserCrypto()
const seal = createWebSealCrypto()

const windows = () => worker.clients.matchAll({ type: 'window', includeUncontrolled: true })

async function show(notice: Notice) {
  await worker.registration.showNotification(notice.title, {
    tag: notice.tag,
    silent: notice.silent,
    icon: '/icon-192.png',
    ...(notice.body === undefined ? {} : { body: notice.body }),
    ...(notice.open === undefined ? {} : { data: { open: notice.open } }),
  })
}

worker.addEventListener('install', () => void worker.skipWaiting())
worker.addEventListener('activate', (event) => event.waitUntil(worker.clients.claim()))

// One push at a time: two at once would each read the junk count before the other wrote it.
let handling: Promise<unknown> = Promise.resolve()

worker.addEventListener('push', (event) => {
  const data = event.data == null ? undefined : new Uint8Array(event.data.arrayBuffer())
  const run = async () => {
    try {
      await handlePush(
        {
          store: await store,
          crypto,
          seal,
          now: () => Date.now(),
          visible: async () =>
            (await windows()).some((client) => client.visibilityState === 'visible'),
          show,
          unsubscribe: async () =>
            void (await (await worker.registration.pushManager.getSubscription())?.unsubscribe()),
        },
        data,
      )
    } catch {
      // Always something, whatever failed.
      await show({ title: 'Pigeon: new mail', tag: 'pigeon', silent: false })
    }
  }
  const next = handling.then(run, run)
  handling = next.catch(() => undefined)
  event.waitUntil(next)
})

// Opening a notification opens Pigeon, which looks for mail as it starts or comes back, at the
// chat it was for (notice-open.ts): told so when it's open, or by the address when it isn't.
worker.addEventListener('notificationclick', (event) => {
  event.notification?.close()
  const chat = openOf(event.notification?.data)
  event.waitUntil(
    (async () => {
      const [open] = await windows()
      if (open !== undefined) {
        await open.focus()
        if (chat !== undefined) open.postMessage(openMessage(chat))
      } else await worker.clients.openWindow(chat === undefined ? '/' : openAddress(chat))
    })(),
  )
})

// The browser ended or replaced the subscription: the page makes a new one when it next opens.
worker.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(store.then((opened) => opened.set(PUSH_KEYS.lost, true)))
})
