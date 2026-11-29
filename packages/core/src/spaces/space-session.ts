// Talking to a group's member devices in its space rooms (ADR-0067, The room and the ephemeral
// channel). A pair session's protocol (chat/pair-session.ts) for any number of members: prove
// each connection, catch the chat and the group's state up across all of them, and pass presence
// and typing along. Several daily rooms can carry it at once around midnight; every envelope
// names `space:<id>` as its room, whichever room carried it. Pure protocol over Rooms: the app
// holds the group and the log, and decides who is in.
//
// - A connection counts once its hello signs the nonce this side sent on it and the channel's
//   swapped fingerprints, from a device `accepts` takes: one active on a live member's newest log,
//   or another of your own. Until then it's sent your device log and the nonce, and nothing else,
//   and nothing it sends counts. A departed member's device that still holds an old secret gets
//   no further than that.
// - `recheck` lets go at once of every connection `accepts` no longer takes, as after a tomb or a
//   device removal. A member goes offline with their last proved connection.
// - Presence, typing and bye go only to live co-members' connections, never your own devices.
//   Chat entries and the group's state go to every proved connection.
// - `space-state` never carries a secret: it's built here from its own fields only, and the
//   envelope refuses one with a `secret` or `pad`.

import { AVATAR_VERSION } from '../avatar/avatar.ts'
import {
  appendMessage,
  batchEntries,
  type ChatLog,
  type LogEntry,
  type LogSummary,
  mergeEntries,
  missingFrom,
  summarize,
} from '../chat/chat-log.ts'
import type { DeviceLog } from '../devices/device-log.ts'
import { base32DecodeExact, base32Encode, bytesEqual, hexDecode } from '../encoding/bytes.ts'
import { canonicalBytes, canonicalJson, type Json } from '../encoding/canonical.ts'
import type { Crypto, Signer } from '../identity/crypto.ts'
import type { PeerId } from '../identity/identity.ts'
import type { LighthouseAddress } from '../lighthouse/address.ts'
import { type SealingKey, verifySealingKey } from '../mail/mail.ts'
import {
  type Body,
  MAX_MESSAGE_BYTES,
  NONCE_BYTES,
  openEnvelope,
  type Status,
  sealEnvelope,
} from '../messages/envelope.ts'
import type { ChannelBinding, ConnectionId, Room, RoomName } from '../transport/transport.ts'
import { spaceChat } from './space-rooms.ts'
import type { SpaceSummary } from './space-summary.ts'

/** Room left in an envelope for everything around a batch of entries, or a state body. */
export const SPACE_BATCH_BYTES: number = MAX_MESSAGE_BYTES - 4 * 1024

export interface SpacePresence {
  readonly status: Status
  readonly message: string
}

/** Who a device is in the group: a live member's, and whether that member is you. */
export interface SpaceAccepted {
  readonly member: PeerId
  readonly self: boolean
}

/** A `space-state` body without its type: `mail:space`'s fields, less `secret` and `pad`. */
export type SpaceStateBody = Omit<Extract<Body, { type: 'space-state' }>, 'type'>

export type SpaceSessionEvent =
  /** A co-member's first connection proved; `avatar` is the version their bird is drawn with. */
  | {
      readonly type: 'online'
      readonly member: PeerId
      readonly handle: string
      readonly avatar: number
    }
  /** A co-member's last proved connection went. */
  | { readonly type: 'offline'; readonly member: PeerId }
  /** A co-member, already online, said another handle. */
  | { readonly type: 'renamed'; readonly member: PeerId; readonly handle: string }
  /** One of a co-member's devices said its sealing key (signed by that very device) or Lighthouses. */
  | {
      readonly type: 'keys'
      readonly member: PeerId
      readonly device: PeerId
      readonly sealing?: SealingKey
      readonly lighthouses?: readonly LighthouseAddress[]
    }
  /** The newest presence a co-member sent, from any of their devices. */
  | {
      readonly type: 'presence'
      readonly member: PeerId
      readonly device: PeerId
      readonly presence: SpacePresence
    }
  | {
      readonly type: 'typing'
      readonly member: PeerId
      readonly device: PeerId
      readonly active: boolean
    }
  /** A proved device (a co-member's or your own) said how far it has the chat. */
  | {
      readonly type: 'has'
      readonly member: PeerId
      readonly device: PeerId
      readonly have: LogSummary
    }
  /** A co-member's device proved itself with a hello in `room`: on every one. */
  | {
      readonly type: 'seen'
      readonly member: PeerId
      readonly device: PeerId
      readonly room: RoomName
    }
  /** A co-member proved who they are in `room`: on their first hello there. */
  | { readonly type: 'met'; readonly member: PeerId; readonly room: RoomName }
  | { readonly type: 'log'; readonly log: ChatLog }

