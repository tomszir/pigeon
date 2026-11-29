# 0067: Shared spaces for groups and pair chats

A space is a secret, a room, a member list, a chat log and an ephemeral channel. A group's member list is a chain only the owner's list writer signs, for adds, plus a set of tombs from the owner or the member, for removals and leaves, so it never needs ordering. Member devices pass each other every member's device log and keys in a new `mail:space` letter. One-time key batches go in a new `mail:keys` letter under pair or space tags. Pair chats run on the same space code. 0.9.0 changes nothing on their wire, and 0.10.0 adds only `mail:keys`.

- Status: accepted
- Date: 2026-11-28

## Context

[0066](0066-letters-and-groups-through-per-device-sessions.md) fans group letters out per member and per device and leaves the membership log to this record. This record must settle three things:

- the member list is single-writer or merges as a set, so it never needs ordering
- every member device gets each member's device log and key bundle
- a sealed letter kind, and its tags, for one-time key batches between members who aren't friends

[roadmap.md](../roadmap.md) 0.9.0 also has pair chats move onto spaces.

Constraints:

- **No server orders anything.** Shared state is single-writer chains or sets of signed entries ([0003](0003-signed-append-only-logs-not-yjs.md), [0024](0024-a-signed-list-of-devices.md), [0062](0062-your-devices-in-step-through-a-shared-log.md)).
- **Threat model** ([0064](0064-threat-model-for-friends-and-small-groups.md)). Message confidentiality holds against removed members and removed devices once their removal is known, and nobody speaks as anyone else. Backdating by your own device is class 3 and accepted, but only while all it does is make devices disagree. A backdated entry that lets someone read messages is tier 1.
- **The approved group format** (#237 "Panels", comment on #110): a signed member list, one letter and one receipt per member, one mark per message naming who has it, system lines for joins and leaves.
- **Mail** is one blob per recipient identity, under a tag only sender and recipient can compute, at the recipient's Lighthouses ([protocol.md](../protocol.md), Tags and storage).
- **Pre-1.0.** No dual formats or migrations. Signed chat and device-log entries stay as they are.

## Options for the member list

All three keep member device changes off the owner, as 0066 requires. They differ in who signs member changes.

### A: one chain, signed by the owner's list writer, for adds and removals

- Single-writer, so it never needs ordering, the same shape as the device log.
- A member's leave can't go in the owner's chain, so leaves need a second structure anyway.
- A removal waits on one of the owner's devices. An owner on their phone can't remove someone until the desktop runs.

### B: a set of signed entries from any of the owner's devices, for adds and removals

- Merges as a set, like 0062's friendships.
- **Breaks tier 1.** A removed device counts until the removal's `at` ([protocol.md](../protocol.md), Removed devices). A stolen owner phone, after its removal is known, can sign an `add` for an outsider stamped before that `at`. Every member device then wraps group letters for the outsider. 0062 accepts backdating because a backdated entry there reveals nothing. Here it reveals the group.

### C: adds in the owner's writer chain, ends as a set of tombs (chosen)

- **Adds widen** who reads, so only one device signs them: the owner's device-log writer, in a chain. A writer a recovery replaced can't add once the recovery is known (see The chain after a recovery).
- **Ends narrow** who reads, so they merge as a set. Any device of the owner can sign a removal, and any device of the member can sign a leave. A backdated tomb only takes someone out, which fails closed.
- Removals and leaves are the same entry, so there is one rule for both.

## Decision

Option C, with the rest of a space as below.

### What a space is

|             | Group space                                                                        | Pair space                                                                                      |
| ----------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Id          | 16 bytes from the owner and a nonce (below)                                        | the friendship's incarnation (`inc`, [0062](0062-your-devices-in-step-through-a-shared-log.md)) |
| Secret      | 32 random bytes, replaced by the owner's writer, numbered by `gen`                 | the pair secret, replaced by replacement rounds as today                                        |
| Members     | the owner, plus each live `add` in the chain                                       | the two friends, fixed                                                                          |
| Ends        | tombs, from the owner or the member                                                | `unfriend`, `farewell`, and your shared log's `tomb`                                            |
| Chat log id | `space:<id>`                                                                       | `pair:<hash of both ids>`, unchanged                                                            |
| Room        | `space:<daily name>`                                                               | `pair:<daily name>`, unchanged                                                                  |
| Mail tags   | HMAC-SHA256(space secret, `pigeon/mail/v1/` + recipient identity + `/` + UTC date) | the same formula under the pair secret, unchanged                                               |
| Member keys | `mail:space` and the space room                                                    | `hello`, letters and friend cards, unchanged                                                    |

- **Ids share one namespace.** A group id and an incarnation are both 16 bytes in base32. `mail:sync`'s `holds`, `chats` and `pages` name a space by its id, so group chats sync between your devices as pair chats do.
- **A group id** is base32 of the first 16 bytes of SHA-256(`pigeon/space/v1/id/` + owner identity + `/` + nonce). The id names its owner, so nobody else can open a group under it.
- **Size.** At most 12 live members, the owner included, and at most 32 characters for a group name, stripped as handles are. Only the writer checks the member count, since live counts depend on tombs a device may not hold yet. Receivers enforce the entry caps, which don't depend on order.

### The chain

- An entry is `{ v: "pigeon/space-entry/v1", space, owner, epoch, seq, prev, kind, ...fields, at, sig }`.
  - `epoch` is the owner's device-log epoch. `sig` is by that epoch's writer: the first device for epoch 0, the `recover`'s `writer` after that.
  - `seq` counts from 1. `prev` is the signature of the entry before, empty at `seq` 1. Signatures are compared as decoded bytes.
  - `at` is the writer's clock. It is shown and orders nothing.
- At most 1,000 entries per space. Past that the owner makes a new group.

| Kind    | Fields                   | Effect                                                                                                                          |
| ------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `open`  | `{ nonce, name, check }` | `seq` 1 only. Starts the group, with the owner as a member who has no incarnation and can't be tombed                           |
| `add`   | `{ member, inc, name }`  | puts `member` on as incarnation `inc` (16 random bytes). `name` is what the owner called them, until their own `hello` is heard |
| `name`  | `{ name }`               | renames the group                                                                                                               |
| `rekey` | `{ gen, check }`         | a new secret, `gen` one higher                                                                                                  |
| `pin`   | `{}`                     | the first entry of a new owner epoch. Changes nothing else                                                                      |
| `close` | `{}`                     | ends the group. Nothing but a `pin` follows it. The owner leaves this way                                                       |

- `check` is base32 HMAC-SHA256(secret, `pigeon/space/v1/check`). It lets anyone holding the chain check a secret that any member forwarded, without the secret ever going into an entry.
- **An entry counts only when signed by the writer of its own `epoch`**, an epoch in the owner's device log as the verifier holds it.
- **Forks.** Of two entries under one `seq`, the one for the newer epoch wins. Within one epoch the lower signature wins, with everything after it, as device logs settle.

### The chain after a recovery

Let E be the owner's newest device-log epoch that a device holds.

- **The chain counts up to its newest entry for epoch E**, with every entry it chains back through. Entries for older epochs past that point count for nothing, whoever signed them, even a device the recovery kept on the list.
- With no recovery, E is 0 and every entry counts.
- **After a recovery, the group waits until E's writer signs a `pin`.** Nothing is sealed for it, and it says it is waiting for the owner's new device. This fails closed: once the recovery is known, nothing the old writer signs can widen the group.
- **The new writer pins** at its first start once it holds the group:
  - **If it held the group when it signed the `recover`,** it chains to the head it held then. Changes made before the recovery stand. Those are the window [0064](0064-threat-model-for-friends-and-small-groups.md) accepts.
  - **Otherwise it holds the group only from a space card or a welcome** (see Your own devices).
    - Before it pins, it shows the person every member the chain adds, newest first with their dates.
    - Anyone they don't recognise gets a tomb, sent in the same letter as the pin, so no member takes the pin without them.
    - It then chains to the best head it holds: the longest chain, with forks settled as above.
- **A closed group is pinned too.** Only a `pin` may follow a `close`. A closed group reads `waiting` after a recovery and `closed` again once pinned. Nothing is sealed either way. Letting an older epoch's `close` count past E would let a writer the recovery replaced close the group.
- **A recovery is the usual way to replace a lost writer,** so every group the person owns waits until their new device runs with it. Groups they are only a member of don't wait.

### Tombs

- A tomb is `{ v: "pigeon/space-tomb/v1", space, member, inc, by, device, upto, at, sig }`.
  - `by` is `member` for a leave, or the owner for a removal. `device` signs it.
  - It counts when `device` is on `by`'s device log and counts under [protocol.md](../protocol.md)'s Removed devices rule. A tomb naming the owner counts for nothing.
  - `upto` maps each of `member`'s devices to the highest chat `seq` of theirs that the signer held. At most 16 devices, sorted.
- **A tomb ends its incarnation for good.** It may arrive before its `add` and is kept until the `add` arrives. Only a new `add`, with a new `inc`, brings the member back.
- At most 1,000 tombs per signer (the owner, or a member for their own leaves) in a space. With one cap per space, a member could fill it with leaves of made-up incarnations and block the owner's removals of everyone else.
- **The cut.** While a member has no live incarnation, their chat entries count only up to the cut:
  - for each tombed incarnation, the lowest `upto` over its tombs, per device
  - then the highest of those over their incarnations
  - a device no tomb names gets nothing
  - Once re-added, all their entries count again.
  - The cut depends only on the tombs held, so every member device keeps the same entries from a departed member and `log-sync` settles.

### Members and their devices

- **Who is in:** the owner, and each member with an `add` in the counting chain whose `inc` no counting tomb names. A group whose chain holds `close` is read-only.
- **Recipients** are as 0066 says: devices active on each live member's newest device log, one blob per member.
- **The owner adds only friends.** The welcome goes under their pair tags, so it needs no other channel. A member is who the owner says they are. Fingerprints are compared only between friends.
- **Added, not asked.** An added member sees "Toms added you to Book Club" with Leave, and a join line shows for everyone.

### The space mailbox: `mail:space`

This settles the second item 0066 left open: every member device gets each member's device log and key bundle.

- **Body** `{ space, summary, chain, tombs, logs, books, secret?, pad }`:

| Field     | Holds                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summary` | what the sender holds: the chain's head, a digest of its tombs, each member's device-log head and its secret `gen`                                                                 |
| `chain`   | entries the recipients aren't known to hold                                                                                                                                        |
| `tombs`   | the same, for tombs                                                                                                                                                                |
| `logs`    | members' device logs, the owner's included, newer than the recipients are known to hold                                                                                            |
| `books`   | per member device, its bound sealing key and, from 0.10.0, its Olm bundle ([0066](0066-letters-and-groups-through-per-device-sessions.md)). Per member, their Lighthouse statement |
| `secret`  | `{ gen, secret }` for a recipient that lacks the newest `gen`                                                                                                                      |
| `pad`     | spaces bringing its JSON to 4, 16 or 40 KB                                                                                                                                         |

- **A Lighthouse statement** is `{ v: "pigeon/lighthouses/v1", identity, device, list, changedAt, sig }`: up to 4 addresses, signed by a device on that identity's log that counts under [protocol.md](../protocol.md)'s Removed devices rule. The newest `changedAt` wins. A statement more than a day ahead of the clock is refused. Without the signature, one member could send another's mail to a Lighthouse they never chose.
  - Each member device puts its own statement in the first `mail:space` it sends after taking a welcome.
  - Until a member's statement is held, mail to them goes where `hello` said, for a friend, or to the official Lighthouses otherwise, as mail to someone whose Lighthouses are unknown does today.
- **Everything counts by its own signature,** never by who forwarded it: device logs by their writer, keys by their device, Lighthouse statements by a device on that identity's log, chain entries by the owner's writer, tombs by their signer, and a secret by the chain's `check` for its `gen`. A member relaying for others can withhold or send stale data. It can't forge it or send mail elsewhere.
- **A member's own device changes reach everyone without a relay.**
  - Each member device sends its own log, at once, to every member device when the log changes.
  - Every letter names its sender's device-log `head` ([protocol.md](../protocol.md), Letters on the wire).
  - A recipient holding an older log for that member leaves the letter until it holds the newer log, and sends its summary, which makes the sender send the log.
- **Who sends what:**
  - Each member device sends its own member's log and book to every member device when either changes, and to a member's devices when that member is added.
  - **A new tomb or chain entry goes at once** to every live member's devices, the departed member's excepted, from the device that signed it. It doesn't wait on anyone's summary.
  - Any device that takes a tomb or chain entry it didn't hold forwards it in its next coalesced letter. A removal is known to a device once it holds the tomb.
  - Any member device sends what another member device is known to lack. The owner's writer sends new secrets.
  - Your own devices send each other groups as space cards in `mail:sync` (see Your own devices).
- **Sealing and tags.**
  - Sealed to each live member's active devices, one blob per member, under that member's sealing `gen` (see Replacing a group's secret).
  - To a member just added, it goes under the pair tags the sender shares with them. The owner always has these.
  - Coalesced 5 seconds after the last change. At most 50 a UTC day per device per space.
  - What doesn't fit goes in the next letter.
- **Opening.**
  - Taken only from a device active on a live member's newest log. A welcome is taken only when the chain it carries shows this identity live.
  - Device logs from every fetched letter are merged first, then chains, then tombs, then secrets, then books.

### One-time key batches: `mail:keys`

This settles the open item in 0066. It is built with 0.10.0. The kind is reserved now.

- **Body** `{ to, keys }`. `keys` holds up to 4 `{ key, sig }`, each signed by the sending device over `{ v: "pigeon/olm-one-time/v1", device, to, key }`, as 0066 requires.
- **Sealed to the one device `to`:** a blob with one wrap and one drop. HPKE to its sealing key, as other non-letter mail stays in 0066. `commit` binds the kind (`pigeon/mail/v2/commit/keys`).
- **Tags:**
  - between friends, the pair secret's tags for `to`'s identity
  - otherwise, the space tags (newest `gen`) of a group both are live members of
  - The same tag formula as every other letter. A Lighthouse sees nothing new.
- **When:**
  - a device sends each peer device a batch when it first needs to be written to by that device: a new friend, a new member, or a device added to either
  - again when that peer has used all but one
  - With none left, the peer uses the fallback key in the bundle.
- **Taken** only from a device active on a friend's or live co-member's newest log, with its signature checked against that device's signed Olm bundle.
- Other devices of `to`'s identity fetch the blob, find no wrap for them, and leave it. The sender waits only on `to`'s receipt.

### The room and the ephemeral channel

- **Room** `space:<base32 HMAC-SHA256(space secret, "pigeon/space/v1/" + UTC date)>`, joined with a Trystero password: base32 HKDF-SHA256 of the secret (no salt, info `pigeon/space/password`, 32 bytes). Neighbouring days are joined in the hour either side of midnight, as pair rooms are.
- **Envelopes** name `space:<id>` as their `room`, whichever daily room carried them.
- **A connection counts** once a device active on a live member's newest log proves it with a bound `hello` ([protocol.md](../protocol.md), Proving a connection). A departed member's devices may join with an old secret. They can't prove, so they get nothing but presence until the secret is replaced.
- **Messages in a space room:**
  - `device-log`, `nonce`, `hello`, `bye`, as in pair rooms
  - `log-sync` and `log-entries` for the chat
  - `space-summary` and `space-state` for the chain, tombs, logs and books, with the body fields of `mail:space` without `secret`
  - `presence` and `typing`: the ephemeral channel. Never stored, sent only to proven connections of live members. This gives "Ren and Sam are typing".
- At up to about 36 devices the room is a full mesh. Most members have one device open at a time.

### Group letters and receipts

- **`mail:letter`** keeps its body `{ log, entries }`, with `list` added when `log` is a space: the chain head `{ epoch, seq }` it was written under. A member added after that head sees the gap explained.
- **Recipients** are the live members as 0066 says, one blob each, under the space tags of that member's sealing `gen`.
- **Receipts** stay per device, put under the space tags for the sender's identity. A member has a message when any of their devices receipted it, or one of their syncs holds it. That gives the panel's mark and "Not mailed to Sam yet".

### Replacing a group's secret

- **The owner's writer replaces it** with a `rekey` entry when it learns of a tomb or of a member's device removal. It then sends the new secret in `mail:space`, under the old `gen`'s tags.
- **Any member device forwards** the secret to member devices that lack it. Receivers check it against `check`.
- **A member's sealing `gen`** is the newest `gen` that all of that member's active devices are known to hold, from their summaries or from a receipt for mail sealed under it. A member's mail goes under it, so it always arrives under a secret every one of their devices holds, and a closed device's push tags ([0068](0068-notifications-while-pigeon-is-closed.md)) still match after a `rekey`.
- **A device holding `gen` n** joins rooms under n. It keeps fetching under its member's sealing `gen`, and every `gen` between that and n. It lets an older `gen` go once its own devices have all moved past it and 30 days have passed.
- **A device that knows of a `gen` it doesn't hold** keeps fetching under the newest `gen` it does hold, and says that `gen` in its summary.
- **A device left behind gets the secret under tags it can still read:**
  - It counts as left behind when it is still on an older `gen` 30 days after that `gen`'s successor.
  - From then on, any member device that is a friend of its member sends the secret under their pair tags. The owner always is one, unless they have unfriended since.
  - Its own devices send it as a space card.
  - So a device away longer than mail lives still comes back to the group.
- **Meanwhile,** whoever holds an old secret sees when members are online in the room, their IP addresses unless relay-only is on, and that mail waits. They read nothing: no wrap is made for them, and they can't prove a connection. This lag is the price of keeping the secret single-writer.

### Push (0068)

[0068](0068-notifications-while-pigeon-is-closed.md) asks three things of this record. All three are met.

1. **Tags computable ahead.** Every tag a letter for a device can arrive under is HMAC-SHA256 of a secret the device holds, its identity and a UTC date: the pair secret, or the space secret of the member's sealing `gen`. A device can compute them 14 days or more ahead, with no state only a running Pigeon has.
   - A `rekey` doesn't break this. Mail stays under the older `gen` until all that member's devices hold the newer one.
   - A group joined while the device is closed gets named notices once Pigeon opens and registers its tags. The welcome comes under pair tags, which carry no bell. 0068 already says the same for friends added since.
2. **One blob per recipient.** One blob per member, sealed to that member's active devices, as 0066 has it. The bell goes with it, sealed to the same devices.
3. **An id and a name.** A group's id is its 16-byte id and its name is from `open` or the newest `name`. A pair space's id is its incarnation and its name is the friend's. The devices on each member's newest log are the list the worker's table holds.

### Pair chats on spaces

- **A pair chat is a pair space** read from the friend record as it is stored: its incarnation, pair secret, chat log and rooms.
- **The Messenger runs one space session** for pair and group chats: rooms, proving, chat catch-up, letters, receipts, history pages and the ephemeral channel.
- **0.9.0 changes nothing on the wire or in storage for pair chats.** Rooms, tags, letter bodies and chat ids stay as they are. So there is nothing to migrate and no second format. 0.10.0 adds `mail:keys` as a new kind, beside the rest.
- **Signed logs stay verifiable.** Chat entries keep their `log`, and the untyped signatures from up to 0.8.3 are still checked, never signed (#287).
- **What pair spaces use from this record:** `mail:keys` under pair tags, from 0.10.0. They have no chain, no tombs and no `mail:space`, since a friendship's two members are fixed and its ends are already decided ([0023](0023-removing-a-friend-tells-them.md), [0062](0062-your-devices-in-step-through-a-shared-log.md)).
- **Your own devices** stay on the self room, the self mailbox and the shared log of 0062. They don't become a space.

### Your own devices

- A group reaches your other devices as a **space card** in `mail:sync`: `{ space, gen, secret, chain, tombs }`, with member logs and books as they fit. It is sent to a device whose `holds` lacks that id, while your identity is live in it.
- A device linked later gets its groups this way, as it gets friends.
- **If none of your devices holds the group** (a recovery onto a new device, say), any member who is your friend sends a welcome to your new device under your pair tags, once it shows on your device log.
- **Leaving** is a tomb by one of your devices. It reaches your other devices with the group's own state, so a card can't bring a group back after you left: every card carries the tombs.

### Farewell versus a friend back by card (#295)

- **Spaces don't fix #295, and groups can't hit it.** A group's leave is a tomb inside the space, carried by every card, so no card brings a left group back.
- **For pair chats, the same rule holds in 0062's shared log: the farewell wins.** A device holding a farewell for an incarnation the log hasn't tombed writes the `tomb`. Tombs are final, so the farewell wins over a card for the same friendship. A new pairing is still a new incarnation.
- #295 stays its own fix and test.

### After the review

One pass, scoped to [0064](0064-threat-model-for-friends-and-small-groups.md), before anything was built. It refined the following:

- A group waits after any recovery of its owner until the new writer pins.
- A pin taken from cards or welcomes first shows the person every member it adds.
- Older-epoch entries past the newest epoch's entry never count, and newer epochs win forks.
- New tombs and chain entries are sent at once and forwarded.
- Summaries carry the secret `gen`, mail goes under each member's sealing `gen`, and a device left behind gets the secret under pair tags.
- A letter's device-log `head` makes a recipient fetch the newer log, in place of a log every letter was wrongly said to carry.
- Lighthouse statements say how they first go out and what is used meanwhile.
- Pair chats gain `mail:keys` in 0.10.0.

### As built (#305)

- A `pin` may follow a `close`, so a closed group waits after an owner recovery and is closed again once pinned (The chain after a recovery).
- The tomb cap is per signer, not per space (Tombs).

### As built (#307)

- **A waiting group still exchanges `mail:space`.** Its best head says who is in: the chain, tombs, logs and books go to its members, and the secret to the owner's devices only. "Nothing is sealed" is about group letters, not `mail:space`. Without this, a recovered writer that didn't hold the group could never get it to `pin`, and removals would wait on the owner.
- **A Lighthouse statement counts only while its signing device is active on the identity's newest log,** not under the Removed devices rule. Otherwise a stolen device's backdated statement would keep a member's mail at its Lighthouse until they happened to sign another. The member's remaining devices sign a new one after a removal.
- **A departed member's `mail:space` still brings their own tombs, and a leaver mails its own other devices.** "Taken only from a live member" would otherwise stop every leave from reaching anyone.
- **The summary adds a book digest per member, and gives tomb digests per signer,** so relays know which books and which signers' tombs a device lacks.
- **Space cards page across `mail:sync` and carry only the tombs that decide something:** per incarnation, each with the lowest `upto` for some device, or the lowest signature. They give the same ends and cuts as every tomb held.

### As built (#309)

- **Tags.** A member's letter goes under their sealing `gen`'s space tags only while every device of theirs has been heard from. Between friends it goes under the pair tags while one hasn't: a device not heard from may hold only a newer secret (from a card, or a recovery's welcome) than the `gen` of its member's add, which the sealing `gen` assumes. Letters to your own other devices, a leave among them, go under your self mailbox's tags. The model test found both: a recovering member's devices otherwise never reached the new owner device, nor a sibling that took a card.
- **Receipts.** `mail:space` is answered with receipts like other mail, under the same tags, to the sender's devices by the group's book. Each fetch looks under one source per space secret, which takes both.
- **Who welcomes.** The writer welcomes whoever it adds. Any owner device welcomes a friend member none of whose devices it has heard from. A friend welcomes a member it heard from before whose devices are all new since (a recovery onto a new device).
- **Space cards go one page per group** in `mail:sync`, the first `spaceCards` page. A group too big for one page reaches a device linked later by `mail:space` and the room.
- **`holds` asks too.** A device that hears another of yours hold an id it lacks says its own `holds` once, so a group (which the shared log doesn't name) reaches a device with nothing else to say ([0062](0062-your-devices-in-step-through-a-shared-log.md)).
- **Room state on change only.** A device announces its `space-summary` when what it holds changed, never after taking `space-state` that changed nothing, so two copies of one device log spelled apart can't keep a pair answering each other.
- **Group chat goes in the rooms only** until group letters (#311).
- **Letter `head`** is the sender's current epoch and that epoch's entry count (`deviceLogHead`), the head a member compares with the log it holds. After a recovery, epoch 0's count would hold every letter from the new writer, its `pin` among them.
- **A device two members' logs list.** An identity key the group names is that identity's alone. Otherwise the room peer, the `onMessage` author and the shown name go to the first claimant it's active for, in one order on every device: the owner, then by first `add` in the chain, then by key bytes. A chat entry counts if any claimant's log counts it, so a member who lists another's device and removes it dated 0 hides nothing.
- **Rekey on tombs** only for an incarnation the chain adds. A leave tomb for a made-up `inc` ends nobody, so it can't spend the chain's entries.
- **Resent `mail:space`** goes only to the devices it was sealed to that are still active on a live member's list (your own other devices on yours). Nothing goes once the member is out, nor a secret to your own devices once you're out.
- **The pin after a review** chains to the head the person checked. An `add` merged after it never counts.
- **Left as ADR-0067 has it.** A device that took a newer secret past a `gen` it missed holds no older one, so mail from a member who isn't its friend, sealed under its member's older sealing `gen`, waits for its siblings or the room until its summary is heard.

### As built (#311)

- **Your own devices** get a group's chat as `mail:sync` pages by the group's id, as pair chats do. No group letter is sealed to them, so a letter's recipients are the live members other than you.
- **Joins.** A member is mailed only what was written under a `list` that already held their newest live `add`, so nothing from before they joined, or from while they were out, reaches them by letter.
- **Tags** for a chat letter are the ones `mail:space` picks for that member: the sealing `gen`'s space tags, or the pair tags while a friend member's device hasn't been heard from or is left behind.
- **A letter ahead of its sender's log** is left unreceipted, and this device's summary goes to the sender's devices once per `head`, so the newer log comes. It's tried again after each mail check, so it doesn't wait for its next put.
- **Bells** ring for group letters as for a friend's, naming `space:<id>`. The worker's table doesn't hold groups yet, so they show plain text.

### As built (#314)

- **Bells** for group letters are named: the worker's table holds each live, open group, with who each member device writes as ([0068](0068-notifications-while-pigeon-is-closed.md), As built (#314)).

### Model

#### A member, per (space, member)

| State    | Entered when                                         | Left when                                                                  |
| -------- | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `out`    | start, or a counting tomb ends their last live `inc` | an `add` in the counting chain names an `inc` no counting tomb names: `in` |
| `in`     | as above                                             | every live `inc` tombed: `out`, with the cut. `close`: `closed`            |
| `closed` | the counting chain holds `close`                     | never (while a recovery waits for its `pin`, the group is `waiting`)       |

- The owner is `in` from `open` until `close`.
- Two live incarnations of one member (re-added before the tomb was heard) count as one membership.

#### A group, per device

| State     | Entered when                                                                 | Left when                                                                                                            |
| --------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `waiting` | the owner's newest epoch has no chain entry (see The chain after a recovery) | its writer's `pin` arrives: `open`, or `closed` if the chain holds `close`                                           |
| `open`    | the chain counts, holding `open`                                             | `close` counts: `closed`. A newer owner epoch with no entry: `waiting`                                               |
| `closed`  | `close` counts                                                               | a newer owner epoch with no entry: `waiting`, then `closed` again once pinned. Read-only, nothing sealed, rooms left |

#### A member's device

As 0066's Recipients and Events: active on the member's newest log once its signed keys are held, removed at once when its removal is heard. A device never waits on the owner.

#### Events

| Event                                      | What each member device does                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| The writer adds someone                    | wraps for their devices from then on. They get a welcome. No history before it. A join line                                                           |
| A member leaves, or the owner removes them | once their last `inc` is tombed: stops wrapping for them, drops their connections, keeps their entries up to the cut. The writer rekeys. A leave line |
| A removed member is added again            | a new `inc`. In again from then, with a line saying so. Nothing sent while out is mailed to them                                                      |
| A member's device log adds a device        | as 0066: wraps for it once its keys are held. Its own devices send it the group as a space card                                                       |
| A member's device log removes a device     | as 0066: stops wrapping at once. The writer rekeys                                                                                                    |
| A recovery replaces the owner's writer     | waits, sealing nothing, until the new writer's `pin`                                                                                                  |
| `rekey`                                    | takes the secret when it arrives and checks; moves rooms and tags                                                                                     |
| `close`                                    | read-only. Stops sealing and leaves the rooms                                                                                                         |

#### Invariants

1. **Converges.** Two devices holding the same chain entries, tombs and device logs compute the same members, recipients, secret `gen` and chat entries, whatever the arrival order. The chain is single-writer with one fork rule. Tombs are a grow-only set. The cut depends only on tombs.
2. **No outsider.** A content key is wrapped only for devices active on the newest logs of members live in the counting chain, as the sender holds them. Only the writer of the owner's newest epoch widens that set. A device known removed, or a writer a known recovery replaced, can't.
3. **Ends are final.** A tomb ends its incarnation everywhere it arrives. Only a new `add` brings someone back, and everyone sees it as a system line.
4. **No forging through a relay.** Everything in `mail:space`, `space-state` and space cards counts by its own signature or `check`. A member can withhold, not forge.
5. **No secret in an entry.** The space secret travels only sealed to devices. The chain holds only its `check`.
6. **Pair chats unchanged.** Nothing a released Pigeon signed or stored for a pair chat changes. The only addition, from 0.10.0, is `mail:keys`.
7. **Liveness.** Member device changes never wait on the owner. Removals and leaves wait on nobody. Adds, renames and rekeys wait on the owner's writer.

#### Concurrent changes

- **The owner removes someone on the phone while the writer adds them again** without seeing the tomb: the tomb ends the old `inc`, the new `inc` stands, and they are in. Every device agrees, and the owner sees them listed.
- **A member leaves while the owner removes them:** two tombs, one `inc`, out either way. The cut takes the lower `upto`.
- **A member links a device while the owner changes the list:** these commute, as 0066 says.
- **A device that hasn't heard a tomb yet** keeps wrapping for the departed member until it does. That is the window [0064](0064-threat-model-for-friends-and-small-groups.md) accepts ("once their removal is known").

## Consequences

- **Groups need no sequencer and no ordering.** Adds have one writer. Ends merge as a set.
- **Member changes wait on one device.** The owner adds, renames and rekeys only from the device that writes their device list, as linking does today. Other owner devices show which device to use. Removals work from any device.
- **Mail keeps its shape.** One blob per member, under per-member tags, at the member's Lighthouses. `mail:space` and `mail:keys` are two new kinds under tags the Lighthouse already can't tell apart.
- **New signed forms:** `pigeon/space-entry/v1`, `pigeon/space-tomb/v1`, `pigeon/lighthouses/v1` and `pigeon/olm-one-time/v1`. No new primitive or dependency: Ed25519, HMAC-SHA256, HKDF-SHA256 and HPKE as today, and vodozemac as 0066 approved.
- **A recovery of the owner** leaves every group they own waiting until their new device runs and pins. If that device didn't hold the group, the person checks its members first. This fails closed.
- **An old secret shows presence and mail timing** until the writer replaces it, as an old pair secret does before its replacement.
- **The owner can't hand the group on.** Leaving means closing it.
- **No group invite links.** Members are the owner's friends. A link for someone who isn't a friend yet needs its own design.
- **#295** is decided: the farewell wins. It keeps its own fix and test.

Ruled out:

- **B, adds from any owner device.** A removed device's backdated `add` lets an outsider read the group.
- **A, removals only from the writer.** Leaves can't be in the owner's chain, and removals would wait on one device.
- **The member list in the owner's shared log** ([0062](0062-your-devices-in-step-through-a-shared-log.md)). Members would need the owner's whole log, and its entries come from any of the owner's devices, so the same backdated `add` as B.
- **Handing ownership on.** A handover has to be ordered against the old owner's removals, which tombs don't order. A later record can add it as a chain entry.
- **Moving pair chats to a new wire format.** It would need a migration and a second format for nothing the code can't get from reading the friend record as a space.
