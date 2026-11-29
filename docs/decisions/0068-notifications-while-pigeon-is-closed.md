# 0068: Notifications while Pigeon is closed

An opt-in Web Push, in which a device registers one push subscription at up to two of its own Lighthouses together with its tags for the next 14 days, and each put under one of them carries a small sealed "bell" that the Lighthouse relays as the push payload and the device's service worker opens to say who wrote.

- Status: accepted. Amends [0055](0055-waiting-for-mail-at-a-lighthouse.md): a Lighthouse writes down a tag set, for a registered push subscription only. Adds no dependency
- Date: 2026-11-28

## Context

With Pigeon closed nothing tells you mail came (#145). A wait ([0055](0055-waiting-for-mail-at-a-lighthouse.md)) holds a connection, and a phone's browser closes a background page's sockets, so on a phone waits cover only the time Pigeon is on screen. The roadmap's 0.9.0 test says "Mika's phone, with Pigeon closed, shows that Toms wrote, and opening it shows the message", and says groups need a decision on push subscriptions since the Lighthouse would hold them.

Constraints:

- **A Lighthouse knows no one.** It sees addresses and daily tags, never identities or keys ([0037](0037-the-lighthouse-and-its-mailbox.md)). A tag is `HMAC(secret, recipient identity, UTC date)`.
- **Waits live in memory only.** A connection's tag set is never written down ([0055](0055-waiting-for-mail-at-a-lighthouse.md)). A push subscription has to outlive a restart and a closed Pigeon, so it can't be a wait.
- **A closed Pigeon runs nothing but a service worker,** which can't name tomorrow's tags unless they were named ahead.
- **A sealing key is non-extractable.** A worker can use it from IndexedDB without reading it. The Olm state ([0066](0066-letters-and-groups-through-per-device-sessions.md)) is WebAssembly memory with a pickle that a worker and a page would both rewrite, so a worker must not open letters.
- **Scope** is 5 to 12 friends ([0064](0064-threat-model-for-friends-and-small-groups.md)). The push service is infrastructure Pigeon runs over, and sees only what is stated below.
- **No server of ours in the middle.** The official Lighthouses are run by the maintainer. Lighthouses run by others are on the roadmap, so push can't need a key only the maintainer holds.

### What the platforms do today

| Platform                             | Web Push today                                                                                                                                                                                                                                                                                                      | Source                                                                                                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iPhone and iPad, installed web app   | From iOS 16.4, for web apps added to the Home Screen. Permission is asked in response to a tap. Integrates with Focus. Every push must show a notification: a subscription that doesn't is revoked. Subscriptions use `*.push.apple.com`. Safari tabs on iOS: reported as unable to ask, not stated by Apple's post | [WebKit, Web Push for Web Apps](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), [WebKit, Meet Web Push](https://webkit.org/blog/12945/meet-web-push/), [9to5Mac](https://9to5mac.com/2023/02/16/iphone-web-app-new-features-ios-16-4/) |
| iOS 18.4, Declarative Web Push       | A push whose JSON the browser shows itself, with no service worker. It can't open a sealed payload, so it can't carry a sealed bell                                                                                                                                                                                 | [WebKit, Meet Declarative Web Push](https://webkit.org/blog/16535/meet-declarative-web-push/)                                                                                                                                                                   |
| Android, Chrome                      | A service worker is woken for a push with the page closed. `userVisibleOnly: true` is required. A push that shows nothing gets Chrome's own "This site has been updated in the background"                                                                                                                          | [web.dev, subscribing](https://web.dev/articles/push-notifications-subscribing-a-user), [web.dev, handling messages](https://web.dev/articles/push-notifications-handling-messages), [web.dev, overview](https://web.dev/articles/push-notifications-overview)  |
| Desktop, Safari (macOS 13 and later) | Safari need not be running for a push to arrive                                                                                                                                                                                                                                                                     | [WebKit, Meet Web Push](https://webkit.org/blog/12945/meet-web-push/)                                                                                                                                                                                           |
| Desktop, Chrome, Edge, Firefox       | Push API from Chrome 50, Edge 79, Firefox 44. Whether a push arrives with the whole browser quit was not checked for this record, so desktop is best effort                                                                                                                                                         | [Can I use, Push API](https://caniuse.com/push-api), [MDN, Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API)                                                                                                                                 |

- **One subscription per service worker.** A registration has one associated subscription ([W3C Push API §3.4.1](https://www.w3.org/TR/push-api/)). Its key is set at subscribe, and the spec's text, read second hand, says another key means unsubscribing first. So a device has one push key at a time, not one per Lighthouse.
- **The endpoint is a capability.** Knowledge of it is all that sends a message ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Push_API)). A VAPID key restricts a subscription to one sender, and push services must refuse others ([RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)). Chrome needs one at subscribe and Firefox treats it as optional ([web.dev](https://web.dev/articles/push-notifications-subscribing-a-user)); Safari's own examples pass one ([WebKit](https://webkit.org/blog/16535/meet-declarative-web-push/)).
- **What the push service sees.** The payload is encrypted to keys the browser holds ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)). It "will see which application server is talking to which user agent", and "the timing and length of communication cannot be hidden" ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291), [Push API §4](https://www.w3.org/TR/push-api/)). Padding hides length.
- **Limits.** A push service need not take more than 4096 octets ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)). Subscriptions expire, and the browser says so by `pushsubscriptionchange` ([Push API §3.4](https://www.w3.org/TR/push-api/)).

Not checked, and made by the build on real devices (see Checks the build must make): Apple's developer page on web push and Mozilla's support article didn't load, and Chrome's push host and the desktop browsers' behaviour with the browser quit weren't read.

## Options

### A: no notifications while closed

- **Model.** Waits cover an open Pigeon. A closed one finds mail when opened, as today.
- **Learns.** Nothing new anywhere.
- **Costs.** On a phone, where Pigeon is closed nearly all day, a message is seen when you next open it. The 0.9.0 test ("Pigeon closed, shows that Toms wrote") isn't met. It would have to be reworded to "opening shows the message".

### B: Web Push with no payload

- **Model.** A device leaves a subscription and its tags at a Lighthouse. A put under one pushes an empty message. The worker shows "Pigeon: new mail".
- **What it tells.** That something came, not from whom. The lock screen can't say who.
- **Cost.** Everything in C except the bell.

### C: Web Push with a sealed bell (chosen)

- **Model.** As B, and each put carries a bell: a tiny letter sealed to the recipient's devices, which the Lighthouse relays unopened as the push payload.
- **What it tells.** Who wrote, to the device's worker alone.
- **Cost.** One more small wrap per recipient device on a put, and a worker that opens it.

### Where the VAPID key lives

| Option                                                                            | Gives                                                                                                                                                                                                                            | Costs                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. One key, the maintainer's, on the official Lighthouses                         | Nothing for a device to generate. An endpoint alone doesn't push                                                                                                                                                                 | One secret copied to every Lighthouse that pushes. Others' Lighthouses can't push without it, so push needs the maintainer, which the roadmap's "needs nothing of ours" rules out. A stolen key pushes to every endpoint a Lighthouse holds |
| 2. One key per Lighthouse                                                         | Each operator holds only their own                                                                                                                                                                                               | A device has one subscription per service worker registration, so one key. Separate registrations per scope would be one subscription per Lighthouse, a workaround no source describes for installed web apps. Not taken                    |
| 3. A key per device, its private half handed to the Lighthouses                   | No shared secret. Any Lighthouse on the list can push. Rotating the subscription ends every holder                                                                                                                               | The private key is extractable, which departs from "long-lived keys stay non-extractable", and a leaked Lighthouse store pushes until the device rotates                                                                                    |
| 4. A key per device, non-extractable, signing a token for each day ahead (chosen) | As 3, with no key leaving the device. The push service enforces the end: a token is valid for 24 hours at most ([RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)), so a Lighthouse holding 14 tokens can't push after the last | The page signs 14 tokens at registration. Not checked: that each push service accepts a token signed days before it is used, which the build tests on all three and, if one refuses, sends this record back for amendment                   |
| 5. A push relay run by the maintainer                                             | One place holds the key and sends                                                                                                                                                                                                | A new server that every Lighthouse tells when each device gets mail. A new party, and the opposite of the Lighthouse model                                                                                                                  |

## Decision

- **Option C, with a non-extractable key per device (option 4).**
- **Opt-in, per device, off by default.** Turning it on, in Settings under Network, says what is learned (below) and then asks the browser's permission. On iPhone it is offered only to the Home Screen app. There is no per-chat setting yet.
- **Mail never depends on it.** A push is a cue, like a wait: it never moves a cursor or takes anything. The look is still the only way mail is fetched, and a device that gets no push finds its mail on the 10-minute schedule or when opened.

### What a device keeps

| Item                   | Lives                                                                         | Notes                                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push subscription      | the browser                                                                   | One. Replaced at least every 14 days and whenever a Lighthouse is taken off the list                                                                                               |
| Push key               | made with each subscription, an ECDSA P-256 pair for VAPID, held in IndexedDB | **Non-extractable.** It signs the VAPID tokens below, and is a send capability for one subscription, not an identity. It dies with the subscription                                |
| A table for the worker | IndexedDB                                                                     | For each friend or space: id, shown name, and the devices active on its list. The page rewrites it when a name or device log changes. The sealing key itself stays non-extractable |

### Registration

- **Request.** A new `push-add { endpoint, keys, vapid, tags, seconds, drop }`:
  - `endpoint`, `keys` (`p256dh`, `auth`) from the browser's subscription
  - `vapid`: the push key's public half, and 14 signed tokens (ES256 JWTs, RFC 8292) for the endpoint's origin, each with its `exp` 24 hours after the last, the first at most 24 hours ahead. The Lighthouse sends the one whose `exp` is next within 24 hours. It never holds the private key
  - `tags`: the same tags a wait takes, for every UTC day from yesterday to 14 days ahead, as the first 12 characters each (the 60-bit print a wait keeps). At most 512. Past that, its own and its invites' tags go first, then the friends it heard from most recently, as a wait does
  - `seconds`: at most 14 days (1,209,600)
  - `drop`: the SHA-256 of a random value, as a put's drops are
- **Answers.** One `pushed { until }`, signed like every reply. A Lighthouse from before, or one with push off, calls it `malformed`, and it isn't asked again for an hour.
- **`push-drop { drop value }`** removes the subscription, and whoever holds the value is the only one who can.
- **Where.** At up to two Lighthouses on the device's own list that take it, never at one a friend or a link named. Two give a push one down Lighthouse doesn't stop. A put goes to every Lighthouse on the list, so each puts the push through its own registration, and a device can get both. Both carry the same bell, and the worker shows them as one.
- **When.** After a look that read its Lighthouse to the end, with push on and relay-only off, and again when under half the 14 days remain. A device that stays closed 14 days stops getting pushes, and finds its mail when opened.
- **An open Pigeon may be pushed too.** A Lighthouse can't tell which connection belongs to a subscription, since a wait is sent again on every new connection. So a device with Pigeon on screen can get a push. The worker shows it without sound when one of Pigeon's windows is visible (still shown, as the platforms require), and closes notifications for a chat when it is opened.
- **Stored.** In the Lighthouse's SQLite: the endpoint, its `p256dh` and `auth`, the 14 tokens, the drop hash, the expiry and the tag prints. This amends "a connection's tag set is never written down" in 0055 and docs/lighthouse.md's "no names, identities, device keys, or IP addresses are written to SQLite", and the reason a record is needed. A leaked store lets someone push to those endpoints until each device's last token ends, and the device unsubscribes after five junk pushes. Nothing else about a device is kept.

### The put and the bell

- **A put may carry `bell`**, at most 3 KB, outside the blob and its id. A put without one pushes nothing.
- **A bell is a `mail:bell` letter,** signed by the sending device and sealed with HPKE to the recipient's devices like any mail ([0050](0050-mail-sealed-with-hpke.md)). Its body is `{ kind, space, id }`: `kind` is `letter` or `invite`, `space` the chat or group id (none for an invite). It names no text, count or time. It's dated and given an id as every letter is, with `to` the recipient's identity, and is put in the request, never stored by the Lighthouse beyond sending.
- **Which puts carry one:** a `letter` to a friend or a group member, and an `invite` request. No receipt, `self`, `sync`, `rekey`, `farewell` or answer does. One per recipient's blob, sealed to that blob's devices, at most 8 of them: a bell holds a wrap for each of the first 8 devices on the list that open HPKE (a bell is only ever HPKE), which with the signed letter and its commitment is under 3 KB (2,798 bytes at most, measured in #310). A device past the 8th gets no named notice (its bell doesn't open, and after five it turns notifications off). A blob still holds up to 64 wraps.
- **Only a put sealed to every device carries one** (#310). A letter put again only for the devices still waiting on its receipt carries no bell: the Lighthouse pushes every device registered under the tag, and those that already receipted would get a bell they can't open, which counts as junk. The waiting devices got the first put's bell.
- **A bell's body `id` is the id of the letter or request it rings for**, and the bell's own letter id is random. A letter put again carries a new bell with the same body `id`.
- **HPKE even after 0.10.0.** A bell never carries Olm: a worker can't hold ratchet state, and a bell holds no message, so there is nothing for forward secrecy to protect. [0066](0066-letters-and-groups-through-per-device-sessions.md) already keeps non-message mail on HPKE.
- **What the Lighthouse does.** On a put that stores a new blob (a retry stores nothing and pushes nothing):
  - finds the subscriptions whose tag prints match
  - sends each an RFC 8291 push with the bell, padded so the body is exactly 4,096 octets, the most a push service must take, which leaves 3,993 for the bell and its padding ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)), so size says nothing, authorised by the next of its 14 VAPID tokens, with `TTL: 86400`, `Urgency: high`, `Topic: pigeon-mail`
  - at most one push per subscription per 15 seconds, a later bell replacing an earlier one that waits
  - a put's reply never depends on any of this, and goes first, as with waits
- **What the push service sees,** and may keep: the endpoint (so the device, and through it the account or Apple ID the platform ties it to), the sending Lighthouse's address, the time, the fixed size, and the constant TTL, Urgency and Topic. Not the bell, a name, a chat or a count.
- **The Lighthouse's endpoint use.** It sends only to an `https` endpoint on a public host ([protocol.md](../protocol.md#lighthouses-you-didnt-choose)) whose domain is on its list of push services (default: `*.push.apple.com`, `fcm.googleapis.com`, `*.google.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`; `*.google.com` added by #308, since desktop Chrome subscribes at `jmt17.google.com`). No redirects. Otherwise a registration is `malformed`, so a client can't aim a Lighthouse at an address on its own network.

### What the worker does

- **On a push** it checks, in order, before showing a name:
  1. `commit` holds under `mail:bell` and no other kind, before anything inside is opened, so a `letter` blob relayed as a push opens nothing.
  2. The bell opens with this device's sealing key.
  3. Its signature holds for the device it names, and `to` is this device's identity.
  4. For a `letter`, `space` is in its table and the signing device is on that space's list in it. Then it shows the space's name: "You have a letter from Toms", or for a group "New letter in Book Club". The name is the table's own, never taken from the bell.
- **What shows when a check after the third fails.** Plain text, no name, never counted as junk:
  - an `invite`: "Someone asked to be friends". The asker is no one in the table, and a link of yours lets up to 25 people ask
  - a `letter` whose space or signer isn't in the table: a friend or member added, or a phone linked, since the page last wrote it
  - a correctly signed bell dated more than two days off (a push can be held a day, see below)
  - Show Names off in Settings
    Plain text is "Pigeon: new mail". It never shows what was written, never opens a letter and never touches Olm state.
- **Always something.** iPhone revokes a subscription that shows nothing, and Chrome shows its own text, so every push shows a notification. The notification's `tag` is the space or sender id, so a repeat replaces it.
- **Junk** is a push that fails check 1, 2 or 3: it doesn't open, its commitment names another kind, its signature is bad, or `to` is someone else's. This is a bell Toms signed to Mika and Mika sealed again to Ren, or a blob that isn't a bell. A correctly signed bell whose body isn't exactly `{ kind, space, id }` for a letter or `{ kind, id }` for an invite, or whose `date` isn't the UTC date of its `at`, is junk too: no honest Pigeon makes one (#310). It shows "Pigeon: new mail". Five junk in a day and the worker unsubscribes, shows "Pigeon turned notifications off, open it to turn them on", and the next time Pigeon opens it makes a new subscription and key. A bell that repeats one already shown is a retry, not junk: a repeat is one from the same signing device with the same body `id`, and it replaces the notification it showed (#310).
- **Opening a notification** opens Pigeon, which does its look.

### Keeping a Lighthouse from pushing without end

| What a Lighthouse could do                          | What stops it                                                                                                                                                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push after the registration's end                   | An honest one drops it at 14 days, on `push-drop`, on a 404 or 410 from the push service, and after 5 failed pushes in a row. A dishonest one has no token past the last, and the push service refuses it |
| Push junk                                           | Every push must open as a bell signed to this device. Five that don't, in a day, and the device unsubscribes: the old endpoint is gone at every Lighthouse at once                                        |
| Keep a copy and push for 14 days after you leave it | Taking a Lighthouse off the list, or opening Pigeon after 14 days, makes a new subscription and key, registered only at the list as it stands. The old endpoint answers 410, and its tokens end           |
| Push a real bell again and again                    | The worker shows the same notification, replaced, so it stacks nothing. The 15-second spacing and a cap of 500 a day per subscription at an honest one bound the rest                                     |
| Learn who wrote                                     | It can't open a bell                                                                                                                                                                                      |

- **The cost left.** A hostile Lighthouse can make a closed device show up to five junk notifications, then turn notifications off until it is opened. Mail still arrives. That's the hostile-Lighthouse class of [0064](0064-threat-model-for-friends-and-small-groups.md) (a Lighthouse can withhold), and "use Lighthouses you trust" applies.
- **Limits at a Lighthouse,** in `limits.ts` beside the others: subscriptions per address range and per /48, tags per subscription (512), tags in all subscriptions together, pushes per subscription per day (500). Past one, a registration gets `limit`.

### What each party learns

| Party                                 | Learns beyond today                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The browser's push service            | When a device of yours gets a letter or an invite, and how often, against an account the platform knows. When several friends' devices are pushed within seconds, that they get mail together, which is how a group looks. Never what, from whom or in which chat. It already knows the browser's own traffic |
| A Lighthouse you registered at        | A stable id for the device, its 14 days of tags tied together and written down, and which push service it uses, so Apple, Google or Mozilla. Before, tags were tied only while a connection stood. It can't read a bell                                                                                       |
| A tag holder (friend, removed device) | They can ring your phone, as they can buzz it. A bell they sign says it is from them                                                                                                                                                                                                                          |
| Someone who sees your phone           | The names the notification shows on the lock screen, and the OS's history of them                                                                                                                                                                                                                             |
| A stranger                            | Nothing. A tag can't be found without the secret, an endpoint isn't learned from a put, and a forged bell fails the signature                                                                                                                                                                                 |

- **Under 0064.** Nothing here reads a message, a key or a secret, or lets someone speak as you. A push is a cue, and mail never depends on it. What the push service learns is class 2, metadata of when you get mail, plus the existing exclusion of whoever "sees enough of the internet". It is a new party with account-level identity, so the privacy page and the threat model name it, and the opt-in dialog says it.
- **Timing is not hidden.** Delaying or batching pushes would blur one group fan-out, and a push service watching a week still lines it up. Pushes are spaced 15 seconds and no more.

### What push needs from the shared-spaces record

Membership and room design are that record's to decide (#299). This one needs three things from it, and accepts a fourth behaviour:

1. **Tags computable ahead.** Every tag a letter for a device can arrive under is a function of a secret the device holds and a UTC date, for at least 14 days, with no state that only a running Pigeon gets. Per-member tags between members who aren't friends have to meet this.
2. **One blob per recipient, with that member's bell.** [0066](0066-letters-and-groups-through-per-device-sessions.md)'s shape already has it. A bell is sealed to the same devices as its blob.
3. **An id the worker can name.** Each space has an id and a shown name the page can put in the worker's table, and a member's devices are on the list the table holds.

- **Accepted, not needed: changes the device hears of late.** A member added or a secret replaced while the phone is closed leaves its registered tags stale until it next opens. That is accepted: the look finds the mail, and the registration is renewed then.

### Checks the build must make

Each is tried on a real iPhone (Home Screen app), an Android phone with Chrome, and a desktop, before push ships. A failure sends this record back for amendment: nothing is worked around in code first.

| Check                                                                                                                                                              | If it fails                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Each push service (Apple, Google, Mozilla, and Microsoft for Edge) accepts a VAPID token signed up to 13 days before it is used, with the `exp` and `sub` it needs | Option 3 or another way of keeping the end of a registration is reconsidered, with the maintainer's approval for any key that leaves the device |
| Which push host Chrome subscriptions use, so the Lighthouse's allowlist names it                                                                                   | The allowlist is corrected before registration is offered on Chrome                                                                             |
| Whether a push arrives with the whole desktop browser quit, for Chrome, Edge and Firefox                                                                           | The record says which desktops get it. Phones are unaffected                                                                                    |
| The worker's checks, notification `tag` replacement, and revocation behaviour on iPhone: a bell that opens, a junk push, a repeat                                  | The worker's rules are changed here before they are built                                                                                       |
| The RFC 8291 payload the Lighthouse builds, against the RFC's test vector and the three services                                                                   | Not shipped until it passes                                                                                                                     |

#### Results from #308 (2026-11-28)

The Lighthouse-side checks, with a throwaway page and sender that weren't merged. Tokens carry no `iat`, so a token signed 13 days ahead is indistinguishable from one signed at use with the same `exp`. The check is what each service takes for `exp`, `sub` and the body.

| Check                                                     | Google: desktop Chromium 155, headless                                                                                    | Mozilla: autopush, Firefox headless                        | Apple, Microsoft (Edge) |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------- |
| Push host                                                 | `jmt17.google.com/fcm/send/…`, three subscriptions out of three. The same push through `fcm.googleapis.com` was taken too | `updates.push.services.mozilla.com`                        | Deferred to #312        |
| Token `exp` 5 minutes, 23 h 50 min and exactly 24 h ahead | Taken (201) and delivered                                                                                                 | Taken (201) and delivered                                  | Deferred to #312        |
| An `iat` of 13 days ago                                   | Taken and delivered                                                                                                       | Taken and delivered                                        | Deferred to #312        |
| `sub` as `https:` and as `mailto:`                        | Both taken                                                                                                                | Both taken                                                 | Deferred to #312        |
| `exp` more than 24 h ahead                                | Refused (403)                                                                                                             | Refused (401)                                              | Deferred to #312        |
| `exp` passed                                              | Refused (403) a minute after                                                                                              | Taken a minute after, refused (401) from two minutes after | Deferred to #312        |
| Another push key                                          | Refused (403)                                                                                                             | Refused (401)                                              | Deferred to #312        |
| RFC 8291 body padded to 4,096 octets                      | Delivered, and opened by the service worker                                                                               | Delivered, and opened by the service worker                | Deferred to #312        |

- The RFC 8291 payload matches appendix A byte for byte (`apps/lighthouse/src/platform/web-push.test.ts`).
- The allowlist didn't name Chrome's host. `*.google.com` is added above.
- Apple (iPhone Home Screen app) and Microsoft (Edge) need the maintainer's devices, and run with #312's on-device checks. A refusal there still sends this record back for amendment.

### As built (#312)

Three readings of the Registration rules above, approved by the maintainer:

| Rule                                        | As built                                                                                                                                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tags`: "its own and its invites' go first" | A registration omits the device's own `self` tags, which never ring (no `self` put carries a bell). The 512 prints go to invites first, then friends and spaces                                                            |
| Push only with relay-only off               | Turning relay-only on turns push off at once: the browser unsubscribes and the device drops its registrations, rather than letting them run out. A Lighthouse still holding one gets 410 on its next push and drops it too |
| Renewed under half the 14 days              | Renewed when under 7 days remain, and also when the sources that ring change (a friend, space or invite link added or removed, a secret replaced)                                                                          |

- **Real-device checks are deferred to #314 (the 0.9.0 release gate).** The iPhone Home Screen app, Android Chrome and a quit desktop browser run there, so 1:1 and group push are checked together. `scripts/push-device-check.mjs` serves the build and runs a Lighthouse for that session. A failure still sends this record back for amendment.

### As built (#314)

Group letters ring as the Decision says. What the build added, none of it on the wire:

| Rule                                      | As built                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The table's space: id, name, devices      | A group's entry adds `writers`, the member each of its devices writes as, and `BellSpace` and the `name` verdict carry it (optional, so a friend's entry is unchanged). The notice names the group, not who wrote: "New letter in Book Club". `Ring` is unchanged                                                                                                                                                 |
| "The devices on that space's list"        | For a group: the devices active on each other live member's newest log, each its first claimant's by 0067's #309 rules. A device taken off a list, or one a later member claims too, rings as no one else                                                                                                                                                                                                         |
| Tags of each member's sealing `gen`       | Each live, open group's `gen`s this device fetches: its member's sealing `gen` and up (this device counted at its newest), and an older one until 30 days after its successor. Every group's newest and sealing `gen` first, then every group's floor `gen`, then the rest newest first in turn, so the 512-print cap drops older `gen`s before any group's current one. A closed or `waiting` group doesn't ring |
| Renewed when the sources that ring change | Worked out at registration, so a group taken by the same look counts. A group's change between looks (a join, leave, close, `rekey`, member or device list) registers at once, at the Lighthouses the last look read to the end, its tags signed only when the digest moved                                                                                                                                       |
| Opening a notification opens Pigeon       | At the chat it was for: the worker posts it to an open Pigeon, or opens `/?open=<chat>`                                                                                                                                                                                                                                                                                                                           |

- **Real-device checks** (`scripts/push-device-check.mjs`, iPhone Home Screen app, Android Chrome, a quit desktop browser) for 1:1 and group push run at the 0.9.0 release check. A failure still sends this record back for amendment.

### Keys and libraries

- **No new dependency.**
  - The Lighthouse builds the RFC 8291 payload (ECDH P-256, HKDF-SHA256, AES-128-GCM, content coding `aes128gcm`) from `node:crypto`, behind the platform interface `packages/lighthouse` already uses, and checks it against RFC 8291's test vector (appendix A). It signs nothing and holds no private key.
  - The page signs the 14 VAPID tokens with WebCrypto ECDSA P-256, whose raw signature is the form a JWT carries.
  - The worker opens HPKE with `@hpke/core`, already a dependency, and verifies Ed25519 with WebCrypto.
  - The browser does RFC 8291's decrypt.
  - The `web-push` package was ruled out (below).
- **Approved by the maintainer** (crypto boundary, per AGENTS.md):
  - `mail:bell`, a new letter kind in the non-message mail 0050 and 0066 keep on HPKE
  - the Lighthouse encrypting push payloads, a standard construction (RFC 8291) on `node:crypto`'s primitives
  - a non-extractable P-256 push key signing tokens ahead of their use

### What changes

| Where               | Change                                                                                                                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lighthouse protocol | `push-add`, `push-drop`, `pushed`, and `bell` on `put`. A new table in the store: subscriptions, their tokens and their tag prints. An allowlist of push services in the config                                                                           |
| Web app             | A service worker (none today), a `worker-src 'self'` in the CSP of [0040](0040-a-content-security-policy-from-headers.md), the manifest's existing Home Screen install, the Settings switch and its dialog                                                |
| Docs                | `docs/lighthouse.md` (what a Lighthouse stores and sees, and its "no device keys are written to SQLite" line), `docs/protocol.md`, `docs/threat-model.md` (a Push services section and the table row for `mail:bell`) change with the code, as 0055's did |
| Not changed         | Letters, tags, waits, the look, receipts, and the groups' wire format                                                                                                                                                                                     |

## Consequences

- **A closed phone says who wrote**, on iPhone (installed), Android and desktop Safari, and perhaps other desktops, which meets the 0.9.0 test once the build passes on real devices.
- **New to the Lighthouse's store:** the first per-device state it keeps. Taking it away loses only notifications.
- **New party:** the platform's push service learns when mail comes and how often against an account. The opt-in says so. A device that never turns it on is unchanged.
- **Always-on code in the browser:** a service worker that runs when a push arrives with Pigeon closed. It holds no secret beyond what a page holds, and can't open mail. Whoever serves Pigeon's code stays out of scope ([threat-model.md](../threat-model.md#out-of-scope)).
- **Cost to a Lighthouse:** one small wrap on each put (up to about 36 for a group letter), an outbound HTTPS request per push, and a table of subscriptions, all under limits.
- **Notifications go quiet after 14 days closed, and for friends added since.** Mail does not.
- **A friend or a hostile Lighthouse can spend five notifications and turn them off.** Mail still arrives.
- **More than 8 active devices** get named notifications on the first 8 only.

Ruled out:

- **A: nothing while closed.** It doesn't meet the roadmap's phone test. It stays the setting when push is off.
- **B: no payload.** It tells nothing a lock screen can use, and carries nearly the same exposure. The bell costs a small wrap.
- **A payload with the message text.** A worker would have to open letters and hold Olm state, which a page rewrites too.
- **Declarative Web Push** (iOS 18.4). It can't open a sealed bell, so a notification would say nothing.
- **A maintainer's VAPID key on the official Lighthouses, a private key handed to Lighthouses, or a push relay.** They make push need the maintainer, or add a server that sees everyone's mail times.
- **A "doorbell" tag every sender rings,** or subscriptions by tag prefix. [0055](0055-waiting-for-mail-at-a-lighthouse.md) ruled these out, for the same reasons.
- **Subscriptions in memory only.** A Lighthouse restart would make every closed phone deaf until opened.
- **The sender pushing, from its own browser.** It would hand every friend a send capability, put the sender's address in front of the push service, and depend on those services answering a page's request, which the CSP doesn't allow.
- **The `web-push` package.** The Lighthouse does without it, and it brings an HTTP client that follows redirects.
- **Random delay on pushes** to hide a group fan-out. Statistics over a week undo it.
- **Push registered at every Lighthouse on the list.** Two give redundancy; more only add parties that know the device.
