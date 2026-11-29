// The Messenger's state: who you are, your friends, your chats, and a pair session per friend.
// It reads and writes storage, runs core's protocol over the transport, and exposes Solid state
// the windows draw. Everything it touches comes in through platform interfaces. Friends meet in
// rooms named from their pair secret, renamed each UTC day; friends from before the secret move
// there the next time they meet.
import {
  avatarFor,
  bindSealingKey,
  type ChatLog,
  type ClientError,
  CODE_RANDOM_BYTES,
  type CodeRequest,
  type Crypto,
  canonicalBytes,
  cleanHandle,
  compareMarks,
  type DeviceLog,
  deviceLogHead,
  deviceState,
  emptyLog,
  encodeDeviceLink,
  encodeInstance,
  encodeInviteLink,
  encodePairSecret,
  entryKey,
  err,
  everDevices,
  fingerprint,
  formatCode,
  hostInvite,
  hostLink,
  INSTANCE_BYTES,
  INVITE_LIFETIME_MS,
  type Invite,
  isDeviceLog,
  isLighthouseAddress,
  isOwnCode,
  isPairSecret,
  isPublicLighthouseUrl,
  isTailLog,
  type Json,
  type Letter,
  type LighthouseAddress,
  type LighthouseClient,
  type LighthouseSoftware,
  type LinkRequest,
  type LiveCode,
  type LogEntry,
  laterMark,
  linkId,
  MAX_HANDLE_LENGTH,
  MAX_PERSONAL_MESSAGE_LENGTH,
  MAX_WRONG_TRIES,
  markOf,
  type NewFriend,
  newCode,
  type OpenStep,
  oldIncarnation,
  openInvite,
  PAIR_SECRET_BYTES,
  type PairEvent,
  type PairSession,
  type Pake,
  type PeerId,
  type ProfileChange,
  pairRoom,
  pairRoomOn,
  type ReadMark,
  type Rekey,
  type Result,
  type RoomName,
  readRekey,
  rekeyBody,
  removalsOf,
  requestKey,
  type SealCrypto,
  type Sealer,
  type SealingKey,
  type SharedOp,
  type SharedView,
  type Signer,
  SPACE_MAIL_KIND,
  type SpaceMailIn,
  SYNC_MAIL_KIND,
  sealingKeyToKeep,
  selfRoomsAt,
  startPairSession,
  syncCounts,
  type Transport,
  unreadAfter,
  untilPairDaysChange,
  utcDay,
  verifyDeviceLog,
  verifyRekey,
  verifySealingKey,
} from '@pigeon/core'
import { batch, createSignal } from 'solid-js'
import { createStore, produce } from 'solid-js/store'
import type { Clock } from '../../../platform/clock/clock.ts'
import type { PushDevice, PushKey } from '../../../platform/push/push.ts'
import type { Store } from '../../../platform/storage/storage.ts'
import type { Wake } from '../../../platform/wake/wake.ts'
import type { ChatState, Page } from './chat-sync.ts'
import { createDataSync } from './data-sync.ts'
import { DEVICE_KEYS, loadDevices } from './devices.ts'
import {
  cardOf,
  type FriendCard,
  fateOf,
  knowsOnTake,
  MAX_WAITING_CARDS,
  readCard,
  renewsOnTake,
} from './friend-cards.ts'
import { createFriends, type FriendStore, nameOf } from './friends.ts'
import { createGroupLetters, type GroupDelivery, type GroupLetters } from './group-letters.ts'
import {
  createGroupSpaces,
  type GroupLetter,
  type GroupSource,
  type GroupSpaces,
  groupIdOf,
  groupKey,
} from './group-spaces.ts'
import { createIdentityMoves } from './identity-moves.ts'
import {
  type InviteLinks,
  type LinkFriend,
  loadInviteLinks,
  type OpenedLink,
} from './invite-links.ts'
import { createLetters, type Letters } from './letters.ts'
import { createMailSchedule, MAIL_AFTER_SEND_MS } from './mail-schedule.ts'
import { createMailWaits } from './mail-waits.ts'
import { createMailbox, type Mailbox, type Recipient, type Source } from './mailbox.ts'
import type {
  CodeAsk,
  FriendView,
  LinkingState,
  MessengerEvents,
  Note,
  OpenedInvite,
} from './messenger.ts'
import { createPush, type Push, type Ringing } from './push.ts'
import { PUSH_TABLE, type PushTable } from './push-table.ts'
import { createRecipients, groupOfLetter } from './recipients.ts'
import {
  begin,
  consider,
  fetchSecrets,
  heardFrom,
  heldBefore,
  isReplacing,
  mailSecret,
  needsReplacing,
  priorWinner,
  propose,
  proposerGone,
  roomSecrets,
  type SecretState,
  type Sender,
  settle,
  winner,
} from './rekeys.ts'
import { createRoomPlaces } from './rooms.ts'
import { type LighthousesChange, readSelfNews, selfNewsBody } from './self-mail.ts'
import { loadSharedLog, SYNC_WAIT_MS } from './shared-log.ts'
import { createSpaces, type PairSpace, pairRooms } from './spaces.ts'
import {
  bundleFriends,
  type FarewellRecord,
  type FriendRecord,
  type HostedInvite,
  isChatLog,
  isHostedInvite,
  isMailBook,
  isMessengerSettings,
  isProfile,
  KEYS,
  type MailBook,
  type MessengerSettings,
  type Profile,
  splitBlockedRecords,
  splitFarewells,
  splitFriendRecords,
} from './stored.ts'
import { createYourData } from './your-data.ts'

/** How long a "typing" lasts without a refresh (spaces.ts says how often it's refreshed). */
export const TYPING_EXPIRES_MS = 6000

export interface MessengerDeps {
  readonly crypto: Crypto
  readonly signer: Signer
  readonly store: Store
  readonly transport: Transport
  readonly clock: Clock
  /**
   * When the person may have come back or the network returned (a tab shown, a window focused,
   * a connection restored): mail is looked for then rather than at the next check. Without it,
   * only the timers and sending look.
   */
  readonly wake?: Wake | undefined
  /** Whether Pigeon is on screen: a wait for mail whose connection drops is opened again only then. */
  readonly visible?: (() => boolean) | undefined
  readonly random: (length: number) => Uint8Array
  /** The key exchange live codes run: SPAKE2, in the browser. */
  readonly pake: Pake
  /** The page address invite links start with: "https://pigeon.tomszir.com/". */
  readonly inviteBase: string
  /** What to call this device in My Devices when it's linked: "Firefox on Linux". */
  readonly deviceName?: string
  readonly events?: MessengerEvents
  /**
   * This device's sealing key and the sealing it does, for mail sealed to devices. Without it
   * the Messenger says no key and seals nothing, as before Lighthouses.
   */
  readonly seal?: { readonly crypto: SealCrypto; readonly sealer: Sealer } | undefined
  /** The Lighthouses a Pigeon uses until it's told otherwise: the official ones. */
  readonly lighthouses?: readonly LighthouseAddress[] | undefined
  /**
   * A client for a Lighthouse (one each; the Messenger keeps them). Without it, or without
   * `seal`, no mail goes through Lighthouses and goodbyes wait to be said in person.
   */
  readonly lighthouseClient?: ((address: LighthouseAddress) => LighthouseClient) | undefined
  /**
   * Push while Pigeon is closed (ADR-0068): the browser's push, and the push key it signs VAPID
   * tokens with. Without it, or without mail, push isn't offered.
   */
  readonly push?:
    | {
        readonly device: PushDevice
        readonly newKey: () => Promise<PushKey>
        readonly sign: (key: PushKey, endpoint: string, now: number) => Promise<string[]>
      }
    | undefined
}

const DEFAULT_PROFILE: Profile = { handle: '', status: 'online', message: '' }
const DAY_MS = 24 * 60 * 60 * 1000

/** A friend's pair secret as rekeys.ts sees it; none for a friend not yet given one. */
function secretState(record: FriendRecord): SecretState | undefined {
  const { secret, sealed, replacing, prior, renew, begun } = record
  return secret === undefined ? undefined : { secret, sealed, replacing, prior, renew, begun }
}

export const inviteLink = (base: string, code: LiveCode, fingerprint: string): string =>
  `${base}#${encodeInviteLink(code, fingerprint)}`

/** How far ahead of this device's clock another of yours may stamp a name. */
export const PROFILE_CLOCK_SLACK_MS = 24 * 60 * 60 * 1000

/** How long a link code is shown before it lapses. */
export const LINK_LIFETIME_MS = 10 * 60 * 1000

/**
 * The most a new device can be handed: what fits one sealed letter (at most a Lighthouse's
 * 64 KB blob, which base64 makes a third bigger), with room for the add about to be signed.
 */
export const MAX_LINK_BUNDLE_BYTES = 44 * 1024