export interface SpaceSessionOptions {
  readonly crypto: Crypto
  readonly signer: Signer
  /** The group's id. Every envelope is signed for `space:<id>`, in whichever room. */
  readonly space: string
  readonly rooms: readonly Room[]
  readonly handle: () => string
  readonly presence: () => SpacePresence
  /** The version your bird is drawn with. */
  readonly avatar?: (() => number) | undefined
  /** The group's chat as stored. The session keeps its own copy and reports every change. */
  readonly log: ChatLog
  readonly now: () => number
  /** Random bytes, for the nonce each connection is sent. */
  readonly random: (length: number) => Uint8Array
  readonly onEvent: (event: SpaceSessionEvent) => void
  /**
   * Who a device is: active on a live member's newest log, or another active device of yours;
   * undefined for anyone else, a departed member's devices among them. Asked for every message.
   */
  readonly accepts: (device: PeerId) => SpaceAccepted | undefined
  /**
   * Whose chat entries count: live members' active devices, a removed device's entries before
   * its removal, and a departed member's up to the cut (`chatCounts`). Only entries that count
   * are taken, or passed on.
   */
  readonly authors: () => ReadonlySet<PeerId> | ((entry: LogEntry) => boolean)
  /** Your device log, sent ahead of the nonce on every connection. */
  readonly deviceLog?: (() => DeviceLog | undefined) | undefined
  /** A device log arrived; resolves once it's been taken in, before anything after it is read. */
  readonly onDeviceLog?: ((log: DeviceLog) => Promise<void>) | undefined
  /** What this device holds of the group, as `summarizeSpace` says it. */
  readonly summary: () => Promise<SpaceSummary>
  /** What a proved device lacks, by its summary, in bodies of at most `SPACE_BATCH_BYTES`. */
  readonly missingState: (
    member: PeerId,
    device: PeerId,
    summary: SpaceSummary,
  ) => Promise<readonly SpaceStateBody[]>
  /**
   * State a proved device sent. Resolves once it's been taken in, before anything after it is
   * read; each item in it counts only by its own signature. `recheck` follows.
   */
  readonly takeState: (member: PeerId, device: PeerId, state: SpaceStateBody) => Promise<void>
  /** This device's sealing key, said in every hello. */
  readonly sealing?: (() => SealingKey | undefined) | undefined
  /** Where to leave mail for this Pigeon, said in every hello. */
  readonly lighthouses?: (() => readonly LighthouseAddress[]) | undefined
  /** This run's id, said in every hello. */
  readonly instance?: string | undefined
  /** A hello signed with this device's own key came from another run: a copied profile. */
  readonly onTwin?: (() => void) | undefined
}

