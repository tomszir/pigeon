// The golden record of a pair chat (#306): what one pair session sends and stores, from pairing
// to a farewell, kept in pair-space.golden.json. Pair chats run on the space session (ADR-0067)
// with nothing changed on the wire or in storage, so this file never changes with that code.
//
// Values drawn at random (the pair secret, the incarnation, nonces, letter ids) are named by
// what they are, and every value made from them (room names, the room password, mail tags, the
// chat id) is named only once it matches the formula it should come from. Everything else is
// recorded as sent or stored.
import {
  base32Decode,
  type Json,
  type LighthouseAddress,
  type LighthouseClient,
  type MailKind,
  mailTag,
  openMail,
  type PeerId,
  pairPassword,
  pairRoom,
  pairRoomOn,
  utcDate,
} from '@pigeon/core'
import { createMemoryNetwork, fakeCrypto, fakeSealCrypto, flush } from '@pigeon/core/testing'
import { expect, it } from 'vitest'
import type { Store } from '../../../platform/storage/storage.ts'
import {
  away,
  fakeClock,
  messenger,
  type Network,
  NOON,
  only,
  pairWith,
  type TestLighthouse,
  testLighthouse,
} from '../testing/messengers.ts'

const DAY = 24 * 60 * 60 * 1000
const KINDS: readonly MailKind[] = [
  'farewell',
  'self',
  'receipt',
  'invite',
  'invite-answer',
  'letter',
  'pair',
  'link',
  'rekey',
  'sync',
]

interface Sent {
  readonly who: string
  readonly room: string
  readonly bytes: Uint8Array
}
interface Put {
  readonly who: string
  readonly tag: string
  readonly blob: string
}

/** A network whose transports note each join and each message sent, as `who`. */
function tapped(network: Network, who: string, joins: string[][], wire: Sent[]): Network {
  return {
    ...network,
    transport: () => {
      const inner = network.transport()
      return {
        ...inner,
        join: async (name, options = {}) => {
          joins.push([who, name, options.password ?? ''])
          const room = await inner.join(name, options)
          return {
            ...room,
            name: room.name,
            peers: () => room.peers(),
            binding: (peer) => room.binding(peer),
            onMessage: (handler) => room.onMessage(handler),
            onPeerJoin: (handler) => room.onPeerJoin(handler),
            onPeerLeave: (handler) => room.onPeerLeave(handler),
            leave: () => room.leave(),
            send: (to, bytes) => {
              wire.push({ who, room: name, bytes })
              room.send(to, bytes)
            },
            broadcast: (bytes) => {
              wire.push({ who, room: name, bytes })
              room.broadcast(bytes)
            },
          }
        },
      }
    },
  }
}

/** A Lighthouse whose clients note every put, as `who`. */
function tappedLighthouse(lighthouse: TestLighthouse, who: string, puts: Put[]): TestLighthouse {
  return {
    ...lighthouse,
    client: (address: LighthouseAddress): LighthouseClient => {
      const inner = lighthouse.client(address)
      return {
        hello: () => inner.hello(),
        close: () => inner.close(),
        request: (request) => {
          if (request.type === 'put') puts.push({ who, tag: request.tag, blob: request.blob })
          return inner.request(request)
        },
      }
    },
  }
}

const decode = (bytes: Uint8Array): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>

/** Swaps every string `names` knows for its name, all through `value`. */
function named(value: unknown, names: ReadonlyMap<string, string>): Json {
  if (typeof value === 'string') return names.get(value) ?? value
  if (Array.isArray(value)) return value.map((item) => named(item, names))
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [names.get(key) ?? key, named(item, names)]),
    )
  return value as Json
}

const secretBytes = (secret: string) => {
  const bytes = base32Decode(secret)
  if (!bytes.ok) throw new Error('not base32')
  return bytes.value
}

