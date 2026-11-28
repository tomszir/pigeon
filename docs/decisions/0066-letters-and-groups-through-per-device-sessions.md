# 0066: Letters and groups through per-device sessions

Every letter, to a friend or to a group, wraps its content key for each recipient device in a ratcheted session between that device and the sender's (Olm, from vodozemac), and a group message is fanned out per member and per device rather than sent under MLS or sender keys.

- Status: accepted. Amends [0041](0041-a-rust-crypto-crate-built-to-webassembly.md): the Olm identity key is the one long-lived key outside WebCrypto
- Date: 2026-11-28

## Context

Letters are sealed to each device's long-term sealing key ([0050](0050-mail-sealed-with-hpke.md)), so whoever keeps a blob and later holds that key opens it ([threat-model.md](../threat-model.md), Limits). 0.9.0 · Groups needs group messages, and 0.10.0 · Forward secrecy needs letters a key stolen later can't open. Issue #110 asks for one decision for both, before either is built.

Constraints:

- **No server orders anything.** Device logs and the shared log are single-writer chains or per-author logs that converge whatever the arrival order ([0003](0003-signed-append-only-logs-not-yjs.md), [0024](0024-a-signed-list-of-devices.md), [0062](0062-your-devices-in-step-through-a-shared-log.md)).
- **Scope** is 5 to 12 friends ([0064](0064-threat-model-for-friends-and-small-groups.md)). At up to about 3 devices each, a group is at most about 36 devices.
- **The approved group format** (#237 "Panels", comment on #110): a signed member list, one letter and one receipt per member, one mark per message listing who has it, with a gap named ("Not mailed to Sam yet").
- **Mail** is one blob per recipient identity, at its own Lighthouses, under its own tag, with one wrap per device, at most 64 wraps and 64 KB. It lives at most 30 days.
- **Keys.** Long-lived keys stay non-extractable in WebCrypto. The Rust crate holds short-lived or session secrets only ([0041](0041-a-rust-crypto-crate-built-to-webassembly.md)). WebCrypto has no ratchet and no MLS.
- **Pre-1.0.** No dual formats. Signed logs stay as they are.

## Options

### A: per-device sessions for 1:1, MLS (RFC 9420) for groups, one device as sequencer

- **Model.** Each member device is an MLS leaf. Only the sequencer device commits. Every other device sends proposals (add a device, remove one, update its leaf) to the sequencer by mail and waits for the commit. Epochs form one chain, like a device log.
- **Concurrent changes.** Two devices can't commit at once, so there is no fork while the sequencer stands. Proposals made in an old epoch go stale when a commit lands and must be sent again.
- **When the sequencer goes.**
  - The owner can name the sequencer in the owner-signed member list. That is one chain, so there is no fork.
  - A successor taken from device logs instead (the owner's list writer after a lost device or a recovery) forks when members hold different logs. Mending that means keeping the previous epoch to switch branches, the rollback problem three reviews broke for device lists ([0024](0024-a-signed-list-of-devices.md)).
- **Liveness.** Every change waits on that one device, not only member changes: every member's device adds and removals too. A member's stolen phone, removed from that member's own list, keeps reading the group until the sequencer commits, unless everyone who knows stops sending. Sending on breaches tier 1 under [0064](0064-threat-model-for-friends-and-small-groups.md), since the removal is known. Stopping stalls the group while the sequencer is away.
- **Catching up.** A member away has to apply every commit in order. A commit older than the 30 days mail lives is gone, so that member is removed and re-added.
- **What it gives.** Strong forward secrecy and post-compromise security per epoch, and a standard.

### B: sender keys for groups of up to 12

- **Model.** Each device has a sending chain (Megolm from vodozemac. libsignal's SenderKey isn't usable, see Libraries): one ciphertext per message, hash-ratcheted. The chain key reaches every member device through pairwise sessions, so per-device sessions are needed anyway.
- **Concurrent changes.** None to order. Each device reacts to the member list and device logs by itself.
- **On any departure,** every remaining device makes a new chain and sends it to every other: about 36 × 35 pairwise messages.
- **What it gives.** Forward secrecy along a chain. Receivers keep a chain at its earliest missing index so late mail still opens, which holds back forward secrecy by up to the mail's 30 days. Post-compromise security only at rotation.
- **What it saves** is one encryption per message where C does one per recipient device, about 36. It saves no mail: Pigeon puts one blob per member anyway, at that member's Lighthouses. What counts against it is weaker forward secrecy and the rotation traffic.

### C: per-device sessions everywhere, fanned out (chosen)

The issue named A and B. C is A's first half without MLS: the per-device sessions A and B both need, used for groups too. This is how Wire's Proteus did groups.

- **Model.**
  - Each pair of devices that exchange letters has an Olm session: 3DH from a one-time key (or a fallback key), then a double ratchet.
  - Each blob (one per friend or group member) is sealed under its own random content key. Two members' blobs of one group letter at the same Lighthouse don't share bytes.
  - Each device's wrap stays an HPKE wrap to its sealing key ([0050](0050-mail-sealed-with-hpke.md)). What it seals changes: an Olm message carrying the content key and drop value, with the sending device's id beside it.
- **Groups.** One blob per member, holding wraps for that member's devices only. That is today's mail shape, and the approved one-letter-and-one-receipt-per-member format as is.
- **Concurrent changes.** Nothing to order. A device's recipient set is a function of the logs it holds. Each log is single-writer or merges as a set, so changes commute and every device converges once it holds the same logs.
- **On a departure,** each sender stops wrapping for the departed devices once it knows. No rotation is sent.
- **What it gives.** Per-message forward secrecy, and post-compromise security as each pair of devices exchanges letters.
- **What it costs.**
  - One Olm encryption per recipient device per letter, at most about 36. Each is a few HKDF, AES and HMAC operations, plus 3DH on a session's first message.
  - Session setup when a group forms: up to 35 sessions per device, made the first time it writes. That means 4 one-time keys for each peer device.
  - Group letters have no forward secrecy until 0.10.0 (see Build order), where A or B would have it from the start.

## Libraries

| Library                                               | Gives                                                                              | Licence       | Web build                                                                                                                                | Cost                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **vodozemac** 0.11.2 (Rust, Matrix)                   | Olm (3DH with one-time and fallback keys, double ratchet) and Megolm (sender keys) | Apache-2.0    | Builds to `wasm32-unknown-unknown`. Ships in Element Web through `@matrix-org/matrix-sdk-crypto-wasm`. Audited by Least Authority (2022) | Measured with Olm and Megolm in a release build, `opt-level = "s"`, LTO: 218 KB of wasm, 76 KB gzipped, beside the crate's 110 KB today. Fits [0041](0041-a-rust-crypto-crate-built-to-webassembly.md)'s crate, which named it. Curve25519 keys, not P-256. Not post-quantum |
| **OpenMLS** 0.9.2 (Rust)                              | MLS, RFC 9420                                                                      | MIT           | CI builds `wasm32-unknown-unknown` but doesn't test it                                                                                   | Measured, one group and one message: 1.47 MB of wasm, 405 KB gzipped. Group state and every leaf key in WebAssembly memory. Still needs a sequencer and a fork rule (option A)                                                                                               |
| **ts-mls** 1.6.4 (TypeScript)                         | MLS, RFC 9420                                                                      | MIT           | Runs in the browser on WebCrypto. Its only dependency is `@hpke/core`, pinned at 1.9.0 (Pigeon has 1.10.1, so two copies)                | No audit, as its README says. 690 KB unpacked. Private keys as raw bytes in JavaScript memory. Same sequencer and fork rule as OpenMLS                                                                                                                                       |
| **libsignal** (`@signalapp/libsignal-client` 0.108.7) | PQXDH, double ratchet, sender keys                                                 | AGPL-3.0-only | None supported. The npm package loads a native Node module (`node-gyp-build`). Third-party WebAssembly ports exist, unsupported          | Shipping it would put the deployed web app under the AGPL, which Pigeon (MIT) would have to adopt. Not usable as is                                                                                                                                                          |

## Decision

- **Option C**, with **vodozemac's Olm** in `packages/crypto-wasm`, behind a `@pigeon/core` interface (`Ratchet`) as SPAKE2 is behind `Pake`.
- **vodozemac is an approved dependency.** It goes in the crate's `Cargo.toml`, pinned exactly, as `spake2` and `argon2` are, and is built in 0.10.0. Check its RustSec advisories when pinning.
- **The exception to 0041.** The Olm identity key is long-lived and lives outside WebCrypto, which the maintainer allowed.
  - In use, it sits in the crate's WebAssembly memory.
  - At rest, it is a vodozemac pickle in IndexedDB, encrypted under a non-extractable WebCrypto AES-GCM key held by this device alone.
  - It never leaves the device, as Never copied below says.
  - Every other long-lived key (identity, device, sealing) stays non-extractable in WebCrypto.
- **Megolm is not used.** It stays available in the same crate if groups ever grow past what fan-out carries.
- **Build order.**
  - 0.9.0 builds groups on today's HPKE wraps, fanned out as C has it. Group letters have no forward secrecy yet, and the threat model says so.
  - 0.10.0 changes every wrap to carry an Olm message, for 1:1 and group letters and for chats your own devices send each other, in one change.
  - The group design doesn't change between them: only what a wrap seals does.
- **For the shared-spaces record.** The membership log (who is in a group, who may change it) belongs to the shared-spaces record that follows. That record must settle three things this one leaves open:
  - It is single-writer or merges as a set, so it never needs ordering.
  - It gives every member device each member's device log and key bundle.
  - **Open item:** a sealed letter kind, and its tags, for one-time key batches between members who aren't friends. Friends already have pair tags. Members who only share a group have none (below).
- **Only member changes wait on the owner.** A device add or removal waits only on that member's own list writer, as today.

### Model

#### Keys a device holds

| Key                       | Lives                                                                                                                      | Bound by                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Olm identity key (X25519) | until the device loses its Olm state, in WebAssembly memory, pickled at rest under a non-extractable WebCrypto AES-GCM key | the device's Ed25519 signature over `{ v: "pigeon/olm-identity/v1", device, gen, key }`. The highest `gen` wins |
| Fallback key              | replaced every 30 days. The one before is kept until the next replacement, so a first message still in the mail opens      | the device's Ed25519 signature, naming its identity key                                                         |
| One-time keys             | used once, then deleted                                                                                                    | the device's Ed25519 signature, naming the device they're for                                                   |
| Session state             | per pair of devices, at most 4 sessions per pair                                                                           | pickled as the identity key is                                                                                  |

- **The bundle** is the identity key with its `gen` and the fallback key. It travels wherever the device's signed sealing key does: `hello`, letters carrying device logs, invite cards, and the group's space.
- **One-time keys are per recipient device.** Device X sends each peer device a batch of up to 4 one-time keys meant for it alone, sealed to it. Without a server to hand each key out once, two senders using the same key would break the second session. Keys addressed to one device can't be used by another, so this can't happen.
- **When the batch runs out,** the fallback key covers it.
- **Never copied.** Session state, the identity key and one-time keys never leave the device: not in a link bundle, an export file ([0029](0029-your-data-in-a-file-for-your-own-devices.md)), the shared log or a card. A new or imported device makes its own.
- **Lost state.** A device that loses its Olm state while keeping its device key makes a new identity key with `gen` one higher and sends its bundle again. Each peer closes its sessions under the old `gen` and wraps again, in a new session, every letter the device hasn't receipted.
- **Stored before sent.** The pickle after an encryption is stored before the blob carrying it is put. A tab closing in between loses the letter, which is sealed again from the next index, never reusing one.

#### A session, per (this device L, peer device P)

| State     | Entered when                                                                                                  | Left when                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`    | start                                                                                                         | L holds P's signed identity key and a one-time or fallback key, and needs to send to P: goes to `opening`                                          |
| `pending` | a wrap names P as sender, but L's newest copy of P's owner's list doesn't have P active                       | L holds the log with P active: the wrap is opened. The letter is left untaken meanwhile, as letters are today, and no one-time key is spent        |
| `opening` | L made an outbound session. Every message is a pre-key message, and the first carries a session claim (below) | a message from P in this session opens: goes to `open`                                                                                             |
| `open`    | a message in the session opened, either way                                                                   | P is known removed from its owner's list, or the person or group is gone: goes to `closed`. A message from P opens in no session: goes to `wedged` |
| `wedged`  | L holds a message from P, on P's owner's list, that no session opens                                          | L opens a new session to P (`opening`). P re-wraps in it every letter L hasn't receipted, oldest first. No letter needs naming                     |
| `closed`  | as above                                                                                                      | never. State is deleted and nothing from P's sessions counts                                                                                       |

- **Session claim.** The first plaintext in a new session is the opening device's Ed25519 signature over `{ v: "pigeon/olm-session/v1", from, to, session }`, where `session` is the session id. An inbound session counts only with a valid claim from a device active on its owner's newest list. A stolen Olm identity key can't open a session that passes for the device: the claim needs the non-extractable device key, as `hello` binds a channel ([0043](0043-hellos-bound-to-their-channel.md)).
- **Two at once.** When L and P open sessions to each other at the same time, both are kept. Each sends on the one it last opened a message in, ties going to the lower session id by bytes. More than 4 drops the one least recently used, never an `open` session for an `opening` one. L opens at most one new session to P a day, since the sender id beside a wrap is only a claim until the Olm message opens.
- **Out of order.** Olm keeps at most 40 skipped message keys (vodozemac's `MAX_MESSAGE_KEYS`). Mail arrives in any order, so three rules keep a chain inside that window:
  - **A re-put never advances a chain.** It seals the same Olm message again for every device the letter was first wrapped for. Only a device new to the letter gets a new Olm message.
  - **Ascending order on arrival.** A device opens the HPKE wraps of everything one mail check fetched, from every Lighthouse, then feeds the Olm messages to each session in ascending chain and index order.
  - **At most 32 unreceipted per device.** A sender holds at most 32 Olm messages to one device that it hasn't had a receipt for. Past that it seals nothing new to that device until a receipt comes. The entries go in the next letter, which carries everything not yet known held.
- **Skipped keys** are dropped after 30 days with the mail that needed them. A letter that still falls outside the window wedges the session, which mends as above.

#### Recipients

- **For a friend:** the friend's devices active on their newest device log.
- **For a group:** the devices active on each member's newest device log, for members on the group's newest member list, minus this device. Grouped by member, one blob each. A letter names the member-list version it was written under, so a member added after it sees the gap explained.
- **Your own devices' chats** ([0062](0062-your-devices-in-step-through-a-shared-log.md)'s `mail:sync` chat pages): your other active devices, over the same sessions, since a page carries the same messages a letter does.

#### Events

| Event                                           | What each device does                                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A member's device log adds a device             | includes it once it holds the device's signed keys. Until then that device gets the messages from its own devices' chat pages                                       |
| A member's device log removes a device          | stops wrapping for it at once, closes its sessions, refuses its letters and entries from then on, as [0062](0062-your-devices-in-step-through-a-shared-log.md) says |
| The member list adds someone                    | includes their devices for messages written from then on. No history before the join, and a system line says they joined                                            |
| The member list removes someone, or they leave  | stops wrapping for all their devices at once, and takes nothing more from them in the group                                                                         |
| A recovery replaces a member's device log epoch | recomputes the set from the new log. Devices left off are removed, as above                                                                                         |
| A letter is re-put                              | the same content and id. Its members are fixed when first sealed, less anyone removed since. Their devices are recomputed. A device that took it takes it once      |

#### Invariants

1. **No outsider.** A content key is wrapped only for a device in the recipient set as the sender holds it when sealing. Never for a device known removed, and never for a non-member.
2. **Forward secrecy.** A wrap opens only with an Olm message key, deleted once used or 30 days after it was skipped. A blob kept by a Lighthouse or carrier, and the sender's or recipient's keys stolen later, open nothing taken already.
   - Exception: a session begun on a fallback key, until its first DH step. Vodozemac keeps the fallback key and the one before, so a thief holding them and the identity key derives that first chain.
   - To shorten it, a device answers a session's first pre-key message at once with an Olm message beside its receipt, which steps the ratchet.
3. **No ordering needed.** The recipient set is a function of the newest member list and device logs a device holds. Each merges the same whatever the arrival order, so two devices holding the same logs wrap for the same devices. No state depends on agreeing which change came first.
4. **No impersonation through a session.** Every chat entry inside is still signed by its device's Ed25519 key, for its log, as today. A session counts only with a device-signed claim. A stolen Olm key reads nothing it didn't already hold and writes as no one.
5. **No reuse.** Ratchet state exists on one device only. Nothing copies it, so no two devices send under one chain key.
6. **Liveness.** A sender with no session and no one-time key for a device has its fallback key from the same signed bundle as its identity key, so a device whose bundle is current can always be written to. A device that lost its state makes its bundle current again with a higher `gen`. A wedged session mends by a new session and a re-wrap of what wasn't receipted, with only the two devices taking part, each when it next checks mail.

#### Concurrent group changes

- **Under C** there is nothing to order, as invariant 3 says.
  - Two members changing their own device logs at once commute.
  - The owner changing the member list while a member links a device also commutes.
  - A device that hasn't heard a change yet wraps by the logs it holds: an addition reaches the new device a little late, through re-puts and chat pages. A removal it hasn't heard of is the window [0064](0064-threat-model-for-friends-and-small-groups.md) accepts ("once their removal is known").
- **Under A**, only the sequencer commits. Every member and device change queues at it. One the owner names in the member list doesn't fork.
- **Under C** too, member changes wait for the owner. Device changes don't.
- **Under B**, as under C, plus every departure rotates every device's chain.

### What moves over

- **Kept as is.** Chat logs, entries and signatures. Nothing is re-encrypted. History on a device was never forward-secret and stays where it is.
- **Letters already at Lighthouses** were sealed with HPKE and expire within 30 days.
- **From 0.10.0,** a letter's wraps carry Olm messages only, as a new blob version (`v: 3`), with the kind still bound in `commit`. `letter` blobs, and `sync` blobs carrying chat pages, are `v: 3`. Every other blob stays `v: 2`.
  - A device that has published no Olm keys gets no letters and meets its friends live until it updates, as Pigeons from before letters did.
  - No HPKE-only wrap is kept beside it.
- **Unchanged.** Other mail (`farewell`, `self`, `sync` other than chat pages, `rekey`, `invite`, `receipt`) stays HPKE to sealing keys: it carries secrets and lists, not messages. A key stolen later still opens those within 30 days, and the threat model says so.

## Consequences

- **Groups** need no sequencer, no epochs and no fork rule. A removal takes effect at each sender as soon as it knows. A member's device changes never wait on the owner. Only member changes do, under every option.
- **Mail stays one blob per recipient**, of the same size and shape. A Lighthouse sees nothing new.
  - Wraps are still anonymous HPKE wraps, and the Olm message, which names its sender's key, is inside.
  - Each member's blob has its own content key, so blobs of one group letter don't match.
  - It still sees the same tags, sizes and timing.
- **Cost of the crypto.** About 36 Olm encryptions per group letter and one stored session update each, against one MLS or Megolm encryption. Small at 12.
- **Cost of the crate.** The crate grows by about 220 KB of wasm (76 KB gzipped), loaded the first time a letter is sealed or opened.
- **One new kind of key** lives outside WebCrypto: the Olm identity key, until the device loses its Olm state. That is the exception to the "short-lived only" rule in [0041](0041-a-rust-crypto-crate-built-to-webassembly.md) stated under Decision.
  - It can't sign for the device, so losing it can't forge a friend.
  - Whoever reads the page's memory can already use the device's keys.
- **Not post-quantum.** Olm has no PQXDH. A hybrid needs a new decision, as [0050](0050-mail-sealed-with-hpke.md) says.
- **Forward secrecy covers letters and chat pages.** It doesn't cover what devices keep, or other mail kinds.
  - A pickle rewritten per message can leave old copies in the browser's storage, so an image of the disk may hold old ratchet state.
  - The HPKE layer still needs the sealing key, which never leaves WebCrypto, so Olm state alone opens no kept blob.
- **Copied profiles** ([0028](0028-one-tab-and-copied-profiles.md)) holding the same ratchet state would reuse message keys. The copy is detected and warned about already. Its sessions wedge on the friend's side and mend by new sessions.
- **Not standardised.** Olm is not an IETF standard as MLS is. It is the double ratchet and 3DH, specified by Matrix, audited and deployed on the web.

Ruled out:

- **A: MLS with a sequencer.** Every device change of every member waits on one device. A successor not named by the owner forks the group. It also costs about 1.5 MB of wasm, or an unaudited TypeScript library.
- **B: sender keys.** It needs the same pairwise sessions to send its chains, plus a rotation to every device on each departure, and its forward secrecy waits on late mail. What it saves is about 36 cheap encryptions per message, and nothing on mail.
- **libsignal.** The AGPL would cover the deployed app, and there is no supported web build.
- **Own ratchet on WebCrypto.** That would be a new construction where an audited one exists.
