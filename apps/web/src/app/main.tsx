import type { Invite } from '@pigeon/core'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { IncomingInvite } from '../apps/messenger/add-friend/add-friend.tsx'
import { createBrowserBack } from '../platform/back/browser-back.ts'
import { BackContext } from '../ui/back/back.ts'
import '../ui/tokens.css'
import type { Messenger } from '../apps/messenger/service/messenger.ts'
import { copyText } from '../platform/clipboard/browser-clipboard.ts'
import { browserClock } from '../platform/clock/browser-clock.ts'
import { createBrowserPush } from '../platform/push/browser-push.ts'
import { createBrowserStore } from '../platform/storage/browser-storage.ts'
import type { Store } from '../platform/storage/storage.ts'
import { browserTabLock } from '../platform/tab-lock/tab-lock.ts'
import { createShell } from '../shell/shell/shell.tsx'
import { brandIcon, tangoIcon } from '../ui/icons/icons.ts'
import { MessageBox } from '../ui/message-box/message-box.tsx'
import { takeDeviceLinkFromAddress, takeInviteFromAddress } from './address-invite.ts'
import { createBrowserEnv, deviceName, loadFonts, needsHomeScreen } from './browser-env.ts'
import { createPrograms } from './programs.tsx'
import { IDENTITY, startMessenger } from './start-messenger.ts'
import { watchUnsavedWork } from './unsaved-work.ts'
import { watchForUpdates } from './update-check.ts'
import { createPendingReload, onNewerVersion } from './update-reload.ts'
import { rememberVersion, updatedSinceLastVisit } from './whats-new.ts'

const root = document.getElementById('root')
if (root === null) throw new Error('index.html is missing #root')

await loadFonts()

// Pigeon draws its own menus; the browser's only shows where you can type or select text,
// so Copy and Paste still work there (docs/design.md, "Friends").
document.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('input, textarea, [contenteditable], [data-selectable]') != null) return
  event.preventDefault()
})