export interface SpaceSession {
  /** Co-members with a proved connection now. */
  online(): readonly PeerId[]
  send(text: string): Promise<void>
  /** Takes in entries that came another way (by letter), with the checks a sync uses. */
  takeEntries(entries: readonly LogEntry[]): Promise<void>
  typing(active: boolean): void
  /** Tells co-members you're leaving, synchronously, with a bye signed ahead of time. */
  goodbye(): void
  /** Tells co-members about a new handle or presence. */
  announce(): void
  /** Tells every proved device what you hold now, of the group and the chat, after a change. */
  announceSpace(): void
  /** Sends your device log again to everyone here, after it changed. */
  shareDevices(): void
  /**
   * Lets go at once of connections from devices `accepts` no longer takes, and answers devices
   * it now takes that were held back.
   */
  recheck(): void
  rooms(): readonly RoomName[]
  addRoom(room: Room): void
  removeRoom(name: RoomName): Promise<void>
  close(): Promise<void>
}

/** A connection in one of the session's rooms. */
type Link = string
const link = (room: RoomName, connection: ConnectionId): Link => `${room}\n${connection}`

/** Most nonces answered on one connection: one per greeting, and a greeting is rare. */
const MAX_ANSWERED = 8

interface Proved {
  readonly device: PeerId
  readonly member: PeerId
  readonly self: boolean
}

/** One connection id's time in a room, from when it's first heard or greeted until it leaves. */
interface Token {
  /** The nonce sent on it, which its hello must sign. */
  sent?: Uint8Array
  /** The nonce it sent last, which this side's hello to it signs. */
  theirs?: string
  /** A device `accepts` didn't take when it last spoke here: greeted again once it does. */
  held?: PeerId
  /** Every nonce heard on it, each answered at most once. */
  readonly answered: Set<string>
  /** Who its bound hello proved it to be, until it says bye or is dropped. */
  proved?: Proved
}
const newToken = (): Token => ({ answered: new Set() })

const sameWho = (a: SpaceAccepted | undefined, b: SpaceAccepted) =>
  a !== undefined && a.member === b.member && a.self === b.self

/** What your own other devices may send: the chat and the group's state. */
const SELF: ReadonlySet<Body['type']> = new Set([
  'log-sync',
  'log-entries',
  'space-summary',
  'space-state',
  'bye',
])
/** What a co-member's device may send, besides its hello. */
const MEMBER: ReadonlySet<Body['type']> = new Set([...SELF, 'presence', 'typing'])
/**
 * What still counts when received before its connection left: nothing that answers it or changes
 * who it is, and no typing from someone gone.
 */
const LATE: ReadonlySet<Body['type']> = new Set(['presence', 'log-entries', 'space-state'])

const spelled = (summary: SpaceSummary) => canonicalJson(summary as unknown as Json)

