// The browser's side of push (ADR-0068): the service worker at /sw.js, its one subscription, the
// notification permission, and the notifications it shows. Pigeon registers the worker only once
// push is turned on.

import type { PushDevice, PushSubscriptionKeys } from './push.ts'

const WORKER = '/sw.js'

const base64Url = (buffer: ArrayBuffer | null): string => {
  if (buffer === null) return ''
  let text = ''
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte)
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

const keysOf = (subscription: PushSubscription): PushSubscriptionKeys => ({
  endpoint: subscription.endpoint,
  p256dh: base64Url(subscription.getKey('p256dh')),
  auth: base64Url(subscription.getKey('auth')),
})

/** An iPhone or iPad, iPadOS saying it's a Mac included, outside the Home Screen app. */
function iosTab(): boolean {
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
  if (!ios) return false
  const standalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    matchMedia('(display-mode: standalone)').matches
  return !standalone
}

export function createBrowserPush(): PushDevice {
  const registration = async () => {
    await navigator.serviceWorker.register(WORKER, { scope: '/' })
    return navigator.serviceWorker.ready
  }
  const existing = () => navigator.serviceWorker.getRegistration('/')
  return {
    support() {
      if (typeof navigator === 'undefined') return 'no'
      if (iosTab()) return 'install'
      return 'serviceWorker' in navigator &&
        typeof PushManager !== 'undefined' &&
        typeof Notification !== 'undefined'
        ? 'yes'
        : 'no'
    },
    granted: () => typeof Notification !== 'undefined' && Notification.permission === 'granted',
    async ask() {
      if (typeof Notification === 'undefined') return false
      return (await Notification.requestPermission()) === 'granted'
    },
    async subscribe(key) {
      try {
        const worker = await registration()
        await (await worker.pushManager.getSubscription())?.unsubscribe()
        const subscription = await worker.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: new Uint8Array(key),
        })
        return keysOf(subscription)
      } catch {
        return undefined
      }
    },
    async current() {
      try {
        const subscription = await (await existing())?.pushManager.getSubscription()
        return subscription === null || subscription === undefined
          ? undefined
          : keysOf(subscription)
      } catch {
        return undefined
      }
    },
    async unsubscribe() {
      try {
        await (await (await existing())?.pushManager.getSubscription())?.unsubscribe()
      } catch {
        // Nothing to unsubscribe from.
      }
    },
    async closeNotifications(tag) {
      try {
        for (const shown of (await (await existing())?.getNotifications({ tag })) ?? [])
          shown.close()
      } catch {
        // No worker: nothing was shown.
      }
    },
  }
}