render(() => {
  // Before the invite is read, so its own entry in the history is marked first.
  const back = createBrowserBack()
  const env = createBrowserEnv()
  const { api, Shell } = createShell(env)
  const [messenger, setMessenger] = createSignal<Messenger | undefined>(undefined)
  const [problem, setProblem] = createSignal<string | undefined>(undefined)
  const homeScreen = needsHomeScreen()
  const incoming = takeInviteFromAddress()
  // A link from Link a Device on your other device.
  const linking = takeDeviceLinkFromAddress()
  const programs = createPrograms(
    api,
    env,
    {
      messenger,
      problem,
      copyText,
      sleep: browserClock.sleep,
      // Linked: start again as the identity this device now speaks for.
      restart: () => location.reload(),
      startOver: (target) => startOver(target),
    },
    homeScreen,
  )

  if (linking !== undefined) programs.openJoinDevice(linking)

  const showInvite = (invite: IncomingInvite | undefined) => {
    if (invite === undefined) return
    programs.openMessenger()
    programs.openAddFriend(invite)
  }
  // A link followed in a tab where Pigeon is already open only changes the hash. Listening from
  // the start catches one followed while the Messenger is still starting: Add a Friend says so
  // until it's ready.
  window.addEventListener('hashchange', () => {
    showInvite(takeInviteFromAddress())
    const device = takeDeviceLinkFromAddress()
    if (device !== undefined) programs.openJoinDevice(device)
  })

  // After an update, a returning visitor is told once, in place of the welcome.
  // It waits before the Messenger starts, which makes the identity a first visit lacks.
  const tellWhatsNew = async (store: Store) => {
    const version = __PIGEON_VERSION__
    if (!(await updatedSinceLastVisit(store, version)) || incoming !== undefined) return
    api.notify({
      title: "What's new",
      icon: brandIcon('pigeon-16'),
      body: `Pigeon was updated to ${version}. See what's new?`,
      onClick: programs.openChangelog,
    })
    await rememberVersion(store, version)
  }

  // A tab keeps the code it loaded, so a long-open one asks the site now and then whether a newer
  // Pigeon is out and reloads into it, when nothing would be lost (text being typed, a pairing, a
  // link or a recovery under way, a message still being saved or a letter going out) and the tab
  // is hidden or has been left alone for a little. tellWhatsNew then says so after the reload.
  // Where the browser keeps nothing, a reload forgets the visitor, so the tab says an update is
  // out and leaves the reload to them. It also runs in a tab waiting behind "open in another
  // tab", which has nothing to lose.
  const UPDATED_FOR = 'pigeon.reloadedForVersion'
  const offerReload = (version: string) => {
    const open = () =>
      api.open('update-offer', {
        title: 'Pigeon update',
        icon: brandIcon('pigeon-16'),
        bounds: { x: 322, y: 200, width: 380, height: 190 },
        controls: { minimize: false },
        content: (window) => (
          <MessageBox
            kind="warning"
            buttons={[
              { label: '&Reload', onClick: () => location.reload() },
              { label: '&Not Now', isDefault: true, onClick: window.close },
            ]}
          >
            <p>Pigeon {version} is out. This tab is still running an older one.</p>
            <p>
              This browser keeps nothing for Pigeon, so reloading forgets your name, your friends
              and your chats here.
            </p>
          </MessageBox>
        ),
      })
    api.notify({
      title: 'Pigeon update',
      icon: brandIcon('pigeon-16'),
      body: `Pigeon ${version} is out. Reloading this tab forgets this Pigeon. See your options?`,
      onClick: open,
    })
  }
  const watchForNewVersion = (persistent: boolean) => {
    const work = watchUnsavedWork({
      isOpen: api.isOpen,
      // Forgetting this Pigeon to link it elsewhere reloads by itself when it's done.
      inFlight: () => messenger()?.inFlight() === true || startingOver !== undefined,
    })
    const pending = createPendingReload({
      current: __PIGEON_VERSION__,
      isBusy: work.isBusy,
      isQuiet: work.isQuiet,
      reload: () => location.reload(),
      // Session storage outlives the reload but not the tab.
      attempted: {
        get: () => {
          try {
            return sessionStorage.getItem(UPDATED_FOR) ?? undefined
          } catch {
            return undefined
          }
        },
        // Throws where it can't be kept, and then the tab doesn't reload.
        set: (version) => sessionStorage.setItem(UPDATED_FOR, version),
      },
    })
    watchForUpdates({
      current: __PIGEON_VERSION__,
      fetch: (input, init) => fetch(input, init),
      onNewer: onNewerVersion({ persistent, pending, offer: offerReload }),
    })
  }

  // On an iPhone in a Safari tab, once: storage lasts 7 days there.
  const HINTED = 'homeScreenHinted'
  const hintHomeScreen = async (store: Store) => {
    if (!homeScreen || (await store.get(HINTED)) === true) return
    api.notify({
      title: 'Keep Pigeon on this iPhone',
      icon: tangoIcon('dialog-warning', 16),
      body: 'Safari forgets Pigeon after 7 days away. Add it to your Home Screen to keep your friends. How?',
      onClick: programs.openHomeScreen,
    })
    await store.set(HINTED, true)
  }

  // Relay-only fails closed: no relay means no connections, and the visitor is told why. A
  // reconnect joins many rooms, so it's said once a minute at most.
  let saidNoRelay = 0
  const sayNoRelay = () => {
    if (Date.now() - saidNoRelay < 60_000) return
    saidNoRelay = Date.now()
    api.notify({
      title: 'The relay can’t be reached',
      icon: tangoIcon('dialog-warning', 16),
      body: 'Always go through the relay is on, so Pigeon won’t connect to friends directly. Turn it off in Settings, Connection, to connect without it.',
    })
  }

  // pagehide fires for closing, reloading and navigating away, including on phones.
  window.addEventListener('pagehide', () => messenger()?.goodbye())

  const stopMessenger = async () => {
    const running = messenger()
    setMessenger(undefined)
    running?.goodbye()
    await running?.close()
  }

  // One tab at a time: another tab's Pigeon is the same device, so this one
  // waits behind a screen that says so, and "Use Pigeon Here" moves Pigeon over.
  const ELSEWHERE = 'Pigeon is open in another tab.'
  const lock = browserTabLock(async () => {
    // Forgetting this Pigeon finishes, reload and all, before another tab may have it.
    if (startingOver !== undefined) await startingOver.catch(() => undefined)
    await stopMessenger()
    setProblem('Pigeon moved to another tab.')
    offerHere('Pigeon moved to another tab')
  })
  let storage: { readonly store: Store; readonly persistent: boolean } | undefined
  const offerHere = (title: string) =>
    api.setScreen({
      kind: 'notice',
      title,
      text: 'Only one tab runs Pigeon at a time, so this one can’t be used. Go back to the other tab, or use Pigeon here instead.',
      buttons: [
        {
          label: '&Use Pigeon Here',
          isDefault: true,
          onClick: () => {
            api.setScreen(undefined)
            void lock.takeOver().then(() => {
              setProblem(undefined)
              if (storage !== undefined) void run(storage, false)
            })
          },
        },
      ],
    })

  // Pigeon failed while starting: say so over the whole screen, with the error for a report,
  // and the two ways out: try again, or forget this browser's Pigeon and start over.
  const cantStart = (error: unknown) => {
    const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const forget = async () => {
      // The push subscription goes too: its endpoint answers 410 at every Lighthouse.
      await createBrowserPush().unsubscribe()
      await storage?.store.clear()
      location.reload()
    }
    const sure = () =>
      api.setScreen({
        kind: 'error',
        title: 'Start over in this browser?',
        text: 'This forgets everything Pigeon keeps in this browser: its key, your friends and your chats. Your other devices and your friends keep theirs. If this is your only device, you can bring your Pigeon back afterwards with your recovery key or an exported file.',
        buttons: [
          { label: '&Forget and Start Over', onClick: () => void forget() },
          { label: '&Back', isDefault: true, onClick: show },
        ],
      })
    const show = () =>
      api.setScreen({
        kind: 'error',
        title: 'Pigeon couldn’t start',
        text: 'Something in this browser’s copy of Pigeon stopped it starting. Your friends and chats are still here. Try again, or, if it keeps happening, start over.',
        details,
        buttons: [
          { label: '&Try Again', isDefault: true, onClick: () => location.reload() },
          { label: '&Start Over...', onClick: sure },
        ],
      })
    show()
  }

  // "Make This a New Device" on a copied profile, or leaving this Pigeon for another:
  // forget everything here and link it again, to the other one's code if there is one.
  const JOIN_ON_START = 'joinOnStart'
  const isInvite = (value: unknown): value is Invite =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Invite).secret === 'string' &&
    (((value as Invite).via === 'code' &&
      typeof (value as { nameplate?: unknown }).nameplate === 'string') ||
      ((value as Invite).via === 'link' && typeof (value as Invite).fingerprint === 'string'))
  let startingOver: Promise<void> | undefined
  const startOver = (target?: Invite) => {
    // Only the tab running Pigeon may forget it; one that let go would clear another's store.
    if (storage === undefined || messenger() === undefined || startingOver !== undefined)
      return Promise.resolve()
    startingOver = forgetAndLink(storage, target)
    return startingOver
  }
  const forgetAndLink = async (opened: NonNullable<typeof storage>, target?: Invite) => {
    await stopMessenger()
    await createBrowserPush().unsubscribe()
    await opened.store.clear()
    const join =
      target === undefined
        ? true
        : target.via === 'code'
          ? { via: target.via, nameplate: target.nameplate, secret: target.secret }
          : { via: target.via, secret: target.secret, fingerprint: target.fingerprint }
    await opened.store.set(JOIN_ON_START, join)
    location.reload()
  }

  const run = async (opened: NonNullable<typeof storage>, first: boolean) => {
    if (first) {
      await tellWhatsNew(opened.store).catch((error: unknown) => console.error(error))
      if (opened.persistent)
        await hintHomeScreen(opened.store).catch((error: unknown) => console.error(error))
    }
    // Also when Pigeon moves here from another tab after the reload: whichever tab runs it first.
    const join = await opened.store.get(JOIN_ON_START)
    if (join !== undefined) {
      await opened.store.delete(JOIN_ON_START)
      // Chosen before leaving: Link was pressed already, so it isn't asked again.
      programs.openJoinDevice(isInvite(join) ? join : undefined, true)
    }
    const started = await startMessenger(programs.messengerEvents, opened, sayNoRelay, deviceName())
    if (!started.ok) {
      setProblem(started.problem)
      return
    }
    setMessenger(started.messenger)
    if (!first) return
    if (!started.persistent)
      api.notify({
        title: 'Pigeon will forget you',
        icon: tangoIcon('dialog-warning', 16),
        body: 'This browser won’t let Pigeon store anything, so your name and friends last only until you close the tab.',
      })
    showInvite(incoming)
  }

  void createBrowserStore()
    .then(async (opened) => {
      storage = opened
      watchForNewVersion(opened.persistent)
      if (!(await lock.tryHold())) {
        setProblem(ELSEWHERE)
        offerHere('Pigeon is open in another tab')
        return
      }
      await welcomeIfFirst(opened.store)
      await run(opened, true)
    })
    .catch((error: unknown) => {
      setProblem('Pigeon couldn’t start in this browser.')
      cantStart(error)
      console.error(error)
    })

  /**
   * The first time Pigeon opens in this browser (no identity yet): Read Me, and a balloon saying
   * where to start. After that Pigeon opens straight to the desktop, as anyone's computer does.
   */
  async function welcomeIfFirst(store: Store) {
    if ((await store.get(IDENTITY)) !== undefined) return
    // On the Pocket, Today stays the first screen: the balloon points to Read Me instead.
    if (incoming === undefined && linking === undefined && !api.onPhone()) programs.openReadme()
    api.notify({
      title: 'Welcome to Pigeon',
      icon: tangoIcon('dialog-information', 16),
      body:
        incoming === undefined
          ? 'Have a look at Read Me.txt first, or open Pigeon Messenger to add a friend.'
          : 'Someone sent you an invite. Pigeon is asking them who they are.',
    })
  }

  return (
    <BackContext.Provider value={back}>
      <Shell {...programs} />
    </BackContext.Provider>
  )
}, root)