export async function createMessenger(deps: MessengerDeps) {
  const { crypto, signer, store, clock } = deps
  const events = deps.events ?? {}
  // What acting on a removal keeps, declared before anything waits: a device log can arrive, and
  // be acted on, while the rest of this is still being set up.
  /** The removals already acted on here; read from storage further down. */
  let removalsSeen: Set<PeerId> | undefined
  /** `mail:space` letters a look left for later: not taken, so not receipted or dropped. */
  const spaceLeft = new WeakSet<Letter>()
  /** Acting on removals, one run at a time. */
  let acting: Promise<unknown> = Promise.resolve()
  /** Group spaces, once loaded below; told of every friend's device log that changes. */
  let groupsReady: GroupSpaces | undefined
  const devices = await loadDevices({
    crypto,
    signer,
    store,
    clock,
    onFriendLog: (log) => void groupsReady?.logChanged(log).catch(() => undefined),
  })
  /** The identity you are: your first device's key, on every device. */
  const self = devices.self

  const storedSettings = await store.get(KEYS.settings)
  const [settings, setSettings] = createSignal<MessengerSettings>(
    isMessengerSettings(storedSettings) ? storedSettings : { relayOnly: false },
  )
  /** Every room, pair and invite alike, joined the way the settings say. */
  const transport: Transport = {
    join: (name, options = {}) =>
      deps.transport.join(name, settings().relayOnly ? { ...options, relayOnly: true } : options),
  }
  const newSecret = () => encodePairSecret(deps.random(PAIR_SECRET_BYTES))

  // A copied profile: this run's id goes in every hello, and our own key heard
  // from another run means this device is open somewhere else too.
  const instance = encodeInstance(deps.random(INSTANCE_BYTES))
  const [twin, setTwin] = createSignal(false)
  const twinOptions = {
    instance,
    onTwin: () => {
      if (twin()) return
      setTwin(true)
      events.onTwin?.()
    },
  }

  const [checkDevices, setCheckDevices] = createSignal(
    (await store.get(KEYS.checkDevices)) === true,
  )

  const storedProfile = await store.get(KEYS.profile)
  // A name saved before names were checked may hold characters a name may not; they're taken out,
  // and a name with nothing left is asked for again.
  const [profile, setProfileSignal] = createSignal<Profile>(
    isProfile(storedProfile)
      ? { ...storedProfile, handle: cleanHandle(storedProfile.handle) }
      : DEFAULT_PROFILE,
  )
  const storedChangedAt = await store.get(KEYS.profileChangedAt)
  let profileChangedAt =
    typeof storedChangedAt === 'number' && Number.isSafeInteger(storedChangedAt)
      ? storedChangedAt
      : 0
  /** Your name and personal message for your other devices, once either has been changed. */
  const profileChange = () =>
    profileChangedAt === 0 || profile().handle === ''
      ? undefined
      : { handle: profile().handle, message: profile().message, changedAt: profileChangedAt }
  const selfFingerprint = await fingerprint(crypto, self)

  // Mail sealed to devices: this device's sealing key, signed by it, and where to leave mail
  // for this Pigeon, both said in every hello; and what friends' devices said of theirs.
  const ownSealing =
    deps.seal === undefined ? undefined : await bindSealingKey(signer, deps.seal.sealer)
  const storedLighthouses = await store.get(KEYS.lighthouses)
  const [lighthouses, setLighthousesSignal] = createSignal<readonly LighthouseAddress[]>(
    Array.isArray(storedLighthouses) && storedLighthouses.every(isLighthouseAddress)
      ? storedLighthouses
      : (deps.lighthouses ?? []),
  )
  const storedLighthousesAt = await store.get(KEYS.lighthousesChangedAt)
  let lighthousesChangedAt =
    typeof storedLighthousesAt === 'number' && Number.isSafeInteger(storedLighthousesAt)
      ? storedLighthousesAt
      : 0
  // A list changed before your devices shared theirs has no time: it counts as changed now, and
  // is said to your other devices once this Pigeon is running, so it isn't lost to theirs.
  const unsharedLighthouses =
    lighthousesChangedAt === 0 &&
    Array.isArray(storedLighthouses) &&
    storedLighthouses.every(isLighthouseAddress)
  if (unsharedLighthouses) {
    lighthousesChangedAt = clock.now()
    await store.set(KEYS.lighthousesChangedAt, lighthousesChangedAt)
  }
  /** Your Lighthouse list for your other devices, once it's been changed from the default. */
  const lighthousesChange = (): LighthousesChange | undefined =>
    lighthousesChangedAt === 0 || lighthouses().length === 0
      ? undefined
      : { list: lighthouses(), changedAt: lighthousesChangedAt }
  const mailOptions = { sealing: () => ownSealing, lighthouses }
  const mailBooks = new Map<PeerId, MailBook>()
  async function mailBook(id: PeerId): Promise<MailBook> {
    const known = mailBooks.get(id)
    if (known !== undefined) return known
    const stored = await store.get(KEYS.mailBook(id))
    const book = isMailBook(stored) ? stored : { keys: {}, lighthouses: [] }
    mailBooks.set(id, book)
    return book
  }
  /**
   * A device of `id`'s said its sealing key or Lighthouses: the newest is kept. True when the
   * sealing key is one this device didn't have.
   */
  let keysQueue: Promise<unknown> = Promise.resolve()
  function heardKeys(id: PeerId, event: Extract<PairEvent, { type: 'keys' }>): Promise<boolean> {
    // One at a time, so two heard together (in the self room and by mail) both stick.
    const next = keysQueue.then(() => keepKeys(id, event))
    keysQueue = next.catch(() => undefined)
    return next
  }
  async function keepKeys(
    id: PeerId,
    event: Extract<PairEvent, { type: 'keys' }>,
  ): Promise<boolean> {
    const book = await mailBook(id)
    const keys =
      event.sealing === undefined
        ? book.keys
        : { ...book.keys, [event.device]: sealingKeyToKeep(book.keys[event.device], event.sealing) }
    const next: MailBook = { keys, lighthouses: event.lighthouses ?? book.lighthouses }
    if (JSON.stringify(next) === JSON.stringify(book)) return false
    mailBooks.set(id, next)
    await store.set(KEYS.mailBook(id), next)
    return JSON.stringify(keys[event.device]) !== JSON.stringify(book.keys[event.device])
  }

  /**
   * Whether this Pigeon may connect to a Lighthouse, whoever named it. Connecting shows it your
   * IP address, and points your browser at its host. One you chose is always fine: on your list,
   * on the list your other devices said, or an official one. Anyone else's is reached only at a
   * public wss:// address, never a private, loopback or link-local one on your own network, and
   * not at all while relay-only is on, since its operator would see the IP the relay hides.
   */
  function mayReach(address: LighthouseAddress): boolean {
    const chosen = [
      ...lighthouses(),
      ...(deps.lighthouses ?? []),
      ...(mailBooks.get(self)?.lighthouses ?? []),
    ]
    // Only the same URL: another path on the same host can be someone else's service behind it.
    if (chosen.some((other) => other.url === address.url)) return true
    return !settings().relayOnly && isPublicLighthouseUrl(address.url)
  }

  // Mail through Lighthouses, when this Pigeon can seal and reach them.
  const lighthouseClients = new Map<string, LighthouseClient>()
  /** The address each client is for, so the ones relay-only refuses can be closed. */
  const clientAddresses = new Map<string, LighthouseAddress>()
  /** The same clients unchecked, for a Lighthouse you're choosing in Network. */
  const chosenClients = new Map<string, LighthouseClient>()
  const makeClient = deps.lighthouseClient
  /**
   * One client per key, URL and pass: an address a friend names never takes over yours. Each
   * call is checked against `mayReach` as it's made, so a Lighthouse that stops being one this
   * Pigeon may reach (relay-only turned on) isn't contacted again; refused, it's unreachable.
   */
  function lighthouseClient(address: LighthouseAddress): LighthouseClient | undefined {
    if (makeClient === undefined) return undefined
    const key = `${address.id} ${address.url} ${address.pass ?? ''}`
    let client = lighthouseClients.get(key)
    if (client === undefined) {
      const inner = makeClient(address)
      chosenClients.set(key, inner)
      clientAddresses.set(key, address)
      client = {
        hello: () => (mayReach(address) ? inner.hello() : Promise.resolve(err('unreachable'))),
        request: (request) =>
          mayReach(address) ? inner.request(request) : Promise.resolve(err('unreachable')),
        close: () => inner.close(),
      }
      lighthouseClients.set(key, client)
    }
    return client
  }
  const mailbox: Mailbox | undefined =
    deps.seal === undefined || makeClient === undefined
      ? undefined
      : createMailbox({
          crypto,
          seal: deps.seal.crypto,
          sealer: deps.seal.sealer,
          signer,
          self,
          store,
          now: clock.now,
          random: deps.random,
          client: (address) => lighthouseClient(address) as LighthouseClient,
          // The current epoch's length, as a group member compares it (`takeSpaceMail`).
          head: () => deviceLogHead(devices.own()),
          stopped: () => closed,
          lighthousesOf: async (id) =>
            friend(id) === undefined
              ? []
              : ((await recipient(id, friendMailSecret(id)))?.lighthouses ?? []),
          listOf: (letter) => listNow(letter),
          onRead: (lighthouse, looked) => {
            mailWaits.looked(lighthouse, looked)
            if (looked.complete) readToEnd.push(lighthouse)
          },
          onReceipt: (sender, id) => {
            void letters?.receipted(sender, id).catch(() => undefined)
            void groupLetters?.receipted(sender, id).catch(() => undefined)
          },
          onStored: (to, id, where) => {
            void letters?.stored(to, id, where).catch(() => undefined)
            void groupLetters?.stored(to, id, where).catch(() => undefined)
          },
        })
  /** Messages left at friends' Lighthouses while they're away, once friends are loaded. */
  let letters: Letters | undefined
  /** A group's messages left at each member's Lighthouses, once groups are loaded. */
  let groupLetters: GroupLetters | undefined
  /** This look's Lighthouses that it read to the end: push registers only at those. */
  let readToEnd: LighthouseAddress[] = []
  /** Push while Pigeon is closed, where the browser has it and mail goes through Lighthouses. */
  const push: Push | undefined =
    deps.push === undefined || mailbox === undefined
      ? undefined
      : createPush({
          store,
          device: deps.push.device,
          crypto,
          now: clock.now,
          random: deps.random,
          client: (address) => lighthouseClient(address),
          lighthouses: () => lighthouses(),
          // Relay-only off, and this device still on your list.
          allowed: () => !settings().relayOnly && devices.status() === 'active',
          newKey: deps.push.newKey,
          sign: deps.push.sign,
          onChange: () => void writePushTable().catch(() => undefined),
        })

  /** The table last written, as JSON: one unchanged isn't written again. */
  let writtenTable: string | undefined
  /** One table write at a time, so a write still under way can't land after push turned off. */
  let tableQueue: Promise<unknown> = Promise.resolve()
  /**
   * The worker's table (push-table.ts): each friend's chat, the name shown and their devices,
   * and each group's (#314) with who each of its devices writes as, rewritten as they change.
   * None while push is off.
   */
  function writePushTable(): Promise<void> {
    const next = tableQueue.then(writeTableNow, writeTableNow)
    tableQueue = next.catch(() => undefined)
    return next
  }
  async function writeTableNow(): Promise<void> {
    if (push === undefined || closed) return
    const state = push.state()
    if (state.phase === 'off') {
      writtenTable = undefined
      await store.delete(PUSH_TABLE)
      return
    }
    const table: PushTable = {
      v: 1,
      to: self,
      names: state.names,
      spaces: [
        ...friendList()
          .filter((view) => view.removedYouAt === undefined)
          .map((view) => ({
            id: view.log.id,
            name: view.name,
            devices: [...theirDevices(view.id)],
          })),
        ...(groupsReady?.pushSpaces() ?? []),
      ],
    }
    const json = JSON.stringify(table)
    if (json === writtenTable) return
    await store.set(PUSH_TABLE, table)
    writtenTable = json
  }

  /**
   * The sources a bell can come under now (ADR-0068, Registration): each friend's pair secrets,
   * each open group's space secrets (every group's current `gen`s first), and the invite links'.
   * The look fetches these and more, but only these ring.
   */
  function ringingSources(): Source[] {
    const out: Source[] = []
    for (const view of friendList()) {
      const kept = secretState(view)
      if (kept === undefined || view.removedYouAt !== undefined) continue
      for (const secret of fetchSecrets(kept))
        out.push({ sender: view.id, secret, kinds: ['letter'] })
    }
    for (const source of groupsReady?.ringingSources() ?? [])
      out.push({ sender: undefined, secret: source.secret, kinds: ['letter'] })
    return [...out, ...(inviteLinks?.sources() ?? [])]
  }

  /**
   * What push registers now: worked out inside push's queue when it registers, so a group taken
   * in a look counts and a run that waited can't register an older snapshot.
   */
  async function ringingNow(): Promise<Ringing> {
    if (mailbox === undefined) return { key: '', prints: [] }
    const sources = ringingSources()
    return {
      key: await mailbox.ringingKey(sources),
      prints: await mailbox.tagsAhead(sources, clock.now()),
    }
  }

  /** The Lighthouses the last look read to the end: a group's change registers there. */
  let lastReadToEnd: readonly LighthouseAddress[] = []
  let pushChangePending = false
  /**
   * A group changed (a join, leave, close, `rekey`, member or device list, or name): the worker's
   * table is rewritten, and when the sources that ring moved, push registers them at once, at the
   * Lighthouses the last look read to the end, rather than at the next look. Changes that come
   * together are taken once. Only the digest is worked out first, so a change that moves no
   * source (typing, presence) signs no tags.
   */
  function groupsChangedForPush() {
    if (push === undefined || pushChangePending) return
    pushChangePending = true
    void Promise.resolve()
      .then(async () => {
        pushChangePending = false
        if (closed || push.state().phase === 'off') return
        await writePushTable()
        if (lastReadToEnd.length === 0 || mailbox === undefined) return
        const key = await mailbox.ringingKey(ringingSources())
        if (key === push.state().sources) return
        await push.looked(lastReadToEnd, ringingNow)
      })
      .catch(() => undefined)
  }

  /** Invite links through Lighthouses, once friends are loaded. */
  let inviteLinks: InviteLinks | undefined
  const { recipient, selfRecipient, listNow } = createRecipients({
    ...{ self, device: signer.id, devices, mailBook, mayReach, lighthouses },
    theirDevices: (id) => theirDevices(id),
    isFriend: (id) => friend(id) !== undefined,
    official: deps.lighthouses ?? [],
    groupResend: (space, member, secret) => {
      // Not loaded yet: the resend waits rather than goes to the devices from before.
      if (groupsReady === undefined) throw new Error('groups not loaded')
      return groupsReady.resendTo(space, member, secret)
    },
    groupLetterList: async (space, member, body) => {
      if (groupsReady === undefined) throw new Error('groups not loaded')
      const devices = groupsReady.letterReput(space, member, body)
      if (devices === 'wait') throw new Error('the group waits')
      return { devices, keys: await groupLetterKeys(space, member, devices) }
    },
  })

  /**
   * A farewell by mail counts only from a device on that friend's list as this device knows
   * it; one from a device it doesn't know yet is left, to be looked at again when it's put
   * again. From someone you've removed too, it's simply heard.
   */
  async function takeLetter(
    source: Source,
    letter: Letter,
    through: LighthouseAddress,
  ): Promise<boolean> {
    if (closed) return false
    if (letter.kind === 'rekey') return takeRekey(letter)
    // Taken in `lookAt`, with every other `mail:space` letter of the look; one left there waits
    // (on a newer device log, or a welcome's other pages), neither receipted nor dropped.
    if (letter.kind === SPACE_MAIL_KIND) return !spaceLeft.has(letter)
    if (letter.kind === 'letter') {
      // A group's chat: by whichever tags it came, it's taken by the group's rules alone.
      const group = groupOfLetter(letter.body)
      if (group !== undefined) return groupLetters?.take(group, letter, through) ?? false
      // Under a group's tags anyone in it can say they're anyone: only a group's chat counts.
      if (source.sender === undefined) return false
      if (letters === undefined) return true
      // Your own devices pass chats in `mail:sync` pages, never as letters.
      if (letter.sender === self) return true
      // Only from a device on their list, and only into a chat with them.
      if (friend(letter.sender) === undefined) return true
      if (devices.classify(letter.sender, letter.from) !== 'friend') return false
      void dataSync.seen(letter.sender).catch(() => undefined)
      return letters.take(letter.sender, letter, through)
    }
    if (letter.kind === 'self') return source.sender === self && takeSelfNews(letter)
    if (letter.kind === SYNC_MAIL_KIND)
      return source.sender === self && letter.sender === self && sharedLog.takeLetter(letter)
    if (letter.kind === 'invite' || letter.kind === 'invite-answer')
      return inviteLinks?.take(source, letter) ?? Promise.resolve(false)
    if (letter.kind !== 'farewell') return false
    const view = friend(letter.sender)
    if (view === undefined) return true
    if (devices.classify(letter.sender, letter.from) !== 'friend') return false
    if (view.removedYouAt === undefined) handlers.unfriended(letter.sender, { type: 'unfriended' })
    return true
  }

  /**
   * Leaves your other devices what changed here: your device log, name and Lighthouse list as
   * they are now, and the sealing keys of your devices, so one that was offline catches up when
   * it opens. Each takes the place of the last one still waiting. `removed`, devices a change
   * made here has just taken off your list, get the device log alone, so they hear and stop.
   * Sent in the background: nothing waits on the Lighthouses.
   */
  function tellOwnDevices(removed: readonly PeerId[] = []) {
    if (mailbox === undefined || closed || devices.status() !== 'active') return
    // Everything as it is now, before anything waits, so two sent close together each say theirs.
    const log = devices.own()
    const profile = profileChange()
    const list = lighthousesChange()
    const invites = inviteLinks?.shared()
    void (async () => {
      const keys = await ownKeys()
      const to = await selfRecipient()
      if (to !== undefined) {
        const news = { log, keys, profile, lighthouses: list, invites }
        await mailbox.send('self', to, selfNewsBody(news), { supersede: true })
      }
      const off = removed.filter((device) => !devices.isOwnOther(device))
      const gone = off.length === 0 ? undefined : await selfRecipient(off)
      // To them alone, however the list changes, until they've heard.
      if (gone !== undefined)
        await mailbox.send('self', gone, selfNewsBody({ log, keys: [] }), { fixed: true })
    })().catch(() => undefined)
  }

  /**
   * News from another of your devices. The device log in it is signed by whoever wrote it, so
   * it's merged first, whoever brought it: a device linked or removed while this one was away
   * then counts as it should. The rest counts only from a device on that list.
   */
  async function takeSelfNews(letter: Letter): Promise<boolean> {
    const news = readSelfNews(self, letter.body)
    // Nothing that could ever be taken: dropped, so it isn't fetched again.
    if (news === undefined) return true
    await takeOwnLog(news.log)
    if (closed || !devices.isOwnOther(letter.from)) return false
    if (devices.status() !== 'active') return true
    for (const key of news.keys)
      if (
        key.device !== signer.id &&
        devices.isOwnOther(key.device) &&
        (await verifySealingKey(crypto, key))
      )
        await heardKeys(self, { type: 'keys', device: key.device, sealing: key })
    if (news.profile !== undefined) await takeProfile(news.profile)
    if (news.lighthouses !== undefined) await takeLighthouses(news.lighthouses)
    if (news.invites !== undefined) await inviteLinks?.takeShared(letter.from, news.invites)
    return true
  }

  /**
   * Before any letter is taken: the device logs in your devices' news and in proposals for a
   * new secret, merged, so a removal counts for every letter fetched with it, whichever came
   * first.
   */
  async function lookAt(letters: readonly { source: Source; letter: Letter }[]) {
    // A group's letters as one batch, so every device log in them is merged before the rest.
    const ins = new Map<SpaceMailIn, Letter>()
    for (const { letter } of letters)
      if (letter.kind === SPACE_MAIL_KIND)
        ins.set(
          { sender: letter.sender, from: letter.from, head: letter.head, body: letter.body },
          letter,
        )
    const space = [...ins.keys()]
    for (const { source, letter } of letters) {
      if (closed) return
      // And the logs that ride with proposals for a new secret, so a removal in one counts for
      // a proposal from that device in another.
      if (letter.kind === 'rekey') await takeRekeyLogs(readRekey(letter.body)?.logs)
      if (source.sender !== self) continue
      // Your device log rides in your news and in your shared log's letters.
      const log = letter.kind === 'self' ? readSelfNews(self, letter.body)?.log : undefined
      const carried = log ?? sharedLog.carried(letter)
      if (carried !== undefined) await takeOwnLog(carried)
    }
    if (space.length > 0 && !closed)
      for (const left of await groups.take(space)) {
        const letter = ins.get(left)
        if (letter !== undefined) spaceLeft.add(letter)
      }
  }

  /** Keeps a Lighthouse list and says it to everyone; `changedAt` when it was changed. */
  async function saveLighthouses(next: readonly LighthouseAddress[], changedAt: number) {
    const unique = next.filter(
      (address, i) => next.findIndex((other) => other.id === address.id) === i,
    )
    lighthousesChangedAt = changedAt
    setLighthousesSignal(unique)
    mailWaits.retain(unique)
    void push?.retain(unique).catch(() => undefined)
    await store.set(KEYS.lighthouses, unique)
    await store.set(KEYS.lighthousesChangedAt, changedAt)
    spaces.announce()
    selfSession?.announce()
    void groupsReady?.lighthousesChanged().catch(() => undefined)
    // Each open link's card names where requests go now.
    void inviteLinks?.refresh().catch(() => undefined)
  }

  /** Your Lighthouse list from another of your devices: the newest change wins. */
  async function takeLighthouses(change: LighthousesChange) {
    if (change.changedAt <= lighthousesChangedAt) return
    // A time far ahead would outrank every later change, even after its device is removed.
    if (change.changedAt > clock.now() + PROFILE_CLOCK_SLACK_MS) return
    await saveLighthouses(change.list, change.changedAt)
  }

  /** Looks for mail at this Pigeon's Lighthouses, puts again what waits, and acts on what came. */
  async function lookForMail(): Promise<void> {
    if (mailbox === undefined) return
    await settleSecrets()
    const sources: Source[] = []
    // Your own other devices, under the self secret (and one being replaced): what they
    // changed, and their receipts.
    const selfState = devices.selfSecretState()
    if (selfState !== undefined && devices.status() === 'active')
      for (const secret of fetchSecrets(selfState))
        sources.push({
          sender: self,
          secret,
          kinds: ['self', 'receipt', 'letter', 'rekey', SYNC_MAIL_KIND, SPACE_MAIL_KIND],
          replyTo: () => selfRecipient(),
        })
    for (const view of friendList()) {
      const kept = secretState(view)
      if (kept === undefined || view.removedYouAt !== undefined) continue
      const replyTo = await recipient(view.id, mailSecret(kept))
      for (const secret of fetchSecrets(kept))
        sources.push({
          sender: view.id,
          secret,
          kinds: ['farewell', 'receipt', 'letter', 'rekey', SPACE_MAIL_KIND],
          replyTo,
        })
    }
    // Groups: `mail:space` from any member under each `gen` this device fetches, and receipts.
    const groupSources = groups.sources()
    const groupSecrets = new Set(groupSources.map((source) => source.secret))
    for (const source of groupSources)
      sources.push({
        sender: undefined,
        secret: source.secret,
        kinds: [SPACE_MAIL_KIND, 'letter', 'receipt'],
        replyTo: (letter) => groupReplyTo(source, letter),
      })
    // Friends you removed: their receipts for your farewell come under the same secret, and
    // so does a farewell of theirs if they removed you too.
    const asked = new Set(sources.map((source) => source.sender))
    // A group's own source takes the receipts for its letters: one source per tag.
    for (const waiting of await mailbox.waitingOn())
      if (!asked.has(waiting.identity) && !groupSecrets.has(waiting.secret)) {
        const record = farewells().find((other) => other.id === waiting.identity)
        // Under the new secret too, when they may have moved to it before hearing.
        const secrets = new Set([waiting.secret, record?.secret, record?.old])
        for (const secret of secrets)
          if (secret !== undefined)
            sources.push({
              sender: waiting.identity,
              secret,
              kinds: ['receipt', 'farewell'],
              replyTo: waiting,
            })
      }
    await mailbox.resend()
    // Invite cards that didn't reach a Lighthouse last time are put there again, as mail is.
    await inviteLinks?.catchUp().catch(() => undefined)
    const all = [...sources, ...(inviteLinks?.sources() ?? [])]
    readToEnd = []
    const heard = await mailWaits.look((count) =>
      mailbox.fetch(lighthouses(), all, count.take(takeLetter), lookAt, count.answered),
    )
    // Registered or renewed where this look read to the end, and the worker's table rewritten:
    // a group this look took (joined while closed) is named and its tags registered now.
    if (push !== undefined) {
      const complete = readToEnd
      lastReadToEnd = complete
      void writePushTable().catch(() => undefined)
      void push.looked(complete, ringingNow).catch(() => undefined)
    }
    // Old secrets with no replacement under way yet, now that any proposal waiting for this
    // device has been taken.
    await replaceOldSecrets()
    // What your other devices may lack, now that what they sent has been taken.
    await sharedLog.flush()
    // Decisions your other devices made on requests that came through this device's links.
    await carryOutDecisions()
    // What waits to be mailed to friends who are away: written before a close, or held back.
    for (const view of friendList()) void letters?.resume(view.id).catch(() => undefined)
    for (const id of groups.holds()) void groupLetters?.resume(id).catch(() => undefined)
    // A farewell every device of theirs has a receipt for was heard: nothing more to say.
    // One that only expired wasn't, and goes on being said in person.
    for (const id of heard)
      if (farewells().some((record) => record.id === id && record.mailed === true))
        await farewellHeard(id)
  }

  const mailWaits = createMailWaits({
    clock,
    random: deps.random,
    client: lighthouseClient,
    on: () => settings().hearAtOnce !== false && !settings().relayOnly,
    visible: deps.visible ?? (() => true),
    lighthouses,
    cue: () => mailSchedule.lookSoon(0),
    nextLook: () => mailSchedule.nextLookIn(),
    closed: () => closed,
  })

  const mailSchedule = createMailSchedule({
    clock,
    wake: deps.wake,
    enabled: mailbox !== undefined,
    closed: () => closed,
    look: lookForMail,
    inviteWaiting: () => inviteLinks?.waiting() === true,
  })
  const { checkMail, lookSoon, gapLeft, lookedAt, lookState, stopWaking } = mailSchedule

  const [state, setState] = createStore<FriendStore>({
    friends: {},
  })
  /** Which rooms each session is in: space sessions, farewells and the self room. */
  const rooms = createRoomPlaces({ transport, clock, closed: () => closed })
  /** Every chat's space session: pair chats, read from their friend records. */
  const spaces = createSpaces({
    crypto,
    now: clock.now,
    rooms,
    options: (space) => ({
      ...deviceOptions(space.key),
      ...mailOptions,
      crypto,
      signer,
      handle: () => profile().handle,
      presence: () => ({ status: profile().status, message: profile().message }),
      now: clock.now,
      random: deps.random,
    }),
    common: () => ({
      ...twinOptions,
      ...mailOptions,
      crypto,
      signer,
      handle: () => profile().handle,
      presence: () => ({ status: profile().status, message: profile().message }),
      now: clock.now,
      random: deps.random,
      deviceLog: devices.own,
    }),
    onEvent: (id, event) =>
      (handlers[event.type] as (id: PeerId, event: PairEvent) => void)(id, event),
    onGroupEvent: (key, event) => groups.heard(key, event),
    wrote: (key) => {
      const group = groupIdOf(key)
      if (group === undefined) letters?.wrote(key)
      else groupLetters?.wrote(group)
    },
  })

  /** Tells your other devices a group's chat changed, once your shared log has loaded. */
  let groupChatsChanged: ((wait?: number) => void) | undefined
  /** Every group this device holds (group-spaces.ts), shown through `groupsVersion`. */
  const [groupsVersion, setGroupsVersion] = createSignal(0)
  let heldGroups = -1
  const groups = await createGroupSpaces({
    crypto,
    signer,
    self,
    store,
    now: clock.now,
    random: deps.random,
    ownLog: devices.own,
    isWriter: devices.isFirst,
    friendLog: (id) => (friend(id) === undefined ? undefined : devices.friendLog(id)),
    isFriend: (id) => friend(id) !== undefined && friend(id)?.removedYouAt === undefined,
    nameOf: (id) => friend(id)?.name ?? '',
    handle: () => profile().handle,
    sealing: () => ownSealing,
    lighthouses,
    writerName: () =>
      devices.devices().find((device) => device.writer)?.name ?? 'the device that made your list',
    mail: (letter) => mailGroupLetter(letter),
    spaces,
    later: (ms) =>
      void clock
        .sleep(ms)
        .then(() => (closed ? undefined : groups.tick()))
        .catch(() => undefined),
    takeOwnLog: (log) => takeOwnLog(log),
    onChange: () => {
      setGroupsVersion((n) => n + 1)
      groupsChangedForPush()
      // A group new here: your other devices are told, so those that lack it get its card.
      const held = groups.holds().length
      if (heldGroups >= 0 && held > heldGroups) sharedLog.holdsChanged()
      heldGroups = held
    },
    onMessage: (group, entry) => events.onGroupMessage?.(group, entry),
    // What this device wrote goes to your others as soon as a letter to a member would. The
    // shared log loads after groups, so nothing is said before it has.
    onLog: (_id, wrote) => groupChatsChanged?.(wrote ? SYNC_WAIT_MS : undefined),
    onHas: (id, member, have) => groupLetters?.synced(id, member, have),
    onLeft: (id) => void groupLetters?.resume(id).catch(() => undefined),
    sleep: clock.sleep,
    stopped: () => closed || devices.status() !== 'active',
  })
  groupsReady = groups

  /** The keys of a member's devices for a group letter: the group's book, else a friend's book. */
  async function groupLetterKeys(
    id: string,
    member: PeerId,
    list: readonly PeerId[],
  ): Promise<SealingKey[]> {
    const to = groups.letterTo(id, member, list)
    const book = friend(member) !== undefined ? await mailBook(member) : undefined
    return list.flatMap((device) => {
      const key = to?.keys.find((one) => one.device === device) ?? book?.keys[device]
      return key?.hpke === undefined ? [] : [key]
    })
  }

  /**
   * One member's blob of a group chat letter: sealed to their active devices with a key, under
   * the tags a `mail:space` to them would go under, at their statement's Lighthouses.
   */
  async function mailGroupChat(
    id: string,
    member: PeerId,
    letter: { readonly id: string; readonly body: Json },
    onStored: (where: readonly LighthouseAddress[]) => void,
  ): Promise<'stored' | 'queued' | 'no-key' | 'no'> {
    if (mailbox === undefined || closed) return 'no'
    const list = groups.letterRecipients(id).get(member) ?? []
    const to = groups.letterTo(id, member, list)
    if (to === undefined) return 'no'
    const keys = await groupLetterKeys(id, member, list)
    if (keys.length === 0) return 'no-key'
    const secret =
      to.under.kind === 'pair'
        ? friendMailSecret(member)
        : to.under.kind === 'space'
          ? to.under.secret
          : undefined
    if (secret === undefined) return 'no'
    const book = friend(member) !== undefined ? await mailBook(member) : undefined
    const where = groupLighthouses(member, to.lighthouses, book)
    if (where.length === 0) return 'no'
    const stored = await mailbox.send(
      'letter',
      { identity: member, secret, keys, lighthouses: where },
      letter.body,
      { id: letter.id, onStored },
    )
    if (closed) return 'no'
    // One no Lighthouse took yet waits in the outbox, put again at each mail check.
    return stored ? 'stored' : 'queued'
  }

  /**
   * One `mail:space` letter, sealed to the member devices the group's book (or, for a friend,
   * their mail book) holds a key for, and put where their statement says, else where a friend's
   * hello said, else at the official Lighthouses.
   */
  async function mailGroupLetter(letter: GroupLetter): Promise<readonly PeerId[] | false> {
    if (mailbox === undefined) return false
    const { member } = letter
    const queued = async (to: Recipient) =>
      (await mailbox.queue(SPACE_MAIL_KIND, to, letter.body))
        ? to.keys.map((key) => key.device)
        : false
    // To your own other devices: through your self mailbox, which all of them read.
    if (letter.under.kind === 'self') {
      const to = await selfRecipient(letter.devices)
      return to === undefined ? [] : queued(to)
    }
    const book =
      member === self || friend(member) !== undefined ? await mailBook(member) : undefined
    const keys = letter.devices.flatMap((device) => {
      const key = letter.keys.find((one) => one.device === device) ?? book?.keys[device]
      return key?.hpke === undefined ? [] : [key]
    })
    const secret = letter.under.kind === 'pair' ? friendMailSecret(member) : letter.under.secret
    // No key for any of them yet: it waits for one, rather than tried again every wait.
    if (keys.length === 0) return []
    if (secret === undefined) return false
    const where = groupLighthouses(member, letter.lighthouses, book)
    if (where.length === 0) return false
    return queued({ identity: member, secret, keys, lighthouses: where })
  }

  /** Where a member's group mail goes: their statement, a friend's hello, else the official ones. */
  function groupLighthouses(
    member: PeerId,
    stated: readonly LighthouseAddress[],
    book: MailBook | undefined,
  ): LighthouseAddress[] {
    const named =
      stated.length > 0
        ? stated
        : member === self
          ? [...lighthouses(), ...(book?.lighthouses ?? [])]
          : (book?.lighthouses.length ?? 0) > 0
            ? (book?.lighthouses ?? [])
            : (deps.lighthouses ?? [])
    return named
      .filter((address, i) => named.findIndex((other) => other.id === address.id) === i)
      .filter(mayReach)
  }

  /**
   * A receipt for a group letter: to its sender's devices by the group's book, under its tags.
   * A chat letter's goes only to a member still in the group; a `mail:space` letter's goes to a
   * departed one too, whose leave waits for it.
   */
  async function groupReplyTo(source: GroupSource, letter: Letter) {
    const found = groups.recipientOf(source.space, letter.sender, letter.kind !== 'letter')
    if (found === undefined) return undefined
    const book = friend(letter.sender) !== undefined ? await mailBook(letter.sender) : undefined
    const keys = found.devices.flatMap((device) => {
      const key = found.keys.find((one) => one.device === device) ?? book?.keys[device]
      return key === undefined ? [] : [key]
    })
    const where = groupLighthouses(letter.sender, found.lighthouses, book)
    if (keys.length === 0 || where.length === 0) return undefined
    return { identity: letter.sender, secret: source.secret, keys, lighthouses: where }
  }
  const typingGeneration = new Map<PeerId, number>()

  const friendList = (): readonly FriendView[] =>
    Object.values(state.friends).sort((a, b) => a.addedAt - b.addedAt)
  const friend = (id: PeerId): FriendView | undefined => state.friends[id]
  /** The mail secret for a friend: the old one while they may not have the new. */
  function friendMailSecret(id: PeerId): string | undefined {
    const view = friend(id)
    const kept = view === undefined ? undefined : secretState(view)
    return kept === undefined ? undefined : mailSecret(kept)
  }

  /**
   * Keeps records that couldn't be read exactly as stored under `key`, never written over. Done
   * before anything saves the records that did load, which would drop these from their own list.
   * A record already set aside by an earlier run isn't kept twice. Returns how many are set aside.
   */
  const setAside = async (key: string, unreadable: readonly unknown[]) => {
    const earlier = await store.get(key)
    const aside = Array.isArray(earlier) ? earlier : []
    const seen = new Set(aside.map((record) => JSON.stringify(record)))
    const added = unreadable.filter((record) => !seen.has(JSON.stringify(record)))
    if (added.length > 0) await store.set(key, [...aside, ...added] as Json)
    return aside.length + added.length
  }
  const storedBlocked = splitBlockedRecords(await store.get(KEYS.blocked))
  const blockedAside = await setAside(KEYS.unreadableBlocked, storedBlocked.unreadable)
  const storedFarewells = splitFarewells(await store.get(KEYS.farewells))
  const farewellsAside = await setAside(KEYS.unreadableFarewells, storedFarewells.unreadable)
  const {
    saveFriends,
    blocked,
    isBlocked,
    block,
    unblock,
    farewells,
    keepFarewell,
    dropFarewell,
    onlineCount,
    isFriend,
    rename,
    mute,
    muted,
  } = createFriends({
    store,
    clock,
    friends: friendList,
    friend,
    setState,
    initialBlocked: storedBlocked.readable,
    initialFarewells: storedFarewells.readable,
    // A friend added, renamed, blocked or removed: the worker names only who's on the list.
    onSaved: () => void writePushTable().catch(() => undefined),
  })
  const farewellSessions = new Map<PeerId, PairSession>()
  /**
   * Set once `close` runs. Declared before anything that reads it can run: a farewell still owed
   * from the last visit is said while the Messenger starts.
   */
  let closed = false
  /** Writes begun and not finished; see `inFlight`. */
  const writes = new Set<Promise<unknown>>()
  const keepUntilWritten = (write: Promise<unknown>) => {
    const settled = write.then(
      () => undefined,
      (error: unknown) => console.error(error),
    )
    writes.add(settled)
    void settled.then(() => writes.delete(settled))
  }
  /** The self room's session, once started: declared before anything that tells it news. */
  let selfSession: PairSession | undefined
  /** Your shared log: the changes made on each of your devices, kept in step between them. */
  const sharedLog = await loadSharedLog({
    ...{ crypto, signer, store, clock, self, devices, mailbox, recipient: selfRecipient },
    stopped: () => closed,
    announce: () => selfSession?.announceSync(),
    onChange: async (view) => {
      await dataSync.apply(view)
      await dropStaleKept(view)
      // A decision on a request through one of this device's links: carried out, not awaited,
      // as answering may write to the log this change is still in.
      if (view.decisions.size > 0) void carryOutDecisions().catch(() => undefined)
      // A friendship whose card waited for its add may show now: not awaited, as taking it
      // starts the friend's session, which may write to the log this change is still in.
      if (waitingCards.size > 0) void takeCards([...waitingCards.values()]).catch(() => undefined)
    },
    cards: {
      // Groups share the namespace: a group's id is 16 bytes, as an incarnation is (ADR-0067).
      holds: () => [
        ...friendList().flatMap((view) =>
          heldInc(view) === undefined ? [] : [view.inc as string],
        ),
        ...groups.holds(),
      ],
      sendable: () => {
        const shown = sharedLog.view().shown
        return [
          ...friendList().flatMap((view) =>
            heldInc(view) !== undefined &&
            view.removedYouAt === undefined &&
            shown.get(view.id)?.inc === view.inc
              ? [view.inc as string]
              : [],
          ),
          ...groups.sendable(),
        ]
      },
      async card(inc) {
        if (groups.holds().includes(inc)) return groups.card(inc)
        const view = friendList().find((record) => record.inc === inc)
        if (view === undefined || heldInc(view) === undefined) return undefined
        // A friend with one device has a log with no entries yet: it still says who they are.
        return cardOf(view, devices.friendLog(view.id), await mailBook(view.id))
      },
      take: async (cards, from, log) => {
        const heard = [...removalsOf(log).keys()]
        const spaceCards = cards.filter((card) => groups.isCard(card))
        if (spaceCards.length > 0) await groups.takeCards(spaceCards)
        await takeCards(
          cards.filter((card) => !groups.isCard(card)).map((card) => ({ from, heard, card })),
        )
      },
    },
    chats: {
      // A group's chat goes by its id, in the namespace incarnations share (ADR-0067).
      held: () => [
        ...friendList().flatMap((view) =>
          heldInc(view) === undefined
            ? []
            : [{ inc: view.inc as string, log: view.log, read: view.read }],
        ),
        ...groups.chats().map((chat) => ({ inc: chat.id, log: chat.log, read: chat.read })),
      ],
      take: (states, pages) => takeChats(states, pages),
    },
  })
  groupChatsChanged = sharedLog.chatsChanged
  /**
   * Where a chat is read to once you've looked: their newest message. Never yours, which can sort
   * after a message of theirs written at the same moment that hasn't arrived yet.
   */
  function theirNewest(log: ChatLog): ReadMark | undefined {
    for (let i = log.entries.length - 1; i >= 0; i--) {
      const entry = log.entries[i]
      if (entry !== undefined && !devices.isMine(entry.author)) return markOf(entry)
    }
    return undefined
  }
  /** Chats kept for a friendship another device began by pairing again: friend → incarnation. */
  async function keptChats(): Promise<Readonly<Record<PeerId, string>>> {
    const kept = await store.get(KEYS.keptChats)
    return typeof kept === 'object' && kept !== null && !Array.isArray(kept)
      ? (kept as Record<PeerId, string>)
      : {}
  }
  async function keepChat(id: PeerId, inc: string) {
    await store.set(KEYS.keptChats, { ...(await keptChats()), [id]: inc })
  }
  async function forgetKept(id: PeerId) {
    const { [id]: _gone, ...rest } = await keptChats()
    if (_gone !== undefined) await store.set(KEYS.keptChats, rest)
  }
  /** A chat that belongs to no friendship this device will hold: gone. */
  async function forgetChat(id: PeerId) {
    await store.delete(KEYS.log(id))
    await forgetKept(id)
  }
  /** A kept chat whose friendship ended before its card came, or never shows: gone. */
  async function dropStaleKept(view: SharedView) {
    for (const [id, inc] of Object.entries(await keptChats()))
      if (view.ended.has(inc) && friend(id) === undefined) await forgetChat(id)
  }

  /**
   * Another of your devices' chats: a later read mark is taken, so what was read there is read
   * here, then its pages go into the chats of the friendships they name, if this device holds
   * them and they haven't ended.
   */
  async function takeChats(states: ReadonlyMap<string, ChatState>, pages: readonly Page[]) {
    const byInc = new Map(
      friendList().flatMap((view) =>
        view.inc === undefined ? [] : [[view.inc, view.id] as const],
      ),
    )
    let marked = false
    const groupIds = new Set(groups.holds())
    for (const [inc, said] of states) {
      if (groupIds.has(inc)) {
        if (said.read !== undefined) await groups.takeRead(inc, said.read)
        continue
      }
      const id = byInc.get(inc)
      const view = id === undefined ? undefined : state.friends[id]
      if (id === undefined || view === undefined || said.read === undefined) continue
      const read = laterMark(view.read, said.read)
      if (view.read !== undefined && compareMarks(read as ReadMark, view.read) === 0) continue
      batch(() => {
        setState('friends', id, 'read', read)
        setState('friends', id, 'unread', unreadAfter(view.log, read, devices.isMine))
      })
      marked = true
    }
    if (marked) await saveFriends()
    const ended = sharedLog.view().ended
    // Pages name the space they're of by its id, the friendship's incarnation.
    for (const page of pages)
      if (groupIds.has(page.inc)) await groups.takeEntries(page.inc, page.entries, true)
      else if (!ended.has(page.inc)) await spaces.takePage(page.inc, page.entries)
  }
  /**
   * What your devices decided on requests through this device's links, carried out here, the
   * link's maker: for each request still waiting, the earliest decision from a device on your
   * list now (this one or another). One from a device removed since lapses.
   */
  let carrying: Promise<void> = Promise.resolve()
  function carryOutDecisions(): Promise<void> {
    const run = async () => {
      const decisions = sharedLog.view().decisions
      if (decisions.size === 0) return
      await inviteLinks?.carryOut(async (secret, request) => {
        const link = await linkId(crypto, secret)
        const list = decisions.get(requestKey({ link, asker: request.identity, asked: request.at }))
        const first = list?.find(
          (decision) => decision.device === signer.id || devices.isOwnOther(decision.device),
        )
        return first?.kind
      })
    }
    const next = carrying.then(run, run)
    carrying = next.catch(() => undefined)
    return next
  }

  /** The friendship a friend record holds a pair secret for, if any. */
  function heldInc(view: FriendRecord): string | undefined {
    return view.inc !== undefined && view.secret !== undefined ? view.inc : undefined
  }

  /**
   * A card as it came: from which of your devices, the removals that letter's device log named
   * (whom it was sealed with that in mind), and the card itself, unread.
   */
  interface CardFrom {
    readonly from: PeerId
    readonly heard: readonly PeerId[]
    readonly card: unknown
  }
  const isCardFrom = (value: unknown): value is CardFrom =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CardFrom).from === 'string' &&
    Array.isArray((value as CardFrom).heard) &&
    (value as CardFrom).heard.every((id) => typeof id === 'string')
  /**
   * Cards from your other devices for friendships this device can't show yet, by incarnation:
   * kept until the log shows them, as their adds may come in a later letter.
   */
  const storedWaiting = await store.get(KEYS.waitingCards)
  const waitingCards = new Map<string, CardFrom>(
    typeof storedWaiting === 'object' && storedWaiting !== null && !Array.isArray(storedWaiting)
      ? Object.entries(storedWaiting)
          .filter((entry): entry is [string, CardFrom] => isCardFrom(entry[1]))
          .slice(-MAX_WAITING_CARDS)
      : [],
  )
  let cardsQueue: Promise<unknown> = Promise.resolve()
  /**
   * Cards from another of your devices: each read on its own, taken, kept waiting or dropped. A
   * card counts only while the device that sent it is still on your list as this device knows it.
   */
  function takeCards(items: readonly CardFrom[]): Promise<void> {
    const next = cardsQueue.then(async () => {
      // A farewell owed for a friendship the log hasn't ended is written first, so a card for it
      // finds it ended and is dropped (#295).
      await tombFarewells()
      let waitingChanged = false
      for (const item of items) {
        const card = await readCard(crypto, self, item.card)
        const counts = syncCounts(devices.own(), item.from, signer.id)
        if (card === undefined || !counts) {
          if (card !== undefined && waitingCards.get(card.record.inc) === item) {
            waitingCards.delete(card.record.inc)
            waitingChanged = true
          }
          continue
        }
        const { inc } = card.record
        const fate = fateOf(card, sharedLog.view(), (id) => friend(id)?.inc)
        if (fate === 'wait') {
          if (!waitingCards.has(inc)) {
            waitingCards.set(inc, item)
            const oldest = waitingCards.keys().next().value
            if (waitingCards.size > MAX_WAITING_CARDS && oldest !== undefined)
              waitingCards.delete(oldest)
            waitingChanged = true
          }
          continue
        }
        if (waitingCards.delete(inc)) waitingChanged = true
        if (fate === 'take' && !closed && !isBlocked(card.record.id))
          await takeCard(card, item.heard)
      }
      if (waitingChanged) await store.set(KEYS.waitingCards, Object.fromEntries(waitingCards))
    })
    cardsQueue = next.catch(() => undefined)
    return next
  }

  /**
   * A friendship made on another of your devices, taken here as a link would: the friend saved
   * with their devices, sealing keys and Lighthouses, and met. `heard` is the removals the letter
   * that brought it knew of. On the device that writes your list, a secret is replaced when it
   * knows of a removal some device on the card's way hadn't heard of: that device may have sealed
   * it to the removed one too.
   */
  async function takeCard(card: FriendCard, heard: readonly PeerId[]) {
    const { log, book } = card
    const record = { ...card.record, knows: knowsOnTake(card.record, heard) }
    if (friend(record.id) !== undefined) return
    const renew = devices.isFirst() && renewsOnTake(record.knows, removalsOf(devices.own()).keys())
    await devices.loadFriend(record.id)
    await devices.takeFriend(record.id, log)
    for (const key of Object.values(book.keys))
      await heardKeys(record.id, { type: 'keys', device: key.device, sealing: key })
    if (book.lighthouses.length > 0)
      await heardKeys(record.id, { type: 'keys', device: record.id, lighthouses: book.lighthouses })
    const pairRoomName = await pairRoom(crypto, self, record.id)
    // The chat kept for this very friendship, when it began by pairing again elsewhere.
    const kept =
      (await keptChats())[record.id] === record.inc
        ? await store.get(KEYS.log(record.id))
        : undefined
    const chat = isChatLog(kept) && kept.id === pairRoomName ? kept : emptyLog(pairRoomName)
    await forgetKept(record.id)
    await addFriend({ ...record, ...(renew ? { renew: true } : {}) }, chat)
    await saveFriends()
    await dataSync.apply(sharedLog.view())
    await meet(record.id)
    sharedLog.holdsChanged()
    if (renew) void checkMail().catch(() => undefined)
  }

  /** Friends, petnames, mutes, blocks and the relay setting, in step through your shared log. */
  const dataSync = createDataSync({
    ...{ random: deps.random, shared: sharedLog, friend, setState, saveFriends },
    ...{ blocked, block, unblock, rename, mute, removeFriend, setRelayOnly },
    friends: friendList,
    relayOnly: () => settings().relayOnly,
  })
  // Leaving this Pigeon waits for its farewells to be said.
  let farewellsSaid: (() => void)[] = []
  /** Told each time a farewell is said, while leaving shows how many have heard. */
  let onFarewellSaid: (() => void) | undefined
  const saidFarewells = () => {
    onFarewellSaid?.()
    if (farewells().length > 0) return
    for (const resolve of farewellsSaid) resolve()
    farewellsSaid = []
  }

  const handlers: {
    [T in PairEvent['type']]: (id: PeerId, event: Extract<PairEvent, { type: T }>) => void
  } = {
    online: (id, event) => {
      const current = state.friends[id]
      const changed = current?.handle !== event.handle
      setState('friends', id, {
        online: true,
        handle: event.handle,
        name: nameOf(event.handle, current?.petname),
        seesThisDevice: event.current || signer.id === self,
      })
      note(id, 'online')
      if (changed) void saveFriends()
      const view = friend(id)
      if (view !== undefined) events.onOnline?.(view)
    },
    keys: (id, event) => void heardKeys(id, event).catch(() => undefined),
    renamed: (id, event) => {
      const current = state.friends[id]
      if (current === undefined || current.handle === event.handle) return
      setState('friends', id, { handle: event.handle, name: nameOf(event.handle, current.petname) })
      void saveFriends()
    },
    // Their device said what it has, and the session answers with the rest: it has it all.
    has: (id, event) => letters?.synced(id, event.have),
    offline: (id) => {
      void Promise.resolve().then(() => letters?.left(id))
      setState('friends', id, { online: false, typing: false })
      note(id, 'offline')
    },
    presence: (id, event) => setState('friends', id, 'presence', event.presence),
    typing: (id, event) => {
      const generation = (typingGeneration.get(id) ?? 0) + 1
      typingGeneration.set(id, generation)
      setState('friends', id, 'typing', event.active)
      if (event.active)
        void clock.sleep(TYPING_EXPIRES_MS).then(() => {
          if (typingGeneration.get(id) === generation) setState('friends', id, 'typing', false)
        })
    },
    buzz: (id) => {
      note(id, 'buzz-in')
      const view = friend(id)
      if (view !== undefined) events.onBuzz?.(view)
    },
    unfriended: (id) => {
      setState('friends', id, { removedYouAt: clock.now(), online: false, typing: false })
      void saveFriends()
      void spaces.stop(id)
      const view = friend(id)
      if (view !== undefined) events.onUnfriended?.(view)
    },
    met: () => undefined,
    seen: (id, event) => {
      void heardIn(id, event.room, event.device).catch(() => undefined)
      void dataSync.seen(id).catch(() => undefined)
    },
    log: (id, event) => {
      const before = state.friends[id]?.log.entries ?? []
      const seen = new Set(before.map(entryKey))
      const read = state.friends[id]?.read
      // Theirs, from whichever of their devices: anything not by one of yours, and not brought by
      // a history page from another of your devices, which is no news to be told of.
      const arrived = event.log.entries.filter(
        (entry) =>
          !devices.isMine(entry.author) &&
          !seen.has(entryKey(entry)) &&
          !spaces.paged(entry) &&
          (read === undefined || compareMarks(entry, read) > 0),
      )
      batch(() => {
        setState('friends', id, 'log', event.log)
        setState('friends', id, 'unread', unreadAfter(event.log, read, devices.isMine))
        if (arrived.length > 0) setState('friends', id, 'typing', false)
      })
      keepUntilWritten(store.set(KEYS.log(id), event.log))
      // What this device wrote goes to your others as soon as a letter to a friend would.
      const wrote = event.log.entries.some(
        (entry) => entry.author === signer.id && !seen.has(entryKey(entry)),
      )
      sharedLog.chatsChanged(wrote ? SYNC_WAIT_MS : undefined)
      const view = friend(id)
      if (view !== undefined) for (const entry of arrived) events.onMessage?.(view, entry)
    },
  }

  // Secrets from before this Pigeon sealed every secret it handed over are replaced: a new one
  // goes sealed to the devices that hold the old, as `mail:rekey`, and both sides move to its
  // rooms. The decisions are in rekeys.ts. One at a time, so two letters about the same secret
  // never both read it before either writes it. Nothing in here waits on a put: a letter is
  // taken while the mailbox is still fetching, and a put waits for the fetch. A new winner's
  // letters go into the outbox before the winner is kept, so a tab that closes between the two
  // puts them at its next start, and one that closes before either takes again there the letter
  // that brought it, which no receipt answered yet, or proposes again.
  let rekeying: Promise<unknown> = Promise.resolve()
  function oneRekey<T>(run: () => Promise<T>): Promise<T> {
    const next = rekeying.then(run, run)
    rekeying = next.catch(() => undefined)
    return next
  }

  /**
   * Into the outbox, to be put in the background, as all rekey mail is. False when it couldn't
   * be kept there (the Messenger closed, or the store refused it); true once it is, or when
   * there's nobody to seal it to.
   */
  async function mailRekey(to: Recipient | undefined, body: Json): Promise<boolean> {
    if (mailbox === undefined || to === undefined) return true
    return mailbox.queue('rekey', to, body).catch(() => false)
  }

  /** A proposing device still on its side's list, as this device knows the lists. */
  const countsFor = (id: PeerId) => (device: PeerId) =>
    device === signer.id || devices.classify(id, device) !== undefined
  const countsForSelf = (device: PeerId) => device === signer.id || devices.isOwnOther(device)

  /** The other side's devices on their list now: the friend's, or your own other devices. */
  const theirDevices = (id: PeerId): readonly PeerId[] =>
    id === self
      ? devices
          .devices()
          .filter((device) => !device.here)
          .map((device) => device.id)
      : [...deviceState(devices.friendLog(id)).active.keys()]

  /**
   * Device logs that came with a proposal, merged first, so a proposal from a device its side has
   * since removed is seen not to count, whichever letter came first.
   */
  async function takeRekeyLogs(logs: readonly DeviceLog[] | undefined) {
    for (const log of logs ?? []) {
      if (closed) return
      if (log.identity === self) await takeOwnLog(log)
      else if (friend(log.identity) !== undefined) {
        // Merged with the one kept, never in its place: a friend whose chat hasn't started yet
        // has none loaded.
        await devices.loadFriend(log.identity)
        if (await devices.takeFriend(log.identity, log))
          setState('friends', log.identity, 'devices', devices.friendDeviceCount(log.identity))
      }
    }
  }

  async function keepFriendSecret(id: PeerId, next: SecretState) {
    if (state.friends[id] === undefined) return
    setState('friends', id, {
      secret: next.secret,
      sealed: next.sealed,
      replacing: next.replacing,
      prior: next.replacing === undefined ? undefined : next.prior,
      renew: next.renew === true ? true : undefined,
      begun: next.begun,
    })
    await saveFriends()
    await spaces.sync(id)
  }

  /**
   * The tags a winner goes under: the old secret's, the round before's, where a device still in
   * that round looks, and `more` (the replacement this one beat, where a device that settled on
   * it looks, or the secret of a device that's behind).
   */
  function winnerTags(kept: SecretState, more: readonly (string | undefined)[]): string[] {
    const all = [kept.replacing?.old, kept.prior?.old, ...more]
    return [...new Set(all.filter((secret): secret is string => secret !== undefined))]
  }

  /**
   * Sends the winning proposal for a friend's secret as `kept` holds it, with the round before's
   * winner when a removal began it, to the friend's devices under `winnerTags`, and to your own
   * other devices; or only to `side`. True once every letter is in the outbox.
   */
  async function tellFriendWinner(
    id: PeerId,
    kept: SecretState | undefined,
    side?: 'friend' | 'own',
    more: readonly (string | undefined)[] = [],
  ): Promise<boolean> {
    const rekey = kept === undefined ? undefined : await winner(crypto, kept)
    if (kept?.replacing === undefined || rekey === undefined) return true
    const prior = await priorWinner(crypto, kept)
    const logs = [devices.own(), devices.friendLog(id)]
    let queued = true
    if (side !== 'own')
      for (const under of winnerTags(kept, more))
        if (!(await mailRekey(await recipient(id, under), rekeyBody(rekey, { logs, prior }))))
          queued = false
    if (side !== 'friend') {
      const own = rekeyBody(rekey, { friend: id, logs, prior })
      if (!(await mailRekey(await selfRecipient(), own))) queued = false
    }
    return queued
  }

  /**
   * Sends the winning proposal for the self secret as `kept` holds it, with the round before's
   * winner when a removal began it, to your other devices under `winnerTags`. True once every
   * letter is in the outbox.
   */
  async function tellSelfWinner(
    kept: SecretState | undefined,
    more: readonly (string | undefined)[] = [],
  ): Promise<boolean> {
    const rekey = kept === undefined ? undefined : await winner(crypto, kept)
    if (kept?.replacing === undefined || rekey === undefined) return true
    const prior = await priorWinner(crypto, kept)
    const body = rekeyBody(rekey, { logs: [devices.own()], prior })
    let queued = true
    for (const under of winnerTags(kept, more))
      if (!(await mailRekey(await selfRecipient(undefined, under), body))) queued = false
    return queued
  }

  /**
   * A proposal for a friend's secret, from them or, as a copy, from your own other device, with
   * `prior`, the winner of the round it began from, when it came with one. False when a new
   * winner's letters couldn't be kept in the outbox: then neither is the winner, and the letter
   * that brought it doesn't count, so it's looked at again.
   */
  function takeFriendRekey(id: PeerId, rekey: Rekey, sender: Sender, prior?: Rekey) {
    return oneRekey(async () => {
      const view = friend(id)
      const kept = view === undefined ? undefined : secretState(view)
      if (kept === undefined || view?.removedYouAt !== undefined) return true
      const step = await consider(crypto, kept, rekey, sender, clock.now(), countsFor(id), prior)
      const next = step.next ?? kept
      const more = [heldBefore(kept), kept.secret]
      if (step.changed && !(await tellFriendWinner(id, next, undefined, more))) return false
      if (step.next !== undefined) await keepFriendSecret(id, step.next)
      if (!step.changed && step.answer)
        await tellFriendWinner(id, next, sender.other ? 'friend' : 'own', step.under ?? [])
      return true
    })
  }

  /**
   * A proposal for the self secret, from another of your devices. False, as for a friend's,
   * when a new winner's letters couldn't be kept in the outbox.
   */
  function takeSelfRekey(rekey: Rekey, device: PeerId, prior?: Rekey) {
    return oneRekey(async () => {
      const kept = devices.selfSecretState()
      if (kept === undefined || devices.status() !== 'active') return true
      const sender = { other: true, device }
      const step = await consider(crypto, kept, rekey, sender, clock.now(), countsForSelf, prior)
      const next = step.next ?? kept
      if (step.changed && !(await tellSelfWinner(next, [heldBefore(kept), kept.secret])))
        return false
      if (step.next !== undefined) {
        await devices.setSelfSecretState(step.next)
        // A self secret from before may have been seen while a device was linked; one replaced
        // after a removal was sealed, and the list already says who's yours.
        if (step.changed && kept.sealed !== true) await askToCheckDevices()
        if (selfSession !== undefined) await rooms.sync(selfSession)
      }
      if (!step.changed && step.answer) await tellSelfWinner(next, step.under ?? [])
      return true
    })
  }

  /** A `mail:rekey` letter: counted once it's been looked at, whatever it said. */
  async function takeRekey(letter: Letter): Promise<boolean> {
    const read = readRekey(letter.body)
    // Nothing that could ever be taken: dropped, so it isn't fetched again. A proposal counts
    // only with its maker's signature, whoever passes it on, so no device can name another as
    // its maker.
    if (read === undefined || !(await verifyRekey(crypto, read.rekey))) return true
    await takeRekeyLogs(read.logs)
    if (closed) return false
    if (letter.sender === self) {
      if (!devices.isOwnOther(letter.from)) return false
      if (read.friend === undefined) return takeSelfRekey(read.rekey, letter.from, read.prior)
      if (friend(read.friend) === undefined) return true
      const copy = { other: false, device: letter.from }
      return takeFriendRekey(read.friend, read.rekey, copy, read.prior)
    }
    if (read.friend !== undefined || friend(letter.sender) === undefined) return true
    if (devices.classify(letter.sender, letter.from) !== 'friend') return false
    const from = { other: true, device: letter.from }
    return takeFriendRekey(letter.sender, read.rekey, from, read.prior)
  }

  /** The rooms a secret is met in around `now`, the days either side included. */
  async function roomsAround(secret: string, kind: 'pair' | 'self'): Promise<Set<RoomName>> {
    const now = clock.now()
    const days = [now - DAY_MS, now, now + DAY_MS]
    if (kind === 'self') {
      const specs = await Promise.all(days.map((at) => selfRoomsAt(crypto, secret, at)))
      return new Set(specs.flat().map((spec) => spec.name))
    }
    return new Set(await Promise.all(days.map((at) => pairRoomOn(crypto, secret, utcDay(at)))))
  }

  /** Sends of a winner again under way, by `${whose} ${device} ${winner's signature}`. */
  const resending = new Set<string>()
  const resendKey = (whose: PeerId, kept: SecretState, device: PeerId) =>
    `${whose} ${device} ${kept.replacing?.sig ?? ''}`

  /** Whether `device`, met in the old rooms, is still to be sent `whose` winner again. */
  const needsResending = (whose: PeerId, kept: SecretState, device: PeerId) =>
    kept.replacing !== undefined &&
    kept.replacing.heardAt === undefined &&
    kept.replacing.resent?.includes(device) !== true &&
    !resending.has(resendKey(whose, kept, device))

  /** A friend's pair secret as rekeys.ts sees it, as it is now. */
  const secretStateOf = (id: PeerId) => {
    const view = friend(id)
    return view === undefined ? undefined : secretState(view)
  }

  /**
   * Sends the winner, with the round before's, to `device` alone, `whose` friend's or one of your
   * own, under the tags it may be on, in the background: nothing waits on a send while a letter is
   * taken. The device is marked as sent to only once a Lighthouse took it, so a send that failed
   * is tried again the next time it's met.
   */
  function resendWinner(whose: PeerId, kept: SecretState, device: PeerId) {
    const key = resendKey(whose, kept, device)
    if (mailbox === undefined || resending.has(key)) return
    resending.add(key)
    const box = mailbox
    void (async () => {
      const rekey = await winner(crypto, kept)
      if (rekey === undefined) return
      const prior = await priorWinner(crypto, kept)
      let stored = false
      for (const under of winnerTags(kept, [])) {
        const to =
          whose === self
            ? await selfRecipient([device], under)
            : await recipient(whose, under).then((all) =>
                all === undefined
                  ? undefined
                  : { ...all, keys: all.keys.filter((one) => one.device === device) },
              )
        if (to === undefined || to.keys.length === 0) continue
        const logs = whose === self ? [devices.own()] : [devices.own(), devices.friendLog(whose)]
        // To that device alone, however their list grows, while it's on it.
        const body = rekeyBody(rekey, { logs, prior })
        if (await box.send('rekey', to, body, { pinned: true })) stored = true
      }
      if (!stored) return
      await oneRekey(async () => {
        const now = whose === self ? devices.selfSecretState() : secretStateOf(whose)
        const round = now?.replacing
        if (now === undefined || round === undefined || round.sig !== kept.replacing?.sig) return
        const resent = [...(round.resent ?? []), device]
        const next = { ...now, replacing: { ...round, resent } }
        if (whose === self) await devices.setSelfSecretState(next)
        else await keepFriendSecret(whose, next)
      })
    })()
      .catch(() => undefined)
      .finally(() => resending.delete(key))
  }

  /**
   * A friend's `device` said hello in `room`: if it's the new secret's, that device holds it; if
   * it's the old one's, while nobody on their side has been seen with the new, the winner may
   * never have reached it, and is sent again, once. A Pigeon that took `mail:rekey` before it
   * knew new rounds reads one, takes nothing and gives a receipt, so the letter is never put
   * again; once it updates, meeting it in the old rooms is the sign to send it again.
   */
  function heardIn(id: PeerId, room: RoomName, device: PeerId) {
    return oneRekey(async () => {
      const view = friend(id)
      const kept = view === undefined ? undefined : secretState(view)
      if (kept?.replacing === undefined || devices.classify(id, device) !== 'friend') return
      if (!(await roomsAround(kept.secret, 'pair')).has(room)) {
        if (!needsResending(id, kept, device)) return
        if (!(await roomsAround(kept.replacing.old, 'pair')).has(room)) return
        resendWinner(id, kept, device)
        return
      }
      const next = heardFrom(kept, device, clock.now())
      if (next !== undefined) await keepFriendSecret(id, next)
    })
  }

  /**
   * Another of your devices said hello in `room`: if it's the new self secret's, it holds it; if
   * it's the old one's, while none has been seen with the new, the winner is sent again, once.
   */
  function heardSelfIn(room: RoomName, device: PeerId) {
    return oneRekey(async () => {
      const kept = devices.selfSecretState()
      if (kept?.replacing === undefined || !devices.isOwnOther(device)) return
      if (!(await roomsAround(kept.secret, 'self')).has(room)) {
        if (!needsResending(self, kept, device)) return
        if (!(await roomsAround(kept.replacing.old, 'self')).has(room)) return
        resendWinner(self, kept, device)
        return
      }
      const next = heardFrom(kept, device, clock.now())
      if (next === undefined) return
      await devices.setSelfSecretState(next)
      if (selfSession !== undefined) await rooms.sync(selfSession)
    })
  }

  /** Lets go of old secrets once every device on the other side is seen with the new one. */
  function settleSecrets() {
    return oneRekey(async () => {
      for (const view of friendList()) {
        const kept = secretState(view)
        if (kept?.replacing === undefined) continue
        // Their list as kept, never the empty one of a friend whose log isn't loaded yet.
        await devices.loadFriend(view.id)
        const next = settle(kept, theirDevices(view.id))
        if (next !== undefined) await keepFriendSecret(view.id, next)
      }
      const own = devices.selfSecretState()
      const next = own === undefined ? undefined : settle(own, theirDevices(self))
      if (next !== undefined) await devices.setSelfSecretState(next)
    })
  }

  /**
   * Proposes a new secret for each kept from before with no replacement under way, or whose
   * winner came from a device since removed, and begins a new round for each marked after a
   * removal here, when there's someone to seal it to; otherwise it's tried again at the next
   * check.
   */
  function replaceOldSecrets() {
    return oneRekey(async () => {
      if (mailbox === undefined || closed || devices.status() !== 'active') return
      for (const view of friendList()) {
        const kept = secretState(view)
        if (kept === undefined || view.removedYouAt !== undefined) continue
        if (kept.renew === true) {
          // Sealed to their devices still on their list, under the tags of the secret they're
          // on, which the removed device may know but can't open what's sealed there.
          if ((await recipient(view.id, mailSecret(kept))) === undefined) continue
          const { next } = await begin(crypto, signer, kept, newSecret(), clock.now())
          // Kept only once its letters are in the outbox; otherwise begun again next check.
          if (await tellFriendWinner(view.id, next, undefined, [kept.secret]))
            await keepFriendSecret(view.id, next)
          continue
        }
        const gone = proposerGone(kept, countsFor(view.id))
        if (!needsReplacing(kept) && !gone) continue
        // Sealed to their devices and left under the old secret's tags, which is all a Pigeon
        // that hasn't moved yet looks under.
        const old = kept.replacing?.old ?? kept.secret
        if ((await recipient(view.id, old)) === undefined) continue
        const { next } = await propose(crypto, signer, kept, newSecret(), clock.now())
        if (await tellFriendWinner(view.id, next, undefined, [heldBefore(kept)]))
          await keepFriendSecret(view.id, next)
      }
      await replaceSelfSecret()
    })
  }

  async function replaceSelfSecret() {
    const kept = devices.selfSecretState()
    if (kept === undefined) return
    if (kept.renew === true) {
      // No other device of yours left: a new one kept here is enough.
      if (theirDevices(self).length === 0) {
        await devices.setSelfSecretState({ secret: newSecret(), sealed: true })
        if (selfSession !== undefined) await rooms.sync(selfSession)
        return
      }
      if ((await selfRecipient(undefined, mailSecret(kept))) === undefined) return
      const { next } = await begin(crypto, signer, kept, newSecret(), clock.now())
      if (!(await tellSelfWinner(next, [kept.secret]))) return
      await devices.setSelfSecretState(next)
      if (selfSession !== undefined) await rooms.sync(selfSession)
      return
    }
    const gone = proposerGone(kept, countsForSelf)
    if (!needsReplacing(kept) && !gone) return
    // Never handed to another device: nobody else can know it.
    if (everDevices(devices.own()).size <= 1) {
      await devices.setSelfSecretState({ secret: kept.secret, sealed: true })
      return
    }
    // No other device of yours to tell: a new one kept here is enough.
    if (theirDevices(self).length === 0) {
      await devices.setSelfSecretState({ secret: newSecret(), sealed: true })
      await askToCheckDevices()
      if (selfSession !== undefined) await rooms.sync(selfSession)
      return
    }
    const old = kept.replacing?.old ?? kept.secret
    if ((await selfRecipient(undefined, old)) === undefined) return
    const { next } = await propose(crypto, signer, kept, newSecret(), clock.now())
    if (!(await tellSelfWinner(next, [heldBefore(kept)]))) return
    await devices.setSelfSecretState(next)
    await askToCheckDevices()
    if (selfSession !== undefined) await rooms.sync(selfSession)
  }

  /**
   * A device that held the self secret and every pair secret was taken off your list here: each
   * is replaced at the next mail check, which starts now, by a new one sealed to the devices
   * still on the lists, so the removed device can't follow anyone to the new rooms or tags.
   */
  async function renewSecrets() {
    await oneRekey(async () => {
      for (const view of friendList())
        if (view.secret !== undefined && state.friends[view.id] !== undefined)
          setState('friends', view.id, 'renew', true)
      await saveFriends()
      const kept = devices.selfSecretState()
      if (kept !== undefined) await devices.setSelfSecretState({ ...kept, renew: true })
    })
    void checkMail().catch(() => undefined)
  }

  /**
   * The self secret was replaced because it may have been seen while a device was linked: My
   * Devices asks you to check every device on your list is yours, until you say so.
   */
  async function askToCheckDevices() {
    if (checkDevices()) return
    setCheckDevices(true)
    await store.set(KEYS.checkDevices, true)
  }

  let nextNote = 0
  function note(id: PeerId, kind: Note['kind']) {
    const view = state.friends[id]
    if (view === undefined) return
    nextNote += 1
    setState('friends', id, 'notes', [
      ...view.notes,
      { id: nextNote, kind, after: view.log.entries.length, at: clock.now() },
    ])
  }

  /** Session options about devices: who's who, and device logs both ways. */
  const deviceOptions = (id: PeerId) => ({
    ...twinOptions,
    accepts: (device: PeerId) => devices.classify(id, device),
    theirLog: () => devices.friendLog(id),
    authors: () => devices.authors(id),
    deviceLog: devices.own,
    onDeviceLog: async (log: DeviceLog) => {
      if (log.identity === self) await takeOwnLog(log)
      else if (log.identity === id && (await devices.takeFriend(id, log)))
        setState('friends', id, 'devices', devices.friendDeviceCount(id))
    },
  })

  /**
   * A friend's chat as a space, read from their record as it's stored: their id, the
   * friendship's incarnation, the chat's id and log, and the pair secret's rooms.
   */
  function pairSpaceOf(view: FriendView): PairSpace {
    const id = view.id
    return {
      kind: 'pair',
      key: id,
      id: () => state.friends[id]?.inc,
      chat: view.log.id,
      log: view.log,
      secrets: () => {
        const current = state.friends[id]
        const kept = current === undefined ? undefined : secretState(current)
        return kept === undefined ? [] : roomSecrets(kept)
      },
    }
  }

  async function startSession(id: PeerId) {
    if (spaces.has(id) || profile().handle === '') return
    const view = friend(id)
    if (view === undefined || view.removedYouAt !== undefined) return
    await devices.loadFriend(id)
    if (spaces.has(id)) return
    setState('friends', id, 'devices', devices.friendDeviceCount(id))
    await spaces.start(pairSpaceOf(view))
  }

  /**
   * The log you keep for a friend, loaded from storage if their session never started (one who
   * removed you, say): only a friend's own earlier log can vouch for their recovery.
   */
  async function knownLog(id: PeerId): Promise<DeviceLog | undefined> {
    if (friend(id) === undefined) return undefined
    await devices.loadFriend(id)
    return devices.friendLog(id)
  }

  /**
   * After pairing: a new friend's session starts; one you already had, paired again as after
   * their recovery, moves to the new secret's rooms and takes their new devices.
   */
  async function meet(id: PeerId) {
    if (!spaces.has(id)) {
      await startSession(id)
      return
    }
    setState('friends', id, 'devices', devices.friendDeviceCount(id))
    spaces.recheck(id)
    await spaces.sync(id)
  }

  async function addFriend(record: FriendRecord, log?: ChatLog) {
    letters?.remember(record.id)
    const existing = friend(record.id)
    if (existing !== undefined) {
      // Paired again, perhaps after they'd removed you: friends once more, in a new friendship,
      // so an unfriend another device of yours made before hearing of it ends only the old one
      // (#259). The old one ends everywhere once this device sees them in the new.
      const repaired = record.secret === undefined ? undefined : dataSync.newInc()
      if (repaired !== undefined) setState('friends', record.id, 'inc', repaired)
      setState('friends', record.id, {
        handle: cleanHandle(record.handle),
        name: nameOf(record.handle, existing.petname),
        removedYouAt: undefined,
        ...(record.secret === undefined
          ? {}
          : {
              secret: record.secret,
              sealed: record.sealed,
              replacing: record.replacing,
              prior: record.prior,
              renew: record.renew,
              begun: record.begun,
            }),
      })
      if (repaired !== undefined)
        await dataSync.began(record.id, repaired, cleanHandle(record.handle))
      return existing
    }
    // A friendship that begins here, rather than one read back or brought by a link bundle: no
    // chat from an earlier one with them comes back on a reload.
    if (log === undefined) await forgetChat(record.id)
    const inc = record.inc ?? (log === undefined ? dataSync.newInc() : undefined)
    const room = await pairRoom(crypto, self, record.id)
    const chat = log ?? emptyLog(room)
    // On the first start with read marks only, a chat kept from before counts as read up to where
    // it was, since unread wasn't kept then. After that, a chat with no mark has nothing read.
    const read = record.read ?? (readMarksBegin ? theirNewest(chat) : undefined)
    setState('friends', record.id, {
      ...record,
      ...(inc === undefined ? {} : { inc }),
      ...(read === undefined ? {} : { read }),
      handle: cleanHandle(record.handle),
      devices: 1,
      seesThisDevice: true,
      name: nameOf(record.handle, record.petname),
      fingerprint: await fingerprint(crypto, record.id),
      online: false,
      presence: { status: 'online', message: '' },
      typing: false,
      log: chat,
      unread: unreadAfter(chat, read, devices.isMine),
      notes: [],
    })
    if (inc !== undefined && record.inc === undefined)
      await dataSync.began(record.id, inc, cleanHandle(record.handle))
    return state.friends[record.id] as FriendView
  }

  // Invites: at most one live code at a time, kept across reloads until it's used or expires.
  // Whoever proves they hold it waits in `codeAsks` until you add or decline them.
  const [invite, setInvite] = createSignal<HostedInvite | undefined>(undefined)
  const [codeAsks, setCodeAsks] = createSignal<readonly CodeAsk[]>([])
  const [wrongTries, setWrongTries] = createSignal(0)
  /** The last code was stopped after too many wrong tries; cleared when a new one is made. */
  const [inviteStopped, setInviteStopped] = createSignal(false)
  const codeRequests = new Map<string, CodeRequest>()
  let stopHosting: (() => Promise<void>) | undefined

  function clearAsks() {
    codeRequests.clear()
    setCodeAsks([])
    setWrongTries(0)
  }

  /** Names each hosting, so one that was stopped never changes what a later one shows. */
  let hosting = 0

  async function stopInvite() {
    hosting += 1
    await stopHosting?.()
    stopHosting = undefined
    setInvite(undefined)
    clearAsks()
    await store.delete(KEYS.invite)
  }

  async function host(hosted: HostedInvite) {
    await stopHosting?.()
    stopHosting = undefined
    clearAsks()
    setWrongTries(hosted.wrongTries ?? 0)
    hosting += 1
    const run = hosting
    const seal = deps.seal
    if (
      profile().handle === '' ||
      hosted.expiresAt <= clock.now() ||
      seal === undefined ||
      (hosted.wrongTries ?? 0) >= MAX_WRONG_TRIES
    ) {
      if ((hosted.wrongTries ?? 0) >= MAX_WRONG_TRIES) setInviteStopped(true)
      await stopInvite()
      return
    }
    setInvite(hosted)
    const current = () => hosting === run && invite() !== undefined
    const stopThis = await hostInvite({
      crypto,
      seal: seal.crypto,
      pake: deps.pake,
      signer,
      transport,
      handle: profile().handle,
      now: clock.now,
      sleep: clock.sleep,
      code: hosted.code,
      newSecret,
      speaker: devices.speaker,
      knownLog,
      onRequest: (request) => {
        if (!current()) return
        codeRequests.set(request.key, request)
        const ask: CodeAsk = {
          key: request.key,
          id: request.friend.id,
          handle: request.friend.handle,
          fingerprint: request.fingerprint,
        }
        setCodeAsks((asks) => [...asks.filter((other) => other.key !== request.key), ask])
        events.onCodeAsk?.(ask)
      },
      onRequestGone: (key) => {
        if (!current()) return
        codeRequests.delete(key)
        setCodeAsks((asks) => asks.filter((ask) => ask.key !== key))
      },
      wrongTries: hosted.wrongTries ?? 0,
      onWrongTry: (count) => {
        const shown = invite()
        if (!current() || shown === undefined) return
        setWrongTries(count)
        const kept = { ...shown, wrongTries: count }
        setInvite(kept)
        void store.set(KEYS.invite, kept)
      },
      onTooManyTries: () => {
        if (!current()) return
        setInviteStopped(true)
        // The host leaves the room itself, once its last pake-wrong has gone.
        hosting += 1
        stopHosting = undefined
        setInvite(undefined)
        clearAsks()
        void store.delete(KEYS.invite)
      },
      onPaired: (paired, secret) => void welcome(paired, secret),
      refuse: isBlocked,
    })
    // Stopped or replaced while it was being joined: this one isn't wanted any more.
    if (hosting !== run) {
      await stopThis()
      return
    }
    stopHosting = stopThis
    void clock.sleep(hosted.expiresAt - clock.now()).then(() => {
      if (current()) void stopInvite()
    })
  }

  /** Adds someone who asked through your code. False if the code was used meanwhile. */
  async function approveAsk(key: string): Promise<boolean> {
    const request = codeRequests.get(key)
    if (request === undefined) return false
    return request.approve()
  }

  async function declineAsk(key: string): Promise<void> {
    const request = codeRequests.get(key)
    codeRequests.delete(key)
    setCodeAsks((asks) => asks.filter((ask) => ask.key !== key))
    await request?.decline()
  }

  async function welcome(paired: NewFriend, secret: string) {
    hosting += 1
    stopHosting = undefined
    setInvite(undefined)
    clearAsks()
    await store.delete(KEYS.invite)
    const view = await addFriend({
      id: paired.id,
      handle: paired.handle,
      addedAt: clock.now(),
      secret,
      sealed: true,
    })
    if (paired.devices !== undefined) await devices.takeFriend(paired.id, paired.devices)
    await saveFriends()
    await meet(paired.id)
    events.onPaired?.(view)
  }

  async function newInvite(): Promise<HostedInvite | undefined> {
    if (profile().handle === '' || devices.status() !== 'active' || deps.seal === undefined)
      return undefined
    setInviteStopped(false)
    const hosted = {
      code: newCode(deps.random(CODE_RANDOM_BYTES)),
      expiresAt: clock.now() + INVITE_LIFETIME_MS,
    }
    await store.set(KEYS.invite, hosted)
    await host(hosted)
    return invite()
  }

  // Load what's stored, then connect.
  const readMarksBegin = (await store.get(KEYS.readMarks)) !== true
  const { readable, unreadable } = splitFriendRecords(await store.get(KEYS.friends))
  // Counts include what earlier runs set aside, so every start says so again.
  const friendsAside = await setAside(KEYS.unreadableFriends, unreadable)
  /** Friend records this Pigeon can't read, as they were: handed on to a device linked from here. */
  const storedAside = await store.get(KEYS.unreadableFriends)
  const asideFriends: readonly unknown[] = Array.isArray(storedAside) ? storedAside : []
  if (friendsAside > 0) events.onFriendsSetAside?.(friendsAside)
  if (blockedAside > 0) events.onBlockedSetAside?.(blockedAside)
  if (farewellsAside > 0) events.onFarewellsSetAside?.(farewellsAside)
  for (const record of readable) {
    const room = await pairRoom(crypto, self, record.id)
    const log = await store.get(KEYS.log(record.id))
    await addFriend(record, isChatLog(log) && log.id === room ? log : emptyLog(room))
  }
  if (readMarksBegin) {
    if (readable.length > 0) await saveFriends()
    await store.set(KEYS.readMarks, true)
  }

  /** Sealing keys of your devices on your list, this one's included. */
  async function ownKeys() {
    const book = await mailBook(self)
    return [
      ...(ownSealing === undefined ? [] : [ownSealing]),
      ...Object.values(book.keys).filter((key) => devices.isOwnOther(key.device)),
    ]
  }

  /**
   * Friends from before your devices shared a log get the incarnation every device derives from
   * their id, and an add, so your other devices learn of them and can be sent their cards. One
   * the log already ended is left to be removed as any ended friendship is. Checked at every
   * start, not once: an add written while this device read as removed was never kept (#287).
   */
  async function nameOldFriendships() {
    const view = sharedLog.view()
    const ops: SharedOp[] = []
    let named = false
    for (const record of friendList()) {
      const inc = await oldIncarnation(crypto, record.id)
      if (record.inc === undefined) {
        setState('friends', record.id, 'inc', inc)
        named = true
      } else if (record.inc !== inc) continue
      if (!view.friendships.has(inc) && !view.ended.has(inc))
        ops.push({
          kind: 'add',
          friend: record.id,
          inc,
          name: cleanHandle(record.handle).slice(0, MAX_HANDLE_LENGTH),
        })
    }
    if (named) await saveFriends()
    if (ops.length > 0) await sharedLog.write(ops).catch(() => undefined)
  }

  /**
   * Farewell wins (0067, #295): a farewell this device still owes, for a friendship the shared
   * log hasn't ended, writes the tomb. Tombs are final, so a card for that friendship, here or on
   * another device of yours, never brings the friend back; pairing again is a new friendship.
   * Checked at every start and before cards are taken, as the tomb may not have been written
   * (this device read as removed, say) or may not have arrived.
   */
  async function tombFarewells() {
    const ended = sharedLog.view().ended
    const ops: SharedOp[] = farewells().flatMap(({ id, inc }) =>
      inc === undefined || ended.has(inc) ? [] : [{ kind: 'tomb', friend: id, inc }],
    )
    if (ops.length > 0) await sharedLog.write(ops).catch(() => undefined)
  }

  /** A friend through an invite link, either way round: saved with all a link says of them. */
  async function befriendByLink(found: LinkFriend) {
    const view = await addFriend({
      id: found.id,
      handle: found.handle,
      addedAt: clock.now(),
      secret: found.secret,
      sealed: true,
    })
    await devices.loadFriend(found.id)
    await devices.takeFriend(found.id, found.deviceLog)
    for (const key of found.keys)
      await heardKeys(found.id, { type: 'keys', device: key.device, sealing: key })
    if (found.lighthouses.length > 0)
      await heardKeys(found.id, { type: 'keys', device: found.id, lighthouses: found.lighthouses })
    await saveFriends()
    await meet(found.id)
    events.onPaired?.(view)
  }

  if (mailbox !== undefined)
    letters = createLetters({
      store,
      mailbox,
      device: signer.id,
      isMine: devices.isMine,
      random: deps.random,
      now: clock.now,
      sleep: clock.sleep,
      stopped: () => closed,
      chat: (id) => friend(id)?.log,
      connected: spaces.online,
      // Nobody to write to once they've removed you.
      recipient: async (id) =>
        friend(id)?.removedYouAt === undefined ? recipient(id, friendMailSecret(id)) : undefined,
      takeEntries: spaces.takeEntries,
    })
  for (const view of friendList()) void letters?.load(view.id).catch(() => undefined)

  if (mailbox !== undefined)
    groupLetters = createGroupLetters({
      store,
      device: signer.id,
      random: deps.random,
      now: clock.now,
      sleep: clock.sleep,
      stopped: () => closed || devices.status() !== 'active',
      groups: {
        chat: (id) => groups.log(id),
        recipients: (id) => groups.letterRecipients(id),
        head: (id) => groups.listHead(id),
        indexOf: (id, list) => groups.listIndex(id, list),
        addedAt: (id) => groups.addedAt(id),
        online: (id) => spaces.members(groupKey(id)),
        check: (id, letter) => groups.checkLetter(id, letter),
        takeEntries: (id, entries) => groups.takeEntries(id, entries),
      },
      seal: (id, member, letter, onStored) => mailGroupChat(id, member, letter, onStored),
    })
  for (const id of groups.holds()) void groupLetters?.load(id).catch(() => undefined)

  if (mailbox !== undefined && deps.seal !== undefined && makeClient !== undefined)
    inviteLinks = await loadInviteLinks({
      crypto,
      seal: deps.seal.crypto,
      signer,
      self,
      store,
      now: clock.now,
      random: deps.random,
      mailbox,
      client: (address) => lighthouseClient(address) as LighthouseClient,
      official: deps.lighthouses ?? [],
      lighthouses,
      inviteBase: deps.inviteBase,
      name: () => profile().handle,
      deviceLog: devices.own,
      active: () => devices.status() === 'active',
      ownKeys,
      knownLog,
      isFriend: (id) => friend(id) !== undefined,
      isBlocked,
      newSecret,
      befriend: befriendByLink,
      friendRecipient: (id) => recipient(id, friendMailSecret(id)),
      changed: () => tellOwnDevices(),
      isOwnOther: (device) => devices.isOwnOther(device),
      friendLogHeard: async (id, log) => {
        if (friend(id) === undefined) return
        await devices.loadFriend(id)
        if (!(await devices.takeFriend(id, log))) return
        setState('friends', id, 'devices', devices.friendDeviceCount(id))
        spaces.recheck(id)
      },
      stopped: () => closed,
    })
  await nameOldFriendships()
  await tombFarewells()
  // What the shared log already holds, applied: entries kept before a reload or a crash, or an
  // add and its tomb taken together, never show up as a change.
  await dataSync.apply(sharedLog.view()).catch(() => undefined)
  /** A removed friend heard: in person, or by receipt for the farewell left in their mailbox. */
  async function farewellHeard(id: PeerId) {
    // Closed meanwhile, perhaps to be forgotten: the store may be another's now.
    if (closed) return
    await dropFarewell(id)
    // Heard in person: the mailbox stops putting it again.
    await mailbox?.forget(id)
    const session = farewellSessions.get(id)
    farewellSessions.delete(id)
    if (session !== undefined) {
      rooms.forget(session)
      await session.close()
    }
    saidFarewells()
  }

  // Telling a removed friend: a session of its own that says unfriend once they're there.
  async function sayFarewell(record: FarewellRecord) {
    const { id } = record
    if (closed || farewellSessions.has(id)) return
    const chat = await pairRoom(crypto, self, id)
    await devices.loadFriend(id)
    const session: PairSession = startPairSession({
      ...deviceOptions(id),
      ...mailOptions,
      crypto,
      signer,
      friend: id,
      chat,
      rooms: [],
      handle: () => profile().handle,
      presence: () => ({ status: profile().status, message: profile().message }),
      log: emptyLog(chat),
      now: clock.now,
      random: deps.random,
      onEvent: (event) => {
        if (event.type !== 'online') return
        void session.unfriend().then(() => farewellHeard(id))
      },
    })
    farewellSessions.set(id, session)
    const secrets = [record.secret, record.old].filter((secret) => secret !== undefined)
    await rooms.place(session, () => pairRooms(crypto, secrets, clock.now()))
  }

  async function removeFriend(
    id: PeerId,
    options: { block: boolean; quiet?: boolean; keepChatFor?: string },
  ) {
    const view = friend(id)
    if (closed || view === undefined) return
    await spaces.stop(id)
    batch(() => {
      setState(
        'friends',
        produce((friends) => delete friends[id]),
      )
    })
    await saveFriends()
    // Kept only for the friendship a re-pairing elsewhere began, which its card picks up.
    if (options.keepChatFor === undefined) await forgetChat(id)
    else await keepChat(id, options.keepChatFor)
    await letters?.forget(id)
    // Ended on another device of yours, which tells them.
    if (options.quiet === true) return void (await devices.forgetFriend(id))
    // Who they are to mail, before their devices are forgotten: the farewell is sealed to them.
    const kept = secretState(view)
    const mailTo =
      view.removedYouAt === undefined && kept !== undefined
        ? await recipient(id, mailSecret(kept))
        : undefined
    await devices.forgetFriend(id)
    if (options.block && !isBlocked(id)) {
      await block(id, view.handle)
    }
    // They removed you first: there's nobody to tell.
    if (view.removedYouAt === undefined) {
      // Kept before anything is sent, so a tab that closes now still owes the farewell.
      const mailed = mailbox !== undefined && mailTo !== undefined
      const old = kept?.replacing?.heardAt === undefined ? kept?.replacing?.old : undefined
      const record: FarewellRecord = {
        id,
        ...(view.inc === undefined ? {} : { inc: view.inc }),
        ...(view.secret === undefined ? {} : { secret: view.secret }),
        ...(old === undefined ? {} : { old }),
        ...(mailed ? { mailed: true } : {}),
      }
      await keepFarewell(record)
      if (mailed) void mailbox.send('farewell', mailTo, {}).catch(() => undefined)
      await sayFarewell(record)
    }
  }

  // Your devices. They meet in a self room named from the self secret, where
  // device logs travel, so an approval or a removal on one reaches the rest.
  const selfChat = `self:${self}`
  async function startSelfSession() {
    if (selfSession !== undefined || devices.selfSecretState() === undefined) return
    const session = startPairSession({
      crypto,
      signer,
      friend: self,
      chat: selfChat,
      rooms: [],
      handle: () => profile().handle || 'Me',
      presence: () => ({ status: profile().status, message: profile().message }),
      log: emptyLog(selfChat),
      now: clock.now,
      random: deps.random,
      ...twinOptions,
      ...mailOptions,
      // Your own other devices: their sealing keys and Lighthouses, kept under your own id.
      // One heard for the first time (a device just linked, say) is passed on by mail, so a
      // device that's away can write to it.
      onEvent: (event) => {
        if (event.type === 'seen') void heardSelfIn(event.room, event.device).catch(() => undefined)
        if (event.type === 'keys')
          void heardKeys(self, event)
            .then((added) => (added ? tellOwnDevices() : undefined))
            .catch(() => undefined)
      },
      accepts: (device) => (devices.isOwnOther(device) ? 'friend' : undefined),
      authors: () => new Set(),
      deviceLog: devices.own,
      onDeviceLog: async (log) => {
        if (log.identity === self) await takeOwnLog(log)
      },
      profile: profileChange,
      onProfile: (change) => void takeProfile(change),
      sync: sharedLog.selfRoom,
    })
    selfSession = session
    // While a self secret from before is replaced, its rooms too, until another of your devices
    // is seen with the new one.
    await rooms.place(session, async () => {
      const kept = devices.selfSecretState()
      if (kept === undefined) return []
      const now = clock.now()
      const specs = await Promise.all(
        roomSecrets(kept).map((secret) => selfRoomsAt(crypto, secret, now)),
      )
      return specs.flat()
    })
  }

  /** Keeps a new profile and tells friends; `changedAt` when the name or message changed. */
  async function saveProfile(next: Profile, changedAt?: number) {
    const first = profile().handle === '' && next.handle !== ''
    const renamed = profile().handle !== next.handle
    // Before any await, so an older profile arriving meanwhile is already too old.
    if (changedAt !== undefined) profileChangedAt = changedAt
    setProfileSignal(next)
    await store.set(KEYS.profile, profile())
    if (changedAt !== undefined) await store.set(KEYS.profileChangedAt, changedAt)
    if (first) await connect()
    else spaces.announce()
    // Each open link's card shows the name you go by now.
    if (renamed && !first) void inviteLinks?.refresh().catch(() => undefined)
    // The code's host answers with the name it was started with.
    const current = invite()
    if (renamed && !first && current !== undefined) await host(current)
  }

  /** Your name from another of your devices: the newest change wins. */
  async function takeProfile(change: ProfileChange) {
    if (change.changedAt <= profileChangedAt || profile().handle === '') return
    // A time far ahead would outrank every later change, even after its device is removed.
    if (change.changedAt > clock.now() + PROFILE_CLOCK_SLACK_MS) return
    await saveProfile(
      { ...profile(), handle: change.handle, message: change.message },
      change.changedAt,
    )
  }

  /** Your device log arrived from another of your devices. */
  async function takeOwnLog(log: DeviceLog) {
    if (await devices.takeOwn(log)) await ownChanged()
  }

  let lastStatus = devices.status()
  /** Devices ever on your list and not on it now: removed, or left off by a recovery. */
  const removedNow = () => {
    const active = new Set(devices.devices().map((device) => device.id))
    return [...everDevices(devices.own())].filter((device) => !active.has(device))
  }
  const storedRemovals = await store.get(KEYS.removalsSeen)
  // On a first start with this, every removal so far counts as acted on.
  const firstSeen = new Set<PeerId>(
    Array.isArray(storedRemovals) && storedRemovals.every((id) => typeof id === 'string')
      ? (storedRemovals as PeerId[])
      : removedNow(),
  )
  if (!Array.isArray(storedRemovals)) await store.set(KEYS.removalsSeen, [...firstSeen])
  removalsSeen = firstSeen

  /**
   * Acts on any device taken off your list since the last time: on the device that writes your
   * list, every secret is marked to renew. The marks are kept before the removal is noted as
   * acted on, so a tab that closes between keeping the log and this does it when it next starts.
   * Invite links are left as they are: whoever opens one takes only its maker's cards and answers,
   * so a removed device can do nothing through another's links, and its own end within a week.
   */
  function actOnRemovals(): Promise<void> {
    // Nothing new: nothing to wait for.
    const seen = removalsSeen
    if (seen !== undefined && removedNow().every((device) => seen.has(device)))
      return Promise.resolve()
    // One at a time: a second run, from a log merged while the first waits, sees what it noted.
    const next = acting.then(actOnRemovalsNow, actOnRemovalsNow)
    acting = next.catch(() => undefined)
    return next
  }

  async function actOnRemovalsNow() {
    // Not yet read from storage: acted on once it is, at the end of starting.
    const seen = removalsSeen
    if (devices.status() !== 'active' || seen === undefined) return
    const removed = removedNow()
    if (removed.every((device) => seen.has(device))) return
    // Noted as acted on, here and in storage, only once the marks are kept: one that fails is
    // tried again at the next change or start.
    if (devices.isFirst()) await renewSecrets()
    await store.set(KEYS.removalsSeen, removed)
    removalsSeen = new Set(removed)
  }

  /** Tells everyone about a change to your device log, and acts on what it means here. */
  async function ownChanged() {
    // Each open link's card says your list as it is now.
    void inviteLinks?.refresh().catch(() => undefined)
    await actOnRemovals()
    void sharedLog.deviceLogChanged().catch(() => undefined)
    spaces.devicesChanged()
    void groups.logChanged(devices.own()).catch(() => undefined)
    for (const session of farewellSessions.values()) {
      session.recheck()
      session.shareDevices()
    }
    selfSession?.recheck()
    selfSession?.shareDevices()
    const status = devices.status()
    const was = lastStatus
    lastStatus = status
    // A removed device stops talking: nobody takes anything from it any more.
    if (status === 'removed' && was !== 'removed') {
      await disconnect()
      events.onDeviceRemoved?.()
    }
  }

  async function connect() {
    await startSelfSession()
    if (devices.status() === 'removed') return
    await Promise.all(friendList().map((view) => startSession(view.id)))
    if (profile().handle !== '') await groups.connect()
    if (profile().handle !== '') await Promise.all(farewells().map((record) => sayFarewell(record)))
    const stored = await store.get(KEYS.invite)
    if (isHostedInvite(stored)) await host(stored)
    void checkMail().catch(() => undefined)
  }
  await connect()
  if (unsharedLighthouses) tellOwnDevices()
  void inviteLinks?.resume().catch(() => undefined)
  // A removal kept in the log before a tab closed, but not acted on.
  await actOnRemovals()

  async function disconnect() {
    // A hosting still being joined sees this and stops itself.
    hosting += 1
    await stopHosting?.()
    stopHosting = undefined
    const farewellsHere = [...farewellSessions.values()]
    farewellSessions.clear()
    for (const session of farewellsHere) rooms.forget(session)
    await groups.disconnect()
    await Promise.all([spaces.stopAll(), ...farewellsHere.map((session) => session.close())])
  }

  // Linking a new device from this one: one code at a time, for 10 minutes.
  const [linking, setLinking] = createSignal<LinkingState | undefined>(undefined)
  let stopLinkHost: (() => Promise<void>) | undefined
  let linkRequest: LinkRequest | undefined

  /** Counts cancels, so a relay-only change can tell a link was closed while it ran. */
  let linkCancels = 0
  async function cancelLink() {
    linkCancels += 1
    await stopLinkHost?.()
    stopLinkHost = undefined
    linkRequest = undefined
    setLinking(undefined)
  }

  async function startLink(): Promise<LinkingState | undefined> {
    // Only the first device puts devices on the list, and not while a recovered
    // one waits for its whole list: a new device couldn't check it.
    const seal = deps.seal
    if (
      profile().handle === '' ||
      !devices.isFirst() ||
      isTailLog(devices.own()) ||
      seal === undefined
    )
      return undefined
    await cancelLink()
    const code = newCode(deps.random(CODE_RANDOM_BYTES))
    const expiresAt = clock.now() + LINK_LIFETIME_MS
    setLinking({
      code,
      link: `${deps.inviteBase}#${encodeDeviceLink(code, selfFingerprint)}`,
      expiresAt,
      wrongTries: 0,
      stopped: false,
    })
    const update = (change: (current: LinkingState) => LinkingState) => {
      const current = linking()
      if (current?.code === code) setLinking(change(current))
    }
    const stop = await hostLink({
      crypto,
      seal: seal.crypto,
      pake: deps.pake,
      signer,
      transport,
      code,
      handle: profile().handle,
      now: clock.now,
      sleep: clock.sleep,
      speaker: devices.speaker,
      onRequest: (request) => {
        if (linking()?.code !== code) return
        linkRequest = request
        update((current) => ({
          ...current,
          request: {
            device: request.device,
            fingerprint: request.fingerprint,
            name: deps.deviceName ?? 'Device',
          },
        }))
      },
      onRequestGone: () => {
        if (linking()?.code !== code) return
        linkRequest = undefined
        // Past its 10 minutes, the code ends with the request it was kept for.
        if (clock.now() >= expiresAt) {
          void cancelLink()
          return
        }
        update(({ request: _gone, ...current }) => current)
      },
      onWrongTry: (count) => update((current) => ({ ...current, wrongTries: count })),
      onTooManyTries: () => {
        update((current) => ({ ...current, stopped: true }))
        stopLinkHost = undefined
      },
    })
    // Closed, or another link started meanwhile: this one's room isn't kept.
    if (closed || linking()?.code !== code) {
      await stop()
      return undefined
    }
    stopLinkHost = stop
    void clock.sleep(LINK_LIFETIME_MS).then(() => {
      if (linking()?.code === code && linking()?.request === undefined) void cancelLink()
    })
    return linking()
  }

  const { bundle, exportData, importData } = createYourData({
    asideFriends: () => asideFriends,
    crypto,
    store,
    now: clock.now,
    self,
    devices,
    profile,
    settings,
    friends: friendList,
    blocked,
    isBlocked,
    disconnect,
  })

  /**
   * Not the device in your hand: its request is refused, and the code waits for yours, while it
   * lasts.
   */
  async function refuseLink() {
    const request = linkRequest
    const current = linking()
    if (request === undefined || current === undefined) return
    request.refuse()
    linkRequest = undefined
    if (clock.now() >= current.expiresAt) {
      await cancelLink()
      return
    }
    const { request: _refused, ...rest } = current
    setLinking(rest)
  }

  /** Puts the device that asked on your list under `name` and hands it everything. */
  async function confirmLink(name: string): Promise<'linked' | 'failed' | 'too-big'> {
    const request = linkRequest
    if (request === undefined) return 'failed'
    if (devices.selfSecret() === undefined) await devices.setSelfSecret(newSecret())
    // The first time, this device gets a name too, so My Devices can tell them apart.
    if (devices.own().entries.length === 0)
      await devices.change('name', signer.id, deps.deviceName ?? 'First device')
    // Everything has to fit one sealed letter, with room for the add about to be signed;
    // checked first, so a link that can't finish never puts a device on the list.
    if (canonicalBytes(bundle()).length > MAX_LINK_BUNDLE_BYTES) return 'too-big'
    // Gone already: nothing is signed for a device that can't be handed anything.
    if (!request.alive()) return 'failed'
    // Already on the list from a link that didn't finish: it's handed everything again.
    const listed = devices.isOwnOther(request.device)
    if (!listed && !(await devices.change('add', request.device, name.trim() || 'Device')))
      return 'failed'
    let sent: Awaited<ReturnType<LinkRequest['accept']>> | 'threw'
    try {
      sent = await request.accept(bundle())
    } catch {
      sent = 'threw'
    }
    // Its sealing key, checked in its request: your self mail can reach it straight away, before
    // the two ever meet in the self room (#249).
    if (sent === 'sent')
      await heardKeys(self, { type: 'keys', device: request.device, sealing: request.sealing })
    // Left on the list rather than removed, since a removal is final and the same browser could
    // never be linked again; linking it again hands it everything, and My Devices can remove it.
    if (sent !== 'sent') return 'failed'
    linkRequest = undefined
    stopLinkHost = undefined
    setLinking(undefined)
    await startSelfSession()
    await ownChanged()
    tellOwnDevices()
    return 'linked'
  }

  /** Checks and keeps a bundle from the device that linked this one. False if it doesn't hold. */
  async function takeBundle(value: Json, expected: PeerId): Promise<boolean> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const fields = value as Record<string, unknown>
    const sent = fields['deviceLog']
    const identity = fields['self']
    // The identity whose fingerprint was checked, and nobody else's.
    if (identity !== expected || !isDeviceLog(sent) || sent.identity !== identity) return false
    const log = sent
    if (!(await verifyDeviceLog(crypto, log))) return false
    const state = deviceState(log)
    if (!state.active.has(signer.id)) return false
    const secret = fields['selfSecret']
    // Friends one by one, as a newer Pigeon may keep some in a shape this one can't read: those
    // are set aside, counted at each start, and the rest come through.
    const friends = bundleFriends(fields['friends'])
    // Blocked people one by one too, so one record this Pigeon can't read never refuses the link.
    const blockedList = Array.isArray(fields['blocked'])
      ? splitBlockedRecords(fields['blocked'])
      : undefined
    const profileValue = fields['profile']
    const friendDevices = fields['friendDevices']
    if (!isPairSecret(secret) || friends === undefined || blockedList === undefined) return false
    if (!isProfile(profileValue)) return false
    const logs =
      typeof friendDevices === 'object' && friendDevices !== null
        ? Object.entries(friendDevices)
        : []
    await store.set(KEYS.profile, profileValue)
    // What's set aside is this identity's now, and kept before what's readable, so a tab closing
    // in between loses nothing: earlier records of this browser's are replaced, not added to.
    await store.set(KEYS.unreadableFriends, friends.unreadable as Json)
    await store.set(KEYS.unreadableBlocked, blockedList.unreadable as Json)
    await store.set(KEYS.unreadableFarewells, [])
    await store.set(KEYS.friends, friends.readable)
    await store.set(KEYS.blocked, blockedList.readable)
    // The profile is the other device's now; this one's old change time no longer applies.
    await store.delete(KEYS.profileChangedAt)
    // Nothing of a Pigeon left behind is said as this one, and none of its mail is looked for.
    for (const key of ['mail-outbox', 'mail-fetched', 'mail-seen']) await store.delete(key)
    await store.set(KEYS.farewells, [])
    for (const [id, value] of logs) {
      const friendLog = isDeviceLog(value) ? value : undefined
      if (
        friendLog !== undefined &&
        friendLog.identity === id &&
        (await verifyDeviceLog(crypto, friendLog))
      )
        await store.set(DEVICE_KEYS.friendDevices(id), friendLog)
    }
    await store.set(DEVICE_KEYS.deviceLog, log)
    // Handed over sealed to this device, after a live code it proved: as safe as the other
    // device's own, which that device replaces if it's from before. A replacement under way
    // there carries on here.
    const replacing = fields['selfReplacing']
    const prior = fields['selfPrior']
    // A bundle from a Pigeon that didn't say is taken as sealed, as before.
    await store.set(DEVICE_KEYS.selfSecretState, {
      secret,
      ...(fields['selfSealed'] === false && !isReplacing(replacing) ? {} : { sealed: true }),
      ...(isReplacing(replacing) ? { replacing } : {}),
      ...(isReplacing(replacing) && isReplacing(prior) ? { prior } : {}),
    })
    await store.set(DEVICE_KEYS.selfSecret, secret)
    // Last: with `self` set, this browser is that identity from its next start.
    await store.set(DEVICE_KEYS.self, identity)
    return true
  }

  const { emptyHere, leavingTells, leave, recoverIdentity, joinIdentity } = createIdentityMoves({
    crypto,
    signer,
    store,
    clock,
    transport,
    pake: deps.pake,
    ...(deps.deviceName === undefined ? {} : { deviceName: deps.deviceName }),
    seal: deps.seal,
    ownSealing,
    self,
    selfFingerprint,
    devices,
    friends: friendList,
    farewells,
    farewellWatch: {
      hear: (onSaid) => {
        onFarewellSaid = onSaid
      },
      wait: (resolve) => {
        farewellsSaid.push(resolve)
      },
    },
    twin,
    closed: () => closed,
    linking,
    newSecret,
    removeFriend,
    close,
    takeBundle,
  })

  /** Relay-only changes, one at a time: two that overlapped could each host a room. */
  let relayChange: Promise<void> = Promise.resolve()
  function setRelayOnly(relayOnly: boolean): Promise<void> {
    const next = relayChange.then(() => applyRelayOnly(relayOnly))
    relayChange = next.catch(() => undefined)
    return next
  }
  async function applyRelayOnly(relayOnly: boolean) {
    if (closed || settings().relayOnly === relayOnly) return
    setSettings({ ...settings(), relayOnly })
    await store.set(KEYS.settings, settings())
    if (relayOnly) mailWaits.stop()
    // Registering names this device to its Lighthouses: off while you go through the relay.
    if (relayOnly) void push?.turnOff().catch(() => undefined)
    // A connection open to a Lighthouse relay-only now refuses closes, so it isn't kept up.
    for (const [key, address] of clientAddresses)
      if (!mayReach(address)) lighthouseClients.get(key)?.close()
    // Every room this Pigeon hosts is joined again under the new policy: friends', the code you
    // host, your own devices' room, and a device link you're showing, which gets a new code.
    // A link a device has already answered is left to finish: that device was reached the old
    // way already, and taking the room away would add it without handing it anything.
    const showingLink = linking() !== undefined && linking()?.request === undefined
    if (showingLink) await cancelLink()
    const cancels = linkCancels
    await disconnect()
    await stopSelfSession()
    if (closed) return
    await connect()
    // Not when the link was closed or another started meanwhile.
    if (showingLink && !closed && linkCancels === cancels) await startLink()
  }

  async function setHearAtOnce(on: boolean): Promise<void> {
    if (closed || (settings().hearAtOnce !== false) === on) return
    setSettings({ ...settings(), hearAtOnce: on })
    await store.set(KEYS.settings, settings())
    if (!on) mailWaits.stop()
  }

  /** Stops everything: no rooms, no sessions, no link or invite hosting. */
  async function close() {
    closed = true
    mailWaits.stop()
    stopWaking?.()
    // A relay-only change halfway through would host rooms again after they're stopped.
    await relayChange
    for (const client of lighthouseClients.values()) client.close()
    await cancelLink()
    await disconnect()
    await groups.close()
    await stopSelfSession()
  }

  async function stopSelfSession() {
    const leaving = selfSession
    selfSession = undefined
    if (leaving !== undefined) {
      rooms.forget(leaving)
      await leaving.close()
    }
  }

  // What the worker did while Pigeon was closed, before the first look registers anything.
  void push
    ?.start()
    .then(writePushTable)
    .catch(() => undefined)
  mailSchedule.run()

  // Rooms are renamed each UTC day, with both joined around midnight.
  void (async () => {
    while (!closed) {
      await clock.sleep(untilPairDaysChange(clock.now()))
      if (closed) return
      await rooms.syncAll()
    }
  })()

  return {
    /** Your identity, the same on all your devices: what friends and birds know you by. */
    self,
    /** This device's own key. */
    device: signer.id,
    /** Whether a chat entry is yours, from any of your devices. */
    isMine: devices.isMine,
    deviceStatus: devices.status,
    /** This device's key was heard from another run: a copied profile. */
    twin,
    devices: devices.devices,
    /**
     * The secret your devices meet with was replaced, since it may have been seen while a device
     * was linked: My Devices asks you to check every device on the list is yours.
     */
    checkDevices,
    /** You've checked: My Devices stops asking. */
    async devicesChecked() {
      setCheckDevices(false)
      await store.delete(KEYS.checkDevices)
    },
    /** A first device with nobody on it: it can be linked to another identity. */
    canJoin: emptyHere,
    /** Recovered, and waiting for an old friend to hand back the whole list. */
    waitingForList: () => isTailLog(devices.own()),
    linking,
    startLink,
    confirmLink,
    refuseLink,
    cancelLink,
    joinIdentity,
    leavingTells,
    leave,
    exportData,
    importData,
    /** This is the first device, the only one that links and removes devices. */
    isFirstDevice: devices.isFirst,
    /** Your recovery key's public half, while you have one. */
    recoveryKey: devices.recoveryKey,
    /** The epoch a recover with your current key would start. */
    nextEpoch: () => devices.epoch() + 1,
    /** Commits your list to a new recovery key, on the first device while it has none. */
    async commitRecoveryKey(key: PeerId): Promise<boolean> {
      if (!(await devices.commitRecoveryKey(key))) return false
      await ownChanged()
      tellOwnDevices()
      return true
    },
    /**
     * Uses your recovery key on this device, which is already you: it writes your list from now
     * on, the others stay only if `keepOthers`, and `next` is the key from now on.
     */
    async recoverHere(key: Signer, keepOthers: boolean, next: PeerId): Promise<boolean> {
      const here = devices.devices().find((device) => device.here)
      const keep = devices
        .devices()
        .filter((device) => device.here || keepOthers)
        .map((device) => ({ device: device.id, name: device.name }))
      if (here === undefined) return false
      const before = devices.devices().map((device) => device.id)
      const off = before.filter((id) => !keep.some((kept) => kept.device === id))
      if (!(await devices.recoverHere(key, keep, next, sharedLog.removalAt(off)))) return false
      await ownChanged()
      // Devices the recovery left off are told, so they stop talking.
      tellOwnDevices(before)
      return true
    },
    recoverIdentity,
    /** True the first time it's asked: whether to remind you to make a recovery key. */
    async remindRecoveryOnce(): Promise<boolean> {
      if ((await store.get(KEYS.recoveryReminded)) === true) return false
      await store.set(KEYS.recoveryReminded, true)
      return true
    },
    /** Takes a device off your list, from the first device. */
    async removeDevice(id: PeerId) {
      // Signed later than every entry of its in your shared log, which then stop counting there.
      if (!(await devices.change('remove', id, undefined, sharedLog.removalAt([id])))) return
      await ownChanged()
      // The removed device is told too, so it stops talking even if it's never in the self room.
      tellOwnDevices([id])
    },
    async renameDevice(id: PeerId, name: string) {
      if (name.trim() === '' || !(await devices.change('name', id, name))) return
      await ownChanged()
      tellOwnDevices()
    },
    selfFingerprint,
    /**
     * Where one of the chat's messages is: sealing, left at Lighthouses, received, or come by
     * letter. Received only on their word (a sync of theirs that holds it, or a receipt), so
     * nothing for one that went straight to them that they haven't said they hold. Call
     * `loadLetters` when the chat opens.
     */
    messageRoute: (id: PeerId, entry: LogEntry) => letters?.route(id, entry),
    loadLetters: (id: PeerId) => {
      // The chat is open: its notifications have done their job.
      const chat = friend(id)?.log.id
      if (chat !== undefined) void deps.push?.device.closeNotifications(chat)
      return letters?.load(id) ?? Promise.resolve()
    },
    /** Invite links this device made, with who asked through each. */
    inviteLinks: () => inviteLinks?.links() ?? [],
    /** Invite links your other devices made. */
    inviteLinksElsewhere: () => inviteLinks?.elsewhere() ?? [],
    /** Requests you sent through someone's link, waiting for their answer. */
    sentAsks: () => inviteLinks?.asks() ?? [],
    /** Makes an invite link; undefined when this Pigeon can't reach Lighthouses. */
    makeInviteLink: (options: { lifetime: number; uses: number }) =>
      inviteLinks?.make(options) ??
      Promise.resolve({ ok: false as const, error: 'not-stored' as const }),
    cancelInviteLink: (secret: string) => inviteLinks?.cancel(secret) ?? Promise.resolve(),
    approveRequest: (secret: string, identity: PeerId) =>
      inviteLinks?.approve(secret, identity) ?? Promise.resolve(false),
    declineRequest: (secret: string, identity: PeerId) =>
      inviteLinks?.decline(secret, identity) ?? Promise.resolve(),
    /**
     * Decides on a request through a link another device of yours made: written to your shared
     * log, for that device to carry out when it next runs.
     */
    async decideElsewhere(
      secret: string,
      identity: PeerId,
      at: number,
      kind: 'approve' | 'decline',
    ): Promise<boolean> {
      const link = inviteLinks?.elsewhere().find((other) => other.secret === secret)
      const request = link?.requests.find((r) => r.identity === identity && r.at === at)
      if (link === undefined || request?.state !== 'waiting') return false
      await sharedLog.write([
        { kind, link: await linkId(crypto, secret), asker: identity, asked: at },
      ])
      return true
    },
    /** What your devices decided on a request through a link of `id`, if anything yet. */
    decisionOn: (id: string, identity: PeerId, at: number): 'approve' | 'decline' | undefined =>
      sharedLog
        .view()
        .decisions.get(requestKey({ link: id, asker: identity, asked: at }))
        ?.find((decision) => decision.device === signer.id || devices.isOwnOther(decision.device))
        ?.kind,
    /** Looks up someone's invite link at the Lighthouses. */
    openInviteLink: (text: string): Promise<OpenedLink> =>
      inviteLinks?.open(text) ??
      Promise.resolve({ ok: false as const, error: 'not-found' as const }),
    /** Asks to be friends through a link opened with `openInviteLink`. */
    askThroughLink: (opened: Extract<OpenedLink, { ok: true }>) =>
      inviteLinks?.ask(opened) ?? Promise.resolve('not-sent' as const),
    forgetAsk: (reply: string) => inviteLinks?.forgetAsk(reply) ?? Promise.resolve(),
    /** Where friends leave mail for this Pigeon. */
    lighthouses,
    /** Changes where mail is left for you, and says so to friends and your other devices. */
    async setLighthouses(next: readonly LighthouseAddress[]) {
      // Later than any change this device has seen, even with a clock that's behind.
      await saveLighthouses(next, Math.max(clock.now(), lighthousesChangedAt + 1))
      tellOwnDevices()
    },
    /** What `id`'s devices (your own, under your own id) said about their mail. */
    mailBook,
    /** Looks for mail now, rather than at the next few-minute check. */
    checkMail,
    /**
     * What Check Now shows: when Pigeon last finished looking for mail (undefined before the
     * first look) and whether a look is under way or waiting for its turn.
     */
    mailLook: () => ({ at: lookedAt(), state: lookState() }),
    /**
     * Check Now: looks for mail as soon as the scheduler allows, through the same path as a tab
     * shown or a message sent, so two looks never run at once and one never starts within
     * MAIL_MIN_GAP_MS of the last. Says how long it waits for that gap (0 when it starts at
     * once); a look already under way is followed by this one.
     */
    checkNow(): number {
      const wait = gapLeft()
      lookSoon(0)
      return wait
    },
    /**
     * Try Again: puts at once what you wrote to `id` that no Lighthouse took yet, and says each
     * message's way as it is. True when nothing is left unsent.
     */
    tryAgain: (id: PeerId) => letters?.tryAgain(id) ?? Promise.resolve(false),
    /**
     * Whether a Lighthouse answers, and what it says it runs: its own claim, which nothing in
     * Pigeon relies on.
     */
    async checkLighthouse(
      address: LighthouseAddress,
    ): Promise<Result<LighthouseSoftware, ClientError | 'no-client'>> {
      // Only Network asks, for one on your list or one you're adding: you chose it, so it's
      // reached at any address, private and local ones included, relay-only or not.
      if (lighthouseClient(address) === undefined) return err('no-client')
      const client = chosenClients.get(`${address.id} ${address.url} ${address.pass ?? ''}`)
      if (client === undefined) return err('no-client')
      return client.hello()
    },
    profile,
    async setProfile(next: Profile) {
      const handle = next.handle.trim().slice(0, MAX_HANDLE_LENGTH)
      const message = next.message.slice(0, MAX_PERSONAL_MESSAGE_LENGTH)
      const named = handle !== profile().handle || message !== profile().message
      // Later than any change this device has seen, even with a clock that's behind.
      const at = named ? Math.max(clock.now(), profileChangedAt + 1) : undefined
      await saveProfile({ ...next, handle, message }, at)
      if (named) {
        selfSession?.announce()
        tellOwnDevices()
      }
    },
    friends: friendList,
    friend,
    onlineCount,
    groups: () => {
      groupsVersion()
      return groups.list()
    },
    group: (id: string) => {
      groupsVersion()
      return groups.group(id)
    },
    async createGroup(name: string, friendIds: readonly PeerId[] = []) {
      for (const id of friendIds) await devices.loadFriend(id)
      return groups.create(name, friendIds)
    },
    renameGroup: (id: string, name: string) => groups.rename(id, name),
    async addGroupMember(id: string, friendId: PeerId) {
      await devices.loadFriend(friendId)
      return groups.add(id, friendId)
    },
    removeGroupMember: (id: string, memberId: PeerId) => groups.remove(id, memberId),
    leaveGroup: (id: string) => groups.leave(id),
    muteGroup: (id: string, until: number | undefined) => groups.mute(id, until),
    pinGroup: (id: string, removeMemberIds: readonly PeerId[], head: string) =>
      groups.pin(id, removeMemberIds, head),
    async sendGroup(id: string, text: string) {
      const trimmed = text.trim()
      if (trimmed === '' || devices.status() !== 'active' || !groups.canChat(id)) return
      await spaces.send(groupKey(id), trimmed)
      lookSoon(MAIL_AFTER_SEND_MS)
    },
    /** Call on every edit of a group's draft; it throttles what goes on the wire. */
    typingGroup: (id: string, active: boolean) => spaces.typing(groupKey(id), active),
    /**
     * Where one of a group's messages stands: who has it, who it's mailed to and who it isn't
     * mailed to yet, and who joined after it was written.
     */
    groupDelivery(id: string, entry: LogEntry): GroupDelivery | undefined {
      groupsVersion()
      const view = groups.group(id)
      if (view === undefined || groupLetters === undefined) return undefined
      const others = view.members.filter((member) => !member.you).map((member) => member.id)
      return groupLetters.delivery(id, entry, others)
    },
    markGroupRead: (id: string) => {
      // The group is open: its notifications have done their job.
      void deps.push?.device.closeNotifications(groupKey(id))
      void groups.markRead(id).catch(() => undefined)
    },
    dismissGroupNotice: (id: string) => groups.dismiss(id),
    /** How many signaling relays are reachable now, where the transport can tell. */
    relays: () => transport.relays?.(),
    invite,
    inviteLink: () => {
      const current = invite()
      return current === undefined
        ? undefined
        : inviteLink(deps.inviteBase, current.code, selfFingerprint)
    },
    inviteCode: () => {
      const current = invite()
      return current === undefined ? undefined : formatCode(current.code)
    },
    newInvite,
    /** People who proved they hold your code, waiting for you to add or decline them. */
    codeAsks,
    approveAsk,
    declineAsk,
    /** Wrong confirmations your current code has had. */
    wrongTries,
    /** Your last code was stopped after too many wrong tries. */
    inviteStopped,
    /**
     * Answers someone's invite and waits to hear who they are. Nothing is agreed until the
     * returned offer is confirmed, which adds the friend on both sides.
     */
    async open(
      target: Invite,
      until: Promise<void>,
      onStep?: (step: OpenStep) => void,
    ): Promise<OpenedInvite> {
      if (isOwnCode(invite()?.code, target) || target.fingerprint === selfFingerprint)
        return { ok: false, error: 'own' }
      if (deps.seal === undefined || ownSealing === undefined)
        return { ok: false, error: 'stopped' }
      const result = await openInvite({
        crypto,
        seal: deps.seal.crypto,
        sealer: deps.seal.sealer,
        sealing: ownSealing,
        pake: deps.pake,
        signer,
        transport,
        handle: profile().handle,
        now: clock.now,
        invite: target,
        until,
        sleep: clock.sleep,
        speaker: devices.speaker,
        knownLog,
        ...(onStep === undefined ? {} : { onStep }),
      })
      if (!result.ok) return result
      const { offer } = result
      if (offer.friend.id === self) {
        await offer.cancel()
        return { ok: false, error: 'own' }
      }
      if (isBlocked(offer.friend.id)) {
        await offer.cancel()
        return { ok: false, error: 'blocked', handle: offer.friend.handle }
      }
      return {
        ok: true,
        offer: {
          ...offer,
          async confirm(confirmUntil: Promise<void>) {
            const accepted = await offer.confirm(confirmUntil)
            if (accepted === false || accepted === 'declined') return accepted
            // The inviter made the secret, so they hold it: meet only in its rooms.
            await addFriend({
              id: offer.friend.id,
              handle: offer.friend.handle,
              addedAt: clock.now(),
              secret: accepted.secret,
              sealed: true,
            })
            if (offer.friend.devices !== undefined)
              await devices.takeFriend(offer.friend.id, offer.friend.devices)
            await saveFriends()
            await meet(offer.friend.id)
            return true
          },
        },
      }
    },
    async send(id: PeerId, text: string) {
      const trimmed = text.trim()
      if (trimmed === '' || devices.status() !== 'active') return
      await spaces.send(id, trimmed)
      lookSoon(MAIL_AFTER_SEND_MS)
    },
    /** Call on every edit of the draft; it throttles what goes on the wire. */
    typing: spaces.typing,
    buzz(id: PeerId) {
      if (spaces.buzz(id)) note(id, 'buzz-out')
    },
    fingerprintOf: (id: PeerId) => fingerprint(crypto, id),
    /** The traits of someone's pixel pigeon (docs/design.md, Avatars). */
    avatarOf: (id: PeerId) => avatarFor(crypto, id),
    markRead: (id: PeerId) => {
      const view = state.friends[id]
      if (view === undefined) return
      const read = laterMark(view.read, theirNewest(view.log))
      if (view.unread !== 0) setState('friends', id, 'unread', 0)
      if (read === undefined || (view.read !== undefined && compareMarks(read, view.read) === 0))
        return
      setState('friends', id, 'read', read)
      keepUntilWritten(saveFriends())
      sharedLog.chatsChanged()
    },
    isFriend,
    rename: dataSync.rename,
    mute: dataSync.mute,
    muted,
    remove: dataSync.remove,
    blocked,
    unblock: dataSync.unblock,
    settings,
    /** Turns relay-only connections on or off, and reconnects everything to match. */
    setRelayOnly: dataSync.setRelayOnly,
    setHearAtOnce,
    /** Push while Pigeon is closed, where the browser has it: the Network switch. */
    push:
      push === undefined
        ? undefined
        : {
            state: push.state,
            support: push.support,
            turnOn: push.turnOn,
            turnOff: push.turnOff,
            setNames: push.setNames,
          },
    /**
     * Work in flight that a reload would cut short or repeat: a chat saved to storage a moment
     * ago and not yet written, and a letter being sealed and put. What else is going on survives
     * a reload as it does a closing tab (the outbox, mail already fetched, a removal still to be
     * acted on and a pair secret being replaced are kept as they go and picked up on the next
     * start), so it isn't counted.
     */
    inFlight: () =>
      writes.size > 0 || (letters?.busy() ?? false) || (groupLetters?.busy() ?? false),
    /** For a closing tab: friends see you go offline at once. */
    goodbye() {
      spaces.goodbye()
    },
    close,
  }
}