export function startSpaceSession(options: SpaceSessionOptions): SpaceSession {
  const { crypto, signer } = options
  const chat = spaceChat(options.space)
  const hello = (): Extract<Body, { type: 'hello' }> => ({
    type: 'hello',
    handle: options.handle(),
    avatar: options.avatar?.() ?? AVATAR_VERSION,
    devices: true,
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...((sealing) => (sealing === undefined ? {} : { sealing }))(options.sealing?.()),
    ...((lighthouses) =>
      lighthouses === undefined || lighthouses.length === 0 ? {} : { lighthouses })(
      options.lighthouses?.(),
    ),
  })
  const counts = (): ((entry: LogEntry) => boolean) => {
    const authors = options.authors()
    return typeof authors === 'function' ? authors : (entry) => authors.has(entry.author)
  }
  let log = options.log
  const rooms = new Map<RoomName, { room: Room; off: () => void }>()
  /** Every proved connection, and who it proved to be. */
  const proved = new Map<Link, Proved>()
  /** Each connection id while it's here; envelopes are read against the token they came under. */
  const tokens = new Map<Link, Token>()
  const tokenOf = (from: Link) => {
    const current = tokens.get(from) ?? newToken()
    tokens.set(from, current)
    return current
  }
  /** Per co-member: the handle in their last hello, and when the presence shown was sent. */
  const handles = new Map<PeerId, string>()
  const presenceAt = new Map<PeerId, number>()
  /** Per connection, the last pair of summaries (theirs, ours) answered with ours. */
  const answeredSummary = new Map<Link, string>()
  let queue = Promise.resolve()

  const split = (to: Link) => {
    const cut = to.indexOf('\n')
    return { room: to.slice(0, cut) as RoomName, connection: to.slice(cut + 1) }
  }
  const deliver = (to: Link, bytes: Uint8Array) => {
    const { room, connection } = split(to)
    rooms.get(room)?.room.send(connection, bytes)
  }
  const seal = (body: Body) => sealEnvelope(signer, chat, options.now(), body)
  const memberOnline = (member: PeerId) =>
    [...proved.values()].some((who) => !who.self && who.member === member)

  /**
   * `members`: co-members' proved connections. `everyone`: those and your own others'. The set is
   * read when the envelope goes, so nobody dropped meanwhile gets it. A send to one connection is
   * for that connection only, not for whoever holds its id by then.
   */
  const sendTo = (
    to: Link | 'members' | 'everyone',
    body: Body | Promise<Body | undefined> | undefined,
  ) => {
    const token = to === 'members' || to === 'everyone' ? undefined : tokens.get(to)
    queue = queue.then(async () => {
      const ready = await Promise.resolve(body).catch(() => undefined)
      if (ready === undefined) return
      const bytes = await seal(ready)
      if (to === 'members' || to === 'everyone') {
        for (const [id, who] of proved) if (to === 'everyone' || !who.self) deliver(id, bytes)
      } else if (token !== undefined && tokens.get(to) === token && proved.has(to))
        deliver(to, bytes)
    })
  }
  /** For a connection not proved yet: only the device log, the nonce and the hello go to one. */
  const sendUnproved = (to: Link, body: Body) => {
    const token = tokens.get(to)
    queue = queue.then(async () => {
      const bytes = await seal(body)
      if (token !== undefined && tokens.get(to) === token) deliver(to, bytes)
    })
  }

  let bye: Uint8Array | undefined
  const prepareBye = () => {
    void seal({ type: 'bye' }).then((bytes) => {
      bye = bytes
    })
  }
  prepareBye()

  const devicesBody = (): Body | undefined => {
    const devices = options.deviceLog?.()
    const empty =
      devices === undefined ||
      (devices.entries.length === 0 &&
        devices.recovery === undefined &&
        (devices.epochs?.length ?? 0) === 0)
    return empty || devices === undefined ? undefined : { type: 'device-log', log: devices }
  }
  /** A hello for one connection, bound to its nonce and channel; none while either is missing. */
  const sayHello = (to: Link) => {
    const token = tokens.get(to)
    queue = queue.then(async () => {
      const nonce = token?.theirs
      const { room, connection } = split(to)
      const view = await rooms
        .get(room)
        ?.room.binding(connection)
        .catch(() => undefined)
      if (nonce === undefined || view === undefined || tokens.get(to) !== token) return
      const bytes = await seal({ ...hello(), binding: { nonce, ...view } })
      if (tokens.get(to) === token) deliver(to, bytes)
    })
  }
  const sendNonce = (to: Link, token: Token) => {
    const nonce = options.random(NONCE_BYTES)
    token.sent = nonce
    sendUnproved(to, { type: 'nonce', nonce: base32Encode(nonce) })
  }
  /** A new connection: your device log, then the nonce its hello must sign. Once per connection. */
  const greet = (to: Link) => {
    const token = tokenOf(to)
    if (token.sent !== undefined) return
    const devices = devicesBody()
    if (devices !== undefined) sendUnproved(to, devices)
    sendNonce(to, token)
  }
  const summaryBody = (): Promise<Body | undefined> =>
    options.summary().then((summary) => ({ type: 'space-summary', summary }))
  const logSync = (): Body => ({ type: 'log-sync', have: summarize(log) })
  /** A connection just proved who it is: catch it up. The group's state goes before the chat. */
  const catchUp = (to: Link, who: Proved) => {
    if (!who.self) sendTo(to, { type: 'presence', ...options.presence() })
    sendTo(to, summaryBody())
    sendTo(to, logSync())
  }
  /** A state body from its own fields only, so a `secret` never goes; none past one envelope. */
  const stateBody = (state: SpaceStateBody): Body | undefined => {
    const body: Body = {
      type: 'space-state',
      space: state.space,
      summary: state.summary,
      chain: state.chain,
      tombs: state.tombs,
      logs: state.logs,
      books: state.books,
    }
    return canonicalBytes(body as unknown as Json).length > SPACE_BATCH_BYTES ? undefined : body
  }

  /**
   * Whether a hello signs the nonce sent on its connection and the channel's fingerprints as this
   * side saw them when it arrived, swapped: then it was signed for that very channel.
   */
  async function bound(
    body: Extract<Body, { type: 'hello' }>,
    sent: Uint8Array | undefined,
    channel: Promise<ChannelBinding | undefined>,
  ): Promise<boolean> {
    const claim = body.binding
    if (sent === undefined || claim === undefined) return false
    const nonce = base32DecodeExact(claim.nonce)
    if (!nonce.ok || !bytesEqual(nonce.value, sent)) return false
    const view = await channel
    if (view === undefined) return false
    const same = (a: string, b: string) => {
      const x = hexDecode(a)
      const y = hexDecode(b)
      return x.ok && y.ok && bytesEqual(x.value, y.value)
    }
    return same(claim.local, view.remote) && same(claim.remote, view.local)
  }

  const setLog = (next: ChatLog) => {
    if (next === log) return
    log = next
    options.onEvent({ type: 'log', log })
  }

  const drop = (from: Link) => {
    const token = tokens.get(from)
    if (token !== undefined) delete token.proved
    answeredSummary.delete(from)
    const who = proved.get(from)
    if (who === undefined) return
    proved.delete(from)
    if (who.self || memberOnline(who.member)) return
    handles.delete(who.member)
    presenceAt.delete(who.member)
    options.onEvent({ type: 'offline', member: who.member })
  }
  /** The connection is gone: nothing more goes to it, and whoever takes its id next starts over. */
  const forget = (from: Link) => {
    const token = tokens.get(from)
    const was = token?.proved
    drop(from)
    // Envelopes received before the leave still hold the token and read who it proved to be.
    if (token !== undefined && was !== undefined) token.proved = was
    tokens.delete(from)
  }

  function recheck() {
    for (const [from, who] of [...proved]) {
      if (sameWho(options.accepts(who.device), who)) continue
      drop(from)
      // Greeted afresh should it be taken in again, as after a re-add.
      const token = tokens.get(from)
      if (token !== undefined) token.held = who.device
    }
    // A device taken in since it last spoke: greeted again, and its nonce answered.
    for (const [from, token] of tokens) {
      if (token.held === undefined || options.accepts(token.held) === undefined) continue
      delete token.held
      sendNonce(from, token)
      sayHello(from)
    }
  }

  let merging = Promise.resolve()
  const merge = (entries: readonly LogEntry[]) => {
    merging = merging.then(async () => setLog(await mergeEntries(crypto, log, entries, counts())))
    return merging
  }

  async function heardKeys(who: Proved, body: Extract<Body, { type: 'hello' }>) {
    if (body.sealing === undefined && body.lighthouses === undefined) return
    const sealing =
      body.sealing !== undefined &&
      body.sealing.device === who.device &&
      (await verifySealingKey(crypto, body.sealing))
        ? body.sealing
        : undefined
    options.onEvent({
      type: 'keys',
      member: who.member,
      device: who.device,
      ...(sealing === undefined ? {} : { sealing }),
      ...(body.lighthouses === undefined ? {} : { lighthouses: body.lighthouses }),
    })
  }

  /** A co-member's bound hello: online, renamed, met and seen as it says. */
  function heardHello(from: Link, who: Proved, body: Extract<Body, { type: 'hello' }>) {
    const room = split(from).room
    const first = !memberOnline(who.member)
    const firstHere = ![...proved].some(
      ([id, other]) => !other.self && other.member === who.member && split(id).room === room,
    )
    proved.set(from, who)
    if (first)
      options.onEvent({
        type: 'online',
        member: who.member,
        handle: body.handle,
        avatar: body.avatar ?? 1,
      })
    else if (body.handle !== handles.get(who.member))
      options.onEvent({ type: 'renamed', member: who.member, handle: body.handle })
    handles.set(who.member, body.handle)
    if (firstHere) options.onEvent({ type: 'met', member: who.member, room })
    options.onEvent({ type: 'seen', member: who.member, device: who.device, room })
    void heardKeys(who, body)
  }

  /** What a proved connection sent, or one that left after sending it. */
  async function handle(from: Link, who: Proved, body: Body, at: number) {
    switch (body.type) {
      case 'presence': {
        if ((presenceAt.get(who.member) ?? Number.NEGATIVE_INFINITY) > at) return
        presenceAt.set(who.member, at)
        options.onEvent({
          type: 'presence',
          member: who.member,
          device: who.device,
          presence: { status: body.status, message: body.message },
        })
        return
      }
      case 'typing':
        options.onEvent({
          type: 'typing',
          member: who.member,
          device: who.device,
          active: body.active,
        })
        return
      case 'bye':
        drop(from)
        return
      case 'log-sync': {
        options.onEvent({ type: 'has', member: who.member, device: who.device, have: body.have })
        // Only entries that count here go on, so a cut settles the same on every device.
        const missing = missingFrom(log, body.have).filter(counts())
        for (const batch of batchEntries(missing, SPACE_BATCH_BYTES))
          sendTo(from, { type: 'log-entries', entries: batch })
        return
      }
      case 'log-entries':
        void merge(body.entries)
        return
      case 'space-summary': {
        const theirs = body.summary
        void Promise.all([
          options.missingState(who.member, who.device, theirs),
          options.summary(),
        ]).then(([states, ours]) => {
          for (const state of states) sendTo(from, stateBody(state))
          // Ours too when it differs, so the other sends what this one lacks; once per pair.
          const pair = `${spelled(theirs)}\n${spelled(ours)}`
          if (spelled(theirs) === spelled(ours) || answeredSummary.get(from) === pair) return
          answeredSummary.set(from, pair)
          sendTo(from, { type: 'space-summary', summary: ours })
        })
        return
      }
      case 'space-state': {
        if (body.space !== options.space) return
        const { type: _, ...state } = body
        await options.takeState(who.member, who.device, state)
        recheck()
        return
      }
    }
  }

  let inbound = Promise.resolve()
  let closed = false
  function addRoom(room: Room) {
    if (closed || rooms.has(room.name)) {
      void room.leave()
      return
    }
    const offMessage = room.onMessage((connection, bytes) => {
      const from = link(room.name, connection)
      // Taken as it arrives: the connection, its nonce and its channel may be gone by the time
      // it's read.
      const token = tokenOf(from)
      const sent = token.sent
      const channel = room.binding(connection).catch(() => undefined)
      inbound = inbound
        .then(async () => {
          const opened = await openEnvelope(crypto, chat, bytes)
          if (!opened.ok || !rooms.has(room.name)) return
          const { body, at } = opened.value
          const device = opened.value.from
          if (body.type === 'device-log') {
            await options.onDeviceLog?.(body.log)
            recheck()
            return
          }
          const own = device === signer.id
          const accepted = own ? undefined : options.accepts(device)
          const late = tokens.get(from) !== token
          if (!own && accepted === undefined) {
            // Nobody here takes it yet: its nonce is kept, and answered once it's taken in.
            if (!late && body.type === 'nonce') {
              if (token.answered.has(body.nonce) || token.answered.size >= MAX_ANSWERED) return
              token.answered.add(body.nonce)
              token.theirs = body.nonce
            }
            if (!late) token.held = device
            return
          }
          // Received before its connection left: only what it proved then still counts.
          if (late && body.type !== 'hello') {
            const was = token.proved
            if (own || was === undefined || was.device !== device || !sameWho(accepted, was)) return
            if (!LATE.has(body.type) || (was.self && !SELF.has(body.type))) return
            await handle(from, was, body, at)
            return
          }
          if (body.type === 'nonce') {
            if (token.answered.has(body.nonce) || token.answered.size >= MAX_ANSWERED) return
            token.answered.add(body.nonce)
            token.theirs = body.nonce
            sayHello(from)
            return
          }
          if (body.type === 'hello') {
            if (!(await bound(body, sent, channel)) || !rooms.has(room.name)) return
            // Our own key, from a run that isn't this one: this device is open somewhere else.
            if (own) {
              if (
                body.instance !== undefined &&
                options.instance !== undefined &&
                body.instance !== options.instance
              )
                options.onTwin?.()
              return
            }
            // Asked again after the wait, so a removal taken in meanwhile still counts.
            const now = options.accepts(device)
            if (now === undefined || !sameWho(now, accepted as SpaceAccepted)) return
            const who: Proved = { device, member: now.member, self: now.self }
            // A connection is one device: another's hello can't take it over.
            if (token.proved !== undefined && token.proved.device !== device) return
            if (late) {
              token.proved = who
              return
            }
            const before = proved.get(from)
            if (before !== undefined && (before.device !== device || !sameWho(now, before))) return
            token.proved = who
            if (who.self) proved.set(from, who)
            else heardHello(from, who, body)
            if (before === undefined) catchUp(from, who)
            return
          }
          // Anything else counts only from the device whose bound hello proved this connection.
          const who = proved.get(from)
          if (own || who === undefined || who.device !== device || !sameWho(accepted, who)) return
          if (!(who.self ? SELF : MEMBER).has(body.type)) return
          await handle(from, who, body, at)
        })
        // A message that breaks something must not stop the ones after it.
        .catch(() => undefined)
    })
    const offJoin = room.onPeerJoin((peer) => greet(link(room.name, peer)))
    const offLeave = room.onPeerLeave((peer) => forget(link(room.name, peer)))
    rooms.set(room.name, {
      room,
      off: () => {
        offMessage()
        offJoin()
        offLeave()
      },
    })
    for (const peer of room.peers()) greet(link(room.name, peer))
  }

  async function removeRoom(name: RoomName) {
    const entry = rooms.get(name)
    if (entry === undefined) return
    await queue
    rooms.delete(name)
    entry.off()
    for (const id of new Set([...proved.keys(), ...tokens.keys()]))
      if (split(id).room === name) forget(id)
    await entry.room.leave()
  }

  for (const room of options.rooms) addRoom(room)

  return {
    online: () => [
      ...new Set([...proved.values()].flatMap((who) => (who.self ? [] : [who.member]))),
    ],
    async send(text) {
      const { log: next, entry } = await appendMessage(log, signer, text, options.now())
      setLog(next)
      sendTo('everyone', { type: 'log-entries', entries: [entry] })
    },
    takeEntries: merge,
    typing: (active) => sendTo('members', { type: 'typing', active }),
    goodbye() {
      if (bye === undefined) return
      for (const [id, who] of proved) if (!who.self) deliver(id, bye)
      prepareBye()
    },
    announce() {
      for (const [id, who] of proved) if (!who.self) sayHello(id)
      sendTo('members', { type: 'presence', ...options.presence() })
    },
    announceSpace() {
      sendTo('everyone', summaryBody())
      sendTo('everyone', logSync())
    },
    shareDevices() {
      const devices = devicesBody()
      if (devices === undefined) return
      for (const [name, entry] of rooms)
        for (const peer of entry.room.peers()) sendUnproved(link(name, peer), devices)
    },
    recheck,
    rooms: () => [...rooms.keys()],
    addRoom,
    removeRoom,
    async close() {
      closed = true
      await queue
      // Closing isn't anyone going offline, so it says nothing.
      proved.clear()
      await Promise.all([...rooms.keys()].map(removeRoom))
    },
  }
}
