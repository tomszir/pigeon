// What the service worker does with a push (ADR-0068, What the worker does): it runs the bell's
// checks (checkBell, @pigeon/core) against the table the page wrote, and always shows something,
// since iPhone revokes a subscription that shows nothing and Chrome shows its own text. Five junk
// pushes in a day and it unsubscribes, says so, and leaves a flag for the page to start afresh.
// It never opens a letter, never touches Olm state, and moves no cursor. A friend's letter says
// "You have a letter from <name>", a group's (#314) "New letter in <group>", and tapping a
// letter's notice opens its chat.
import { type BellVerdict, type Crypto, checkBell, type SealCrypto } from '@pigeon/core'
import {
  bellSpaces,
  isPushTable,
  PUSH_KEYS,
  PUSH_TABLE,
} from '../apps/messenger/service/push-table.ts'
import { isStoredSealingKey, sealerFor } from '../platform/crypto/seal-crypto.ts'
import type { Store } from '../platform/storage/storage.ts'

const DAY = 24 * 60 * 60 * 1000
/** Junk pushes in a day that turn push off. */
export const JUNK_LIMIT = 5
/** How long a shown bell is remembered, to tell a repeat: a push can be held a day. */
const SHOWN_MS = 3 * DAY
/** Shown bells remembered at most. */
const MAX_SHOWN = 500

export const WORKER_KEYS = {
  /** Shown bells' keys, with when. */
  shown: 'pushShown',
  /** When each junk push of the last day came. */
  junk: 'pushJunk',
} as const

/** What a notification says. Never what was written, never a count. */
export const NOTICE = {
  plain: 'Pigeon: new mail',
  invite: 'Someone asked to be friends',
  off: 'Pigeon turned notifications off',
  offBody: 'Open it to turn them on.',
  /** A friend's letter, by the name you call them. */
  letterFrom: (name: string) => `You have a letter from ${name}`,
  /** A group's letter, by the group's name, whoever in it wrote. */
  letterIn: (group: string) => `New letter in ${group}`,
} as const

export interface Notice {
  readonly title: string
  readonly body?: string
  /** A space or sender id, so a repeat replaces it. */
  readonly tag: string
  /** For a letter: the chat Pigeon opens when the notice is tapped, a bell's `space`. */
  readonly open?: string
  /** Shown without sound: a Pigeon window is on screen, or it repeats one shown. */
  readonly silent: boolean
}

export interface WorkerDeps {
  readonly store: Store
  /** This device's sealing key, the page's own (the sealer is made from it). */
  readonly crypto: Crypto
  readonly seal: SealCrypto
  readonly now: () => number
  /** A Pigeon window is visible now. */
  readonly visible: () => Promise<boolean>
  readonly show: (notice: Notice) => Promise<void>
  /** Ends this browser's subscription. */
  readonly unsubscribe: () => Promise<void>
}

const recordOf = (value: unknown): Record<string, number> => {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, number> = {}
  for (const [key, at] of Object.entries(value)) if (typeof at === 'number') out[key] = at
  return out
}

const timesOf = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((at): at is number => typeof at === 'number') : []

/** The notice a verdict shows: a name, plain text, or (for junk) plain text too. */
export function noticeOf(verdict: BellVerdict, silent: boolean): Notice {
  if (verdict.show === 'name')
    return {
      // A friend's chat is named for them, a group's for the group: a writer only a group has.
      title:
        verdict.writer === undefined
          ? NOTICE.letterFrom(verdict.name)
          : NOTICE.letterIn(verdict.name),
      tag: verdict.tag,
      open: verdict.tag,
      silent: silent || verdict.repeat,
    }
  if (verdict.show === 'plain')
    return {
      title: verdict.why === 'invite' ? NOTICE.invite : NOTICE.plain,
      tag: verdict.tag,
      ...(verdict.why === 'invite' ? {} : { open: verdict.tag }),
      silent: silent || verdict.repeat,
    }
  return { title: NOTICE.plain, tag: 'pigeon', silent }
}

/** One push, from its bytes to what's shown. Returns the verdict, for tests and the log. */
export async function handlePush(
  deps: WorkerDeps,
  data: Uint8Array | undefined,
): Promise<BellVerdict | undefined> {
  const { store } = deps
  const now = deps.now()
  const [table, sealing, silent] = await Promise.all([
    store.get(PUSH_TABLE),
    // The page's SEALING_KEY (app/start-messenger.ts): the worker uses it where it lies.
    store.get('sealingKey'),
    deps.visible(),
  ])
  // Nothing to check it against: push is turning off, or the page hasn't written the table yet.
  if (!isPushTable(table) || !isStoredSealingKey(sealing)) {
    await deps.show({ title: NOTICE.plain, tag: 'pigeon', silent })
    return undefined
  }
  const shown = recordOf(await store.get(WORKER_KEYS.shown))
  // A push with no payload is no bell: junk, as any that doesn't open.
  const verdict = await checkBell(
    deps.crypto,
    deps.seal,
    sealerFor(sealing),
    data ?? new Uint8Array(),
    {
      to: table.to,
      now,
      spaces: bellSpaces(table),
      names: table.names,
      shown: (key) => Object.hasOwn(shown, key),
    },
  )
  if (verdict.show !== 'junk') {
    await deps.show(noticeOf(verdict, silent))
    const kept = Object.entries({ ...shown, [verdict.key]: now })
      .filter(([, at]) => at > now - SHOWN_MS)
      .sort(([, a], [, b]) => b - a)
      .slice(0, MAX_SHOWN)
    await store.set(WORKER_KEYS.shown, Object.fromEntries(kept))
    return verdict
  }
  const junk = [...timesOf(await store.get(WORKER_KEYS.junk)).filter((at) => at > now - DAY), now]
  if (junk.length < JUNK_LIMIT) {
    await store.set(WORKER_KEYS.junk, junk)
    await deps.show(noticeOf(verdict, silent))
    return verdict
  }
  // The old endpoint is gone at every Lighthouse at once; the page makes a new one when opened.
  await deps.unsubscribe()
  await store.set(WORKER_KEYS.junk, [])
  await store.set(PUSH_KEYS.junked, true)
  await deps.show({ title: NOTICE.off, body: NOTICE.offBody, tag: 'pigeon-off', silent })
  return verdict
}
