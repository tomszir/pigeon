# 0066: Letters and groups through per-device sessions

Every letter, to a friend or to a group, wraps its content key for each recipient device in a ratcheted session between that device and the sender's (Olm, from vodozemac), and a group message is fanned out per member and per device rather than sent under MLS or sender keys.

- Status: proposed. It adds a dependency (vodozemac) and a long-lived key outside WebCrypto, so the maintainer accepts it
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
  - A sequencer that is lost, removed from its owner's list or replaced by a recovery needs a successor rule, such as the owner's device-log writer.
  - Members holding different device logs pick different successors and fork the epoch chain.
  - Mending that means keeping the previous epoch to switch branches, or re-adding a member with a fresh Welcome. That is the same rollback problem three reviews broke for device lists ([0024](0024-a-signed-list-of-devices.md)).
- **Liveness.** With the sequencer offline, nobody can be removed. A device that knows a removal it can't commit must stop sending in the epoch, or the removed device keeps reading. That is a tier-1 breach under [0064](0064-threat-model-for-friends-and-small-groups.md), since the removal is known. In a group of friends, the owner's phone being away for a week stops the group.
- **Catching up.** A member away has to apply every commit in order. A commit older than the 30 days mail lives is gone, so that member is removed and re-added.
- **What it gives.** Strong forward secrecy and post-compromise security per epoch, and a standard.

### B: sender keys for groups of up to 12

- **Model.** Each device has a sending chain (a Megolm or Signal SenderKey session): one ciphertext per message, hash-ratcheted. The chain key reaches every member device through pairwise sessions, so per-device sessions are needed anyway.
- **Concurrent changes.** None to order. Each device reacts to the member list and device logs by itself.
- **On any departure,** every remaining device makes a new chain and sends it to every other: about 36 × 35 pairwise messages.
- **What it gives.** Forward secrecy along a chain. Receivers keep a chain at its earliest missing index so late mail still opens, which holds back forward secrecy by up to the mail's 30 days. Post-compromise security only at rotation.
- **What it saves** is one ciphertext for the whole group. Pigeon puts one blob per member anyway, at that member's Lighthouses, so the saving is the content's size across 12 blobs and nothing else.

### C: per-device sessions everywhere, fanned out (recommended)

The issue named A and B. C is A's first half without MLS: the per-device sessions A and B both need, used for groups too. This is how Wire's Proteus did groups.

- **Model.**
  - Each pair of devices that exchange letters has an Olm session: 3DH from a one-time key (or a fallback key), then a double ratchet.
  - A letter is sealed once under a random content key, as now.
  - Each device's wrap stays an HPKE wrap to its sealing key ([0050](0050-mail-sealed-with-hpke.md)). What it seals changes: an Olm message carrying the content key and drop value, with the sending device's id beside it.
- **Groups.** One blob per member, holding wraps for that member's devices only. That is today's mail shape, and the approved one-letter-and-one-receipt-per-member format as is.
- **Concurrent changes.** Nothing to order. A device's recipient set is a function of the logs it holds. Each log is single-writer or merges as a set, so changes commute and every device converges once it holds the same logs.
- **On a departure,** each sender stops wrapping for the departed devices once it knows. No rotation is sent.
- **What it gives.** Per-message forward secrecy, and post-compromise security as each pair of devices exchanges letters.
- **What it costs.** One Olm encryption per recipient device per letter, at most about 36. Each is a few HKDF, AES and HMAC operations, plus 3DH on a session's first message.

## Libraries

| Library                                               | Gives                                                                              | Licence       | Web build                                                                                                                                | Cost                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **vodozemac** 0.11.2 (Rust, Matrix)                   | Olm (3DH with one-time and fallback keys, double ratchet) and Megolm (sender keys) | Apache-2.0    | Builds to `wasm32-unknown-unknown`. Ships in Element Web through `@matrix-org/matrix-sdk-crypto-wasm`. Audited by Least Authority (2022) | Measured with Olm and Megolm in a release build, `opt-level = "s"`, LTO: 218 KB of wasm, 76 KB gzipped, beside the crate's 110 KB today. Fits [0041](0041-a-rust-crypto-crate-built-to-webassembly.md)'s crate, which named it. Curve25519 keys, not P-256. Not post-quantum |
| **OpenMLS** 0.9.2 (Rust)                              | MLS, RFC 9420                                                                      | MIT           | CI builds `wasm32-unknown-unknown` but doesn't test it                                                                                   | Measured, one group and one message: 1.47 MB of wasm, 405 KB gzipped. Group state and every leaf key in WebAssembly memory. Still needs a sequencer and a fork rule (option A)                                                                                               |
| **ts-mls** 1.6.4 (TypeScript)                         | MLS, RFC 9420                                                                      | MIT           | Runs in the browser on WebCrypto. Its only dependency is `@hpke/core`, pinned at 1.9.0 (Pigeon has 1.10.1, so two copies)                | No audit, as its README says. 690 KB unpacked. Private keys as raw bytes in JavaScript memory. Same sequencer and fork rule as OpenMLS                                                                                                                                       |
| **libsignal** (`@signalapp/libsignal-client` 0.108.7) | PQXDH, double ratchet, sender keys                                                 | AGPL-3.0-only | None supported. The npm package loads a native Node module (`node-gyp-build`). Third-party WebAssembly ports exist, unsupported          | Shipping it would put the deployed web app under the AGPL, which Pigeon (MIT) would have to adopt. Not usable as is                                                                                                                                                          |