it('keeps what a pair chat sends and stores, from pairing to a farewell', async () => {
  const network = createMemoryNetwork()
  const apartNetwork = createMemoryNetwork()
  const clock = fakeClock(NOON)
  const lighthouse = testLighthouse(clock)
  const joins: string[][] = []
  const wire: Sent[] = []
  const puts: Put[] = []
  const side = (name: string, on: Network, store?: Store) =>
    messenger(tapped(on, name, joins, wire), name, {
      clock,
      lighthouse: tappedLighthouse(lighthouse, name, puts),
      ...(store === undefined ? {} : { store }),
    })

  const rook = await side('rook', network)
  const mika = await side('mika', network)
  await pairWith(rook, mika)
  await flush(400)
  const mikaId = only(rook.messenger.friends()).id
  const rookId = only(mika.messenger.friends()).id
  // What the invite handshake put is not the pair chat's.
  puts.length = 0

  // Both online: messages, typing and a buzz in the pair room.
  await mika.messenger.send(rookId, 'hi rook')
  await flush()
  rook.messenger.typing(mikaId, true)
  await rook.messenger.send(mikaId, 'hi mika')
  rook.messenger.buzz(mikaId)
  await flush(400)

  // Mika away: Rook's message goes by letter, and her receipt comes back.
  await away(mika)
  await rook.messenger.send(mikaId, 'while you were out')
  await clock.tick(5000)
  await flush(400)
  const back = await side('mika', apartNetwork, mika.store)
  await flush(800)
  await rook.messenger.checkMail()
  await flush(400)

  const stores = { rook: rook.store, mika: mika.store }
  const storedChat = async () => ({
    rook: {
      friends: await stores.rook.get('friends'),
      log: await stores.rook.get(`log:${mikaId}`),
      letters: await stores.rook.get(`letters:${mikaId}`),
    },
    mika: {
      friends: await stores.mika.get('friends'),
      log: await stores.mika.get(`log:${rookId}`),
      letters: await stores.mika.get(`letters:${rookId}`),
    },
  })
  const chatStored = await storedChat()

  // Rook removes Mika, who is still apart: the farewell goes by mail and is receipted.
  const secret = only(rook.messenger.friends()).secret ?? ''
  const inc = only(rook.messenger.friends()).inc ?? ''
  const theirInc = only(back.messenger.friends()).inc ?? ''
  await rook.messenger.remove(mikaId, { block: false })
  await flush(400)
  const farewellOwed = await stores.rook.get('farewells')
  await back.messenger.checkMail()
  await flush(800)
  await rook.messenger.checkMail()
  await flush(400)
  const ended = {
    rook: {
      friends: await stores.rook.get('friends'),
      farewells: await stores.rook.get('farewells'),
      log: await stores.rook.get(`log:${mikaId}`),
    },
    mika: {
      friends: await stores.mika.get('friends'),
      log: await stores.mika.get(`log:${rookId}`),
    },
  }
  await rook.messenger.close()
  await back.messenger.close()

  // Names for values drawn at random, and for what's made from them by the formulas the wire
  // and the mailboxes use.
  const names = new Map<string, string>([
    [secret, '<pair secret>'],
    [inc, '<rook’s incarnation>'],
    [theirInc, '<mika’s incarnation>'],
    [rookId, '<rook>'],
    [mikaId, '<mika>'],
    [await pairRoom(fakeCrypto, rookId, mikaId), '<chat id: pairRoom(rook, mika)>'],
    [await pairPassword(fakeCrypto, secret), '<room password: pairPassword(secret)>'],
  ])
  for (const at of [NOON - DAY, NOON, NOON + DAY]) {
    const day = utcDate(at)
    names.set(await pairRoomOn(fakeCrypto, secret, day), `<pair room: pairRoomOn(secret, ${day})>`)
    for (const [to, who] of [
      [rookId, 'rook'],
      [mikaId, 'mika'],
    ] as const)
      names.set(
        await mailTag(fakeCrypto, secretBytes(secret), to, day),
        `<mail tag: mailTag(secret, ${who}, ${day})>`,
      )
  }

  // Every put since pairing, opened by its recipient's device; letter ids named in order.
  const mail: Json[] = []
  let letters = 0
  for (const put of puts) {
    const to: [PeerId, string] = put.who === 'rook' ? [mikaId, 'mika'] : [rookId, 'rook']
    const opened = await openMail(
      fakeCrypto,
      fakeSealCrypto(),
      fakeSealCrypto().sealer(to[1]),
      put.blob,
      { to: to[0], kinds: KINDS, dates: [utcDate(NOON)] },
    )
    if (!opened.ok) {
      mail.push({ who: put.who, tag: put.tag, opened: false })
      continue
    }
    const { letter } = opened.value
    if (!names.has(letter.id)) names.set(letter.id, `<letter id ${++letters}>`)
    mail.push({
      who: put.who,
      tag: put.tag,
      letter: {
        kind: letter.kind,
        sender: letter.sender,
        to: letter.to,
        date: letter.date,
        id: letter.id,
        head: letter.head as unknown as Json,
        from: letter.from,
        at: letter.at,
        body: letter.body,
      },
    })
  }

  // What the pair session sent: envelopes signed for the chat's id, by sender, in order. A
  // nonce, a hello's channel binding and its run's id are drawn afresh each time.
  const chat = await pairRoom(fakeCrypto, rookId, mikaId)
  const sent: Record<string, Json[]> = { rook: [], mika: [] }
  for (const { who, room, bytes } of wire) {
    const envelope = decode(bytes)
    if (envelope['room'] !== chat) continue
    const body = { ...(envelope['body'] as Record<string, unknown>) }
    if (body['type'] === 'nonce') body['nonce'] = '<nonce>'
    if (body['binding'] !== undefined) body['binding'] = '<binding>'
    if (body['instance'] !== undefined) body['instance'] = '<instance>'
    const { sig: _sig, ...signed } = envelope
    sent[who]?.push({ ...signed, room: envelope['room'] as string, via: room, body } as Json)
  }

  const record = named(
    {
      joins: joins
        .filter(([, name]) => names.has(name ?? ''))
        .map((join) => join.map((part) => names.get(part) ?? part).join(' '))
        .sort(),
      sent,
      mail,
      stored: { chat: chatStored, farewellOwed, ended },
    },
    names,
  )
  await expect(`${JSON.stringify(record, null, 2)}\n`).toMatchFileSnapshot('pair-space.golden.json')
})