## Decision (proposed)

- **Option C**, with **vodozemac's Olm** in `packages/crypto-wasm`, behind a `@pigeon/core` interface (`Ratchet`) as SPAKE2 is behind `Pake`.
- **Megolm is not used.** It stays available in the same crate if groups ever grow past what fan-out carries.
- **Build order.**
  - 0.9.0 builds groups on today's HPKE wraps, fanned out as C has it. Group letters have no forward secrecy yet, and the threat model says so.
  - 0.10.0 changes every wrap to carry an Olm message, for 1:1 and group letters and for chats your own devices send each other, in one change.
  - The group design doesn't change between them: only what a wrap seals does.
- **The membership log** (who is in a group, who may change it) belongs to the shared-spaces record that follows. This record asks two things of it: it is single-writer or merges as a set, so it never needs ordering, and it gives every member device each member's device log and session keys (below).

### Model

#### Keys a device holds

| Key                       | Lives                                                                                                                 | Bound by                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Olm identity key (X25519) | for the device's life, in WebAssembly memory, pickled at rest under a non-extractable WebCrypto AES-GCM key           | the device's Ed25519 signature over `{ v: "pigeon/olm-identity/v1", device, key }` |
| Fallback key              | replaced every 30 days. The one before is kept until the next replacement, so a first message still in the mail opens | the device's Ed25519 signature, naming its identity key                            |
| One-time keys             | used once, then deleted                                                                                               | the device's Ed25519 signature, naming the device they're for                      |
| Session state             | per pair of devices, at most 4 sessions per pair                                                                      | pickled as the identity key is                                                     |

- **One-time keys are per recipient device.** Device X sends each peer device a batch of up to 8 one-time keys meant for it alone, sealed to it. Without a server to hand each key out once, two senders using the same key would break the second session. Keys addressed to one device can't be used by another, so this can't happen.
- **When the batch runs out,** the fallback key covers it.
- **Never copied.** Session state, the identity key and one-time keys never leave the device: not in a link bundle, an export file ([0029](0029-your-data-in-a-file-for-your-own-devices.md)), the shared log or a card. A new or imported device makes its own.

#### A session, per (this device L, peer device P)

| State     | Entered when                                                                                                  | Left when                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`    | start                                                                                                         | L holds P's signed identity key and a one-time or fallback key, and needs to send to P: goes to `opening`                                          |
| `opening` | L made an outbound session. Every message is a pre-key message, and the first carries a session claim (below) | a message from P in this session opens: goes to `open`                                                                                             |
| `open`    | a message in the session opened, either way                                                                   | P is known removed from its owner's list, or the person or group is gone: goes to `closed`. A message from P opens in no session: goes to `wedged` |
| `wedged`  | L holds a message from P that no session opens                                                                | L opens a new session to P (`opening`) and asks P, in it, to re-put that letter                                                                    |
| `closed`  | as above                                                                                                      | never. State is deleted and nothing from P's sessions counts                                                                                       |

- **Session claim.** The first plaintext in a new session is the opening device's Ed25519 signature over `{ v: "pigeon/olm-session/v1", from, to, session }`, where `session` is the session id. An inbound session counts only with a valid claim from a device active on its owner's newest list. A stolen Olm identity key can't open a session that passes for the device: the claim needs the non-extractable device key, as `hello` binds a channel ([0043](0043-hellos-bound-to-their-channel.md)).
- **Two at once.** When L and P open sessions to each other at the same time, both are kept. Each sends on the one it last opened a message in, ties going to the lower session id by bytes. More than 4 drops the one least recently used.
- **Out of order.** Skipped message keys are held as Olm holds them, a bounded number per chain, and dropped after 30 days with the mail that needed them. A letter past that bound wedges the session, which mends as above.

#### Recipients

- **For a friend:** the friend's devices active on their newest device log, plus your own other active devices (a copy).
- **For a group:** the devices active on each member's newest device log, for members on the group's newest member list, minus this device. Grouped by member, one blob each.
- **Your own devices' chats** ([0062](0062-your-devices-in-step-through-a-shared-log.md)'s `mail:sync` chat pages): your other active devices, over the same sessions, since a page carries the same messages a letter does.

#### Events

| Event                                           | What each device does                                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A member's device log adds a device             | includes it once it holds the device's signed keys. Until then that device gets the messages from its own devices' chat pages                                       |
| A member's device log removes a device          | stops wrapping for it at once, closes its sessions, refuses its letters and entries from then on, as [0062](0062-your-devices-in-step-through-a-shared-log.md) says |
| The member list adds someone                    | includes their devices for messages written from then on. No history before the join, and a system line says they joined                                            |
| The member list removes someone, or they leave  | stops wrapping for all their devices at once, and takes nothing more from them in the group                                                                         |
| A recovery replaces a member's device log epoch | recomputes the set from the new log. Devices left off are removed, as above                                                                                         |
| A letter is re-put                              | the same content and id, wrapped again in each device's current session. A device that took it takes it once                                                        |

#### Invariants

1. **No outsider.** A content key is wrapped only for a device in the recipient set as the sender holds it when sealing. Never for a device known removed, and never for a non-member.
2. **Forward secrecy.** A wrap opens only with an Olm message key, deleted once used or 30 days after it was skipped. A blob kept by a Lighthouse or carrier, and the sender's or recipient's keys stolen later, open nothing taken already.
3. **No ordering needed.** The recipient set is a function of the newest member list and device logs a device holds. Each merges the same whatever the arrival order, so two devices holding the same logs wrap for the same devices. No state depends on agreeing which change came first.
4. **No impersonation through a session.** Every chat entry inside is still signed by its device's Ed25519 key, for its log, as today. A session counts only with a device-signed claim. A stolen Olm key reads nothing it didn't already hold and writes as no one.
5. **No reuse.** Ratchet state exists on one device only. Nothing copies it, so no two devices send under one chain key.
6. **Liveness.** A sender with no session and no key for a device has its fallback key from the same signed bundle as its identity key, so a device that published a bundle can always be written to. A wedged session mends by a new session and a re-put, with no one else online.

#### Concurrent group changes

- **Under C** there is nothing to order, as invariant 3 says.
  - Two members changing their own device logs at once commute.
  - The owner changing the member list while a member links a device also commutes.
  - A device that hasn't heard a change yet wraps by the logs it holds: an addition reaches the new device a little late, through re-puts and chat pages. A removal it hasn't heard of is the window [0064](0064-threat-model-for-friends-and-small-groups.md) accepts ("once their removal is known").
- **Under A**, only the sequencer commits. Changes queue at it. Replacing it forks unless every member holds the same device logs.
- **Under B**, as under C, plus every departure rotates every device's chain.

### What moves over

- **Kept as is.** Chat logs, entries and signatures. Nothing is re-encrypted. History on a device was never forward-secret and stays where it is.
- **Letters already at Lighthouses** were sealed with HPKE and expire within 30 days.
- **From 0.10.0,** a letter's wraps carry Olm messages only, as a new blob version (`v: 3`), with the kind still bound in `commit`.
  - A device that has published no Olm keys gets no letters and meets its friends live until it updates, as Pigeons from before letters did.
  - No HPKE-only wrap is kept beside it.
- **Unchanged.** Other mail (`farewell`, `self`, `sync` other than chat pages, `rekey`, `invite`, `receipt`) stays HPKE to sealing keys: it carries secrets and lists, not messages. A key stolen later still opens those within 30 days, and the threat model says so.

## Consequences

- **Groups** need no sequencer, no epochs and no fork rule. A removal takes effect at each sender as soon as it knows, and the owner can be away for weeks.
- **Mail stays one blob per recipient**, of the same size and shape. A Lighthouse sees nothing new: wraps are still anonymous HPKE wraps, and the Olm message, which names its sender's key, is inside.
- **Cost of the crypto.** About 36 Olm encryptions per group letter and one stored session update each, against one MLS or Megolm encryption. Small at 12.
- **Cost of the crate.** The crate grows by about 220 KB of wasm (76 KB gzipped), loaded the first time a letter is sealed or opened.
- **One new kind of key** lives outside WebCrypto: the Olm identity key, for the device's life. That is an exception to the "short-lived only" rule in [0041](0041-a-rust-crypto-crate-built-to-webassembly.md), which accepting this record grants.
  - It can't sign for the device, so losing it can't forge a friend.
  - Whoever reads the page's memory can already use the device's keys.
- **Not post-quantum.** Olm has no PQXDH. A hybrid needs a new decision, as [0050](0050-mail-sealed-with-hpke.md) says.
- **Forward secrecy covers letters and chat pages.** It doesn't cover what devices keep, or other mail kinds.
- **Copied profiles** ([0028](0028-one-tab-and-copied-profiles.md)) holding the same ratchet state would reuse message keys. The copy is detected and warned about already. Its sessions wedge on the friend's side and mend by new sessions.
- **Not standardised.** Olm is not an IETF standard as MLS is. It is the double ratchet and 3DH, specified by Matrix, audited and deployed on the web.

Ruled out:

- **A: MLS with a sequencer.** The sequencer stops removals while it's away, and replacing it forks the group. It also costs about 1.5 MB of wasm, or an unaudited TypeScript library.
- **B: sender keys.** It needs the same pairwise sessions to send its chains, plus a rotation to every device on each departure. It saves nothing on mail, since Pigeon puts one blob per member anyway.
- **libsignal.** The AGPL would cover the deployed app, and there is no supported web build.
- **Own ratchet on WebCrypto.** That would be a new construction where an audited one exists.
