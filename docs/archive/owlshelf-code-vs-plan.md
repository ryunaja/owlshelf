# owlshelf — code vs plan: every divergence, and why

**Audience:** the next agent (or human) who reads `owlshelf-sync-plan.md` and then
opens the code, and finds they do not match.

**Status as of this writing (2026-12-14):** steps 1–4 complete (media/blobs included,
UI wiring included), step 5 (sync engine) complete, step 6 (pairing/roster v2) complete,
step 7 = 7a (export/load/restore) and 7b (compaction/serving/GC) built, 7c split into a
mailbox half and a money half (§5.15) and not started. "Complete" here means the code path
and its local suite; gates C/D/G are still open in the world, as §13 says they will be. `npm run harness` = 577 checks green,
`pytest` = 285 green, `tsc`/`eslint`/`vite build` clean. **Backend relay (2026-11-24):** `backend/pytest` = 183 passed,
6 strict-xfail gaps pinned — the full write-up and fix plan is `backend/RELAY-GAPS.md`
(G1–G7; summarized in §5.8 and §7.6–§7.7 below).

**The engine is now reachable from a browser.** `src/dev/SyncPanel.tsx` (opened
with `?sync=1`) constructs `SyncEngine`, persists `relayUrl`, and exposes
catch-up / audit / suspend / resume / blob-request as buttons with a live
envelope log. It also carries a **dev-only room export/import** so two origins
can share a `roomKey` and test op convergence before step 6 exists. Runbook:
`frontend/owlshelf/src/dev/README.md`. The export/import is not §6.7 pairing —
no roster anchor, no signatures, no revocation — and should be deleted when
step 6 lands.

---

## 0. The rule

The plan is normative. The code is an implementation of it. When they disagree,
**one of them is wrong**, and this file exists so you can tell which without
re-deriving it.

Three cases, three responses:

| Case | Response |
|---|---|
| The plan is silent and the code had to invent something | Add it to the plan (§15.4 for wire, §9 for relay knobs). The code is the source of truth for *what*, the plan must become the source of truth for *why*. |
| The plan's number cannot be literal | Record the derivation here, and put the derivation in the plan too. Never leave a constant whose value contradicts a sentence in the plan. |
| The plan requires something the code does not do | It is a **gap**, not a divergence. It belongs in §5 below with the step that owns it. Do not "fix" it by editing the plan to match the code. |

**Do not close a divergence by changing only the code.** A future agent reading
the plan will rebuild the old behaviour. Every entry below is either already
reflected in the plan or is explicitly marked as a gap.

---

## 1. Wire additions — §15.4 is incomplete

§15.4 defines the envelope and the sealed bodies. The implementation needed
fields it does not list. All of these are **inside the AEAD body**, so they are
not visible to the relay and do not change its shape check.

### 1.1 `deviceId` on five message types

§15.4's bodies carry cursors keyed by deviceId, but the *sender's own* deviceId
is absent. The relay's presence frame carries only `connectionId`s. That breaks
two things:

- **The ack rule (§6.6).** An entry flips to `acked` when every reachable
  member's cursor covers its `authorSeq`. A `catchup-reply` end marker carries
  `responderCursors` — but without knowing *which device* is responding, the
  receiver cannot attribute them. It would have to guess from the connectionId,
  which the relay does not map to a device.
- **Blob attribution.** `blob-request` must be answerable by any member holding
  the hash; the answer must be attributable so the requester can move to the
  next member on `{seq: -1}`.

Added to: `catchup-request`, `catchup-reply` end marker, `audit`,
`blob-request`, `file-chunk`.

**Cost:** ~36 bytes per message. **Benefit:** the ack rule becomes computable
without a relay-side identity map, which would have made the relay stateful and
violated §10's stateless contract.

### 1.2 `contentType` on every `file-chunk`

§15.4 says `{seq, bytes, totalBytes, totalChunks}`. The receiver must store the
blob with a MIME type, and the type is not derivable from the bytes.

It is on **every** chunk, not just `seq: 0`, deliberately: a mid-stream change
is then detectable and rejectable, rather than silently producing a file whose
declared type disagrees with its content.

### 1.3 `control` body `{type: "catchup-started", requestId}`

§6.6 says the elected responder is the lowest connectionId advertising a
covering high-water mark, and "every other member suppresses for
`RESPONDER_SUPPRESS` (500 ms) and answers only if the elected one never starts".

**"Never starts" is unobservable without an announcement.** A suppressed member
cannot distinguish "the elected one is slow" from "the elected one is dead" from
"the elected one never received the request". So the elected responder
broadcasts `catchup-started` before its first chunk, and suppression is released
on receipt.

This is a new `control` body. §15.4 lists `control` as a kind but never
enumerates its bodies.

---

## 2. Derived constants — the plan's numbers cannot be literal

### 2.1 `CHUNK_BYTES = 293_888`

The plan says two things that collide:

- §6.6: `file-chunk` at "≤512 KB per chunk".
- §9: `frame_cap = 512 * 1024` (enforced by uvicorn `--ws-max-size`).

A 512 KB chunk does not fit in a 512 KB frame, because the bytes are
**base64-encoded twice**: once into the `bytes` field, then again when the whole
sealed body is serialized into the envelope. Base64 is 4/3 expansion, so:

```
512 KB chunk → 683 KB field → 910 KB frame   (measured: 697,494 bytes at
                                              single expansion, against a
                                              524,288 cap)
```

The derivation in `src/lib/blob.ts`:

```ts
FRAME_CAP   = 512 * 1024
CHUNK_BYTES = Math.floor(FRAME_CAP * 9 / 16) - 1024   // = 293,888
```

`9/16` is `(3/4)²` — the inverse of double base64 expansion. The `- 1024` is
headroom for the envelope, the JSON keys, and the AEAD tag.

**If you change `FRAME_CAP`, `CHUNK_BYTES` follows.** Do not hardcode either.

### 2.2 The other blob constants

| Constant | Value | Why this value |
|---|---|---|
| `MAX_CHUNKS` | 16 | `MAX_BLOB_BYTES / CHUNK_BYTES` rounded up, with slack. Bounds the receiver's reassembly buffer before any hash check. |
| `MAX_BLOB_BYTES` | 4 MB | §8.1's media cap. A phone photo after the client's downscale. |
| `BLOB_TIMEOUT` | 30 s | §15.4's "bounded wait" for `{seq: -1}`. Matches the plan's stated 30 s. |
| `NEGATIVE_SEQ` | `-1` | §15.4 verbatim. |

### 2.3 `MAX_PAYLOAD_BYTES = 64 KB`

§15.4 gives the relay a 512 KB transport bound. That is a *frame* bound, not a
*data* bound — a 512 KB payload would be accepted by the relay and then
quarantined by every peer. 64 KB is the client-side data bound (spec-gaps G3).

### 2.4 `conns_per_ip = 12`, not §9 step 3's literal 3

§9 step 3: "More than 3 sockets from one IP is churn or abuse; refuse." The
sentence reads "one IP ≈ one device". The client makes it:

```
sockets from one public IP = devices behind that NAT × profiles each
```

because a socket is a **room membership**: `SyncEngine` is per room, and
`syncRuntime` sends `room-add` for every `room:` row, so a device with two
profiles opens two sockets. Two devices behind one router — the ordinary
household the product targets — is therefore four sockets from one IP, and the
literal 3 refused the second device outright. Measured symptom: two browsers
(Firefox + Chromium), two profiles each, one 1013 on the fourth connect, with
no diagnostic beyond the close code.

12 covers 3 devices × 4 profiles, and one developer machine running two
browsers with two profiles each.

**Why this is not a loosening of §10.1.** The per-IP cap is a *churn* bound, not
a throughput bound. What actually limits one IP is unchanged and cannot be
scaled by opening more sockets: the per-connection byte bucket (2 MB/s, 5 MB
burst), the per-room egress burst (20 MB), the global egress governor
(~100 Mbps), the per-IP churn threshold with temp-bans, and `room_cap = 10`.
Raising the socket count from 3 to 12 moves the ceiling from "one laptop" to
"one household" without moving the bandwidth ceiling at all.

Pinned by `tests/test_admission.py::TestPerIpCap::test_a_household_with_two_shelves_each_is_admitted`
(four sockets, four rooms, one IP, all admitted) and by
`TestShippedExample::test_the_example_matches_the_defaults_it_claims`, which
fails if `relay.example.toml` and the dataclass disagree.

**Fixed on 2026-11-25 — rooms now multiplex (§7.13).** A device opens ONE socket
per relay URL and joins every shelf on it, so the count the relay sees is
"devices", not "devices × profiles". `conns_per_ip = 12` now covers 12 devices
behind one NAT instead of 1.5, and the CGNAT case (many households behind one
public address) stops being a reason to tune the number at all.

What remains is a smaller version of the same question:

1. **Dial on demand.** `room-add` only for the active profile's room, plus any
   room with pending outbox entries (and a grace period after the last send, or
   every edit becomes a reconnect the churn throttle counts). This is §7.2's
   "catches up on open" applied to a desktop with many shelves. Trade-off: a
   background profile receives nothing until it is opened, so delivery latency
   becomes "next time you look at that shelf". Not done — with one socket per
   device the pressure that motivated it is gone.

---

## 3. Mechanism deviations — same intent, different machinery

### 3.1 `responderLadder` replaces the single suppression window

**Plan (§6.6):** every non-elected member suppresses for `RESPONDER_SUPPRESS`
(500 ms), then answers if the elected one never started.

**Code (`src/lib/catchup.ts`):** suppression is a ladder — member at rank *n*
waits `n × RESPONDER_SUPPRESS` before answering.

**Why:** with one flat window, if the elected responder is dead, *every*
suppressed member answers simultaneously at t=500 ms. That is the 9-responder
fan-out the plan was written to prevent, just delayed by half a second. The
ladder makes the fallback ordered: rank 1 answers at 500 ms, rank 2 at 1000 ms,
and so on, so the first live member wins and the rest never fire.

`electResponder` delegates to `responderLadder` so there is one implementation.

### 3.2 `lowestOther()` fallback when no member is known to cover

**Plan (§6.6):** elect the lowest connectionId *among those advertising a
high-water mark covering the request*.

**Code (`src/lib/sync.ts`):** if no member is known to cover, fall back to the
lowest other connectionId.

**Why:** high-water marks only arrive with the audit, which runs every 5
minutes. On a fresh connection, *nobody* is known to cover, so a literal
election has no candidates and the catch-up deadlocks — the requester waits
forever for a reply that no one was elected to send. The fallback asks the
lowest peer, which may answer "complete" with nothing; the requester then
retries after the audit populates the marks.

### 3.3 The audit runs on its own timer, not piggybacked on the ping

**Plan (§6.6, §9):** "the consistency audit PIGGYBACKS on [the heartbeat]".

**Code (`src/lib/sync.ts`):** a separate 5-minute timer (`AUDIT_INTERVAL`).

**Why:** the client never sends `ping` — it only answers `pong` (see 3.4). There
is no outbound heartbeat to piggyback on. A separate timer is the only place the
audit can live without inventing a client-side ping the plan does not want.

### 3.4 The client answers `pong` but never sends `ping`

**Plan (§9):** the heartbeat is an app-level `{type: "ping"}` / `{type: "pong"}`
pair at 30 s, 2 missed pongs → drop.

**Code:** the relay sends `ping`; the client replies `pong`. The client has no
ping timer.

**Why:** the relay is the side that needs liveness (it owns the connection
table and the reap sweep). A client-side ping would double the traffic for no
information the relay does not already have from its own timer.

### 3.5 `serveCatchup` reads via the `roomId` index, not the compound index

**Plan (§6.6 step 2):** "the missing range is read via the unique author index".

**Code (`src/lib/catchup.ts`):** reads all ops for the room via the `roomId`
index, then groups by author in memory.

**Why:** the compound index is `[roomId+deviceId+authorSeq]`. Serving a
multi-author range means one index scan per author, and the number of authors is
not known until the cursors are read. One room scan plus an in-memory group is
fewer round trips for the room sizes §8.4 models. **This is a performance
choice, not a correctness one** — if Gate G measures catch-up as a bottleneck,
switch to per-author scans.

### 3.6 `auditDigest` length-prefixes every string

**Plan (§15.1):** canonical encoding for anything that hashes or signs.

**Code (`src/lib/canonical.ts`):** every string is prefixed with its byte
length.

**Why:** the first version used `0x00` delimiters. That is not injective — a
field containing `0x00` produces the same digest as two shorter fields. Length
prefixing is injective by construction. `tools/audit/vectors.py` is an
independent Python implementation that must produce identical output; three
known-answer tests in `harness/suites/canonical.test.mjs` pin it.

### 3.7 `Room` gained `peerCursors` and `lastSeen`

**Plan (§6.6):** the ack rule needs "a last-seen timestamp per member" and each
member's cursor.

**Code (`src/lib/stores.ts`):** `Room.peerCursors?: Record<string, number>` and
`Room.lastSeen?: Record<string, number>`.

**Why:** the plan describes the data but never says where it lives. It cannot
live in `meta` (it is per-room), and a separate store would need its own
migration. Optional fields on `Room` need no schema version bump.

### 3.8 The outbox drain is a timer, not a commit event

**Plan (§6.6, Gate C):** "offline ops transfer BOTH directions after restart
with no memory queue". The plan describes the outbox and the derived-ack rule
but never says what *triggers* a drain.

**Code (`src/lib/sync.ts`):** `DRAIN_INTERVAL = 5_000`, plus an immediate drain
on every presence change.

**Why a timer:** the outbox is written by `executeCommand`, which lives in the
tab. The engine never sees a commit, so there is no event to hook. A timer is
the only trigger that catches an op minted after presence settled.

**Why 5s and not 1s:** an entry stays pending until a peer's cursor covers it,
and `drainPlan` treats `attempts` as diagnostic rather than a gate — so every
tick re-sends whatever is still unacked. That is the intended "re-send until
adopted" behaviour, but it means the interval is also the re-send rate for an
offline peer.

**This was a real bug, not just a design choice:** `drainOutbox` had **no
caller anywhere in `src/`** — only a harness test. The engine pulled history
through catch-up and never sent its own ops, so two devices sharing a room key
still never converged and the outbox just grew. If you refactor this, keep a
test that asserts presence *pushes*.

### 3.9 `FileRow` gained `createdAt`

**Plan (§8.2):** retention and GC need an age per file.

**Code (`src/lib/stores.ts`):** `FileRow.createdAt: number`.

**Why:** without it, GC cannot distinguish a file uploaded yesterday from one
uploaded last year. This touched three `files.put` sites (`hooks.ts` ×2,
`migrate.ts` ×1) — all now write it.

### 3.10 `currentRoom()` — the room is re-read before it is advertised

**Plan (§6.6):** catch-up replies and audits carry the sender's cursors, and the
ack rule terminates on them.

**Code (`src/lib/sync.ts`):** `this.room` is loaded once in `connect()`.
`currentRoom()` re-reads it, and the four paths that ADVERTISE our position
(`requestCatchup`, `handleCatchupRequest`, `serveRequest`, `sendAudit`,
`handleAudit`) call it first.

**Why:** a cached room advertises the counters it had at connect time. The
counters only move forward, so the effect is a permanent UNDERSTATEMENT of what
we have adopted — and the peer's outbox reads that as "not adopted yet", so its
entries stay `pending` forever on a long-lived connection. Found by
`twoDevice.test.mjs` ("a device advertises its CURRENT cursors"), which fails
without the refresh. Not a plan divergence: the plan never says to cache.

### 3.11 `admitPeerToRoster` — the roster completes itself on authenticated contact

**Plan (§6.7):** the roster is a SIGNED artifact. The owner mints epoch 1, a
joiner verifies it against a pinned anchor, and revocation is a new epoch. A
device never writes itself into the roster.

**Code (`src/lib/outbox.ts`):** `recordPeerCursors` and `touchPeer` add an
unknown device to `room.roster` as a `member` when a sealed body names it.

**Why:** the dev export/import writes the joiner into ITS OWN roster and cannot
reach back to the owner's, so the owner's roster still lists only itself. The
ack rule then finds nobody to wait for and acks every op the moment it is
created — **the owner never announces anything while the joiner pushes fine.**
That asymmetry is what "the device never announces the new change" looks like.

The alternative was to union `lastSeen` into `decideAck`'s member set, and that
is wrong: it makes a REVOKED device keep blocking forever, which is the one
thing the roster exists to prevent. Completing the roster fixes the cause
instead of weakening the rule.

**This must be deleted when step 6 lands.** A device that can write itself into
the roster defeats revocation entirely. It is tolerable today only because
there is no revocation yet, and because a device that can seal a body already
holds the room key and can read and write everything anyway.

**Owning step:** 6 (delete it), 5 (it is what makes the dev two-device test
work at all).

---

### 3.12 The dev panel rebinds its one engine when the room selection changes

**Plan (§6.6):** a socket is ROOM-bound — `hello` names one `roomId`, and every
envelope is sealed with that room's key. §1's diagram has Rooms A/B/C on one
device, so a device with several profiles needs one connection per room it
wants live.

**Code (`src/dev/syncStore.ts`):** the store owns exactly ONE `SyncEngine`.
`selectRoom` now stops it and starts a new one when the selection moves to a
different room; `connect()` treats an engine on another room as "wrong
connection", not "already connected".

**Why:** `SyncEngine` takes `roomId` in its constructor and keeps it private, so
the store could not detect a mismatch. Before this, connecting on profile A and
then selecting profile B left the socket in room A while the panel displayed
B's counters — catch-up, audit, drain, and blob requests all acted on A. That
reads exactly as "the second profile does not sync", and it is a wiring bug,
not a protocol one.

**Not the plan's answer.** The plan's shape is one engine per room, all live at
once. The panel deliberately runs one at a time: two engines mean two sockets
and two outbox drains racing on the same rows, and the dev panel exists to
watch one room converge. Step 6's real UI should decide whether a device keeps
every room connected or only the visible one — the relay's 10-connection room
cap and §7.2's "phone catches up on open" both argue for the latter.

**Owning step:** 6 (replace the panel with real pairing UI).

---

### 3.13 `syncRuntime` — the app auto-connects, and `defaultRelayUrl` makes it possible

**Plan (§7.1):** "App open / worker restart → resume outbox, then catch up ALL
rooms"; "tab visible / window online / pageshow persisted → resync all rooms".
**Plan (§6.7):** `relayUrl` is per-room and written by pairing.

**Code:** `src/lib/syncRuntime.ts` owns one `SyncEngine` per room, starts them
on boot, watches `meta` so a profile created later needs no reload, and wires
the three resume events. `App.tsx` starts it in one effect. `SyncEngine` gained
`defaultRelayUrl`, dialled only when the room has no `relayUrl` of its own.

**Why the default exists:** pairing does not exist yet, so every room ships
`relayUrl: null` and `connect()` stays offline *by design* — the plan's "a room
nobody has paired with is not an error". That is correct and it also meant
auto-connect would have been a no-op on every real device. The default is the
one thing that makes the boot path reach the relay today; a room with its own
URL always wins, so step 6 overrides it without a code change. `VITE_RELAY_URL`
sets it for a deployment; the fallback is the dev relay.

**One engine per room, all rooms.** §7.1 says "ALL rooms", and a socket is
room-bound, so N rooms means N sockets. The dev panel deliberately runs one at
a time (§3.12) because it exists to watch a single room converge.

**Owning step:** 6 (pairing writes the real `relayUrl`; the default becomes a
fallback for a room that has never been paired).

---

### 3.14 `connect()` is single-flight, and a new attempt cancels the pending retry

**Plan (§6.6):** one socket per room, backoff reconnect.

**Code (`src/lib/sync.ts`):** `connect()` clears any pending `retryTimer` and
returns early while a dial is in flight (`connecting`); `openSocket()` re-checks
`stopped` after the room read.

**Why:** `resume()` dials when `socket === null`, and a backoff timer is often
pending at that moment — `backoffDelay` is full jitter, so the delay can be
0 ms. Two concurrent attempts orphaned the first socket: it kept receiving
frames, and its `onclose` later nulled `this.socket` out from under the live
one. The same shape appears on a StrictMode remount, where `stop()` lands while
`connect()` is still awaiting the room read and the dial then completes into a
stopped engine. Both were observed as a flaky "expected 2 sockets, got 3" in
`syncRuntime.test.mjs` before the fix; `sync.test.mjs` now pins both.

**Owning step:** 5 (it is the engine's own lifecycle).

---

## 4. Code has, plan does not describe

These are not gaps. They are things the plan should say and does not.

| Thing | Where | What the plan should say |
|---|---|---|
| `catchup-started` control body | §1.3 above | Enumerate `control` bodies in §15.4. |
| `deviceId` on five messages | §1.1 above | Add to the §15.4 bodies. |
| `contentType` on `file-chunk` | §1.2 above | Add to §15.4. |
| `responderLadder` | §3.1 above | Replace the flat 500 ms window in §6.6. |
| `lowestOther()` fallback | §3.2 above | Add the fresh-connection case to §6.6. |
| `peerCursors` / `lastSeen` on `Room` | §3.7 above | Say where the ack rule's data lives. |
| `FileRow.createdAt` | §3.8 above | Add to §8.2's retention model. |
| `blob-demand` (tab → engine) | `src/lib/blobDemand.ts` | §6.6's port protocol enumerates `cmd`, `cmd-ack`, `cmd-error`, `visibility`, `room-add`/`room-remove`, `sync-status` — and nothing that lets a tab ask for a blob. The plan says blobs are fetched by `blob-request` but never says who decides to send one. Add `blob-demand {roomId, hash}` to the port list, and `blob-arrived {roomId, hash}` back, so the worker move has a named message instead of an in-process registry. |
| partial moves (`amount`) | `src/lib/cmd.ts` `case "moveItem"` | The plan's `stock` is a per-row count and every move it describes is row-level, so "move 2 of the 5 copies on this row" has no spec. The code splits the row: the destination gets a NEW row with `amount`, the source keeps the remainder. It must not increment an existing destination row — the reducer is last-writer-wins per row, so two concurrent "move 2 to B" would both read the old count and both write the same new one, losing copies. §6.4 should say this, and §15.4 should carry `amount` on the `moveItem` command. |
| `tools/audit/vectors.py` | `tools/audit/` | A second implementation of §15.1 exists as a cross-check. Worth naming in §15.1. |
| `rejoinRoom` (re-pair adoption) | `src/lib/rooms.ts` | §6.7 says "re-pair with the owner" and "the owner renders one QR per surviving member", but names no operation. `joinRoom` cannot serve: every surviving member has data, and the join step refuses a room with data (N10). `rejoinRoom` is that operation — same-room, newer `keyGen`, owner PINNED (a member holding the key cannot mint it), epoch-1 anchor required to be unchanged, cursors and `authorSeq` kept. Add it to §6.7 step 4 as the named local action. |
| `pairing-*` port messages | `src/lib/worker/protocol.ts` | §6.6 enumerates the port protocol and has no message for pairing. Six were added (`pairing-mint`, `-join`, `-adopt`, `-revoke`, `-leave`, `pairing-rehome`) plus `room-info`, because every one of them is a WRITE (or needs `getDeviceId`). §6.7 says "UI half in tabs" and does not say how the tab asks; add them to the §6.6 list. |
| `uqr` as a runtime dependency | `package.json` (exact pin `0.1.3`) | §6.7's QR render is the only consumer. A QR encoder is not worth hand-rolling — a subtly wrong matrix renders a scannable-looking code that never decodes, which is worse than no code. Naming it in §14's dependency list is the honest record. |

---

## 5. Plan requires, code does not have — the gap list

> **Read `owlshelf-next-work.md` first.** It carries the runbook written at the end of the
> 2026-11-24 session and the 2026-11-25 status: the legacy migration was DROPPED in favour
> of a notice + JSON dump (shipped), and 7a's exporter and `load` path are shipped. This
> document is the ledger of what diverges; that file is the runbook for what is left.

**These are gaps, not divergences.** Each names the step that owns it. Do not
edit the plan to match the code.

### 5.-1 Step status — what can be marked done, and what blocks the rest

Read this before claiming a step is finished. "Code done" and "gate passed" are
different claims, and only the second one closes a step.

| Step | Code | Gate | Blocker |
|---|---|---|---|
| 1 — compatibility release | **done** | none required | — |
| 2 — Dexie adoption | **done** | **A re-read** | the v1→v2 migration is deleted; `inventoryDB` is disclosed, not migrated (§5.-2) |
| 3 — protocol core + harness | done | B covered | one clause has no test (§5.-2) |
| 4 — media, live UI, semantics | done | **E blocked** | revocation (step 6) and blob GC (step 7) — §5.0. `cmd:`/outbox GC **done** — §5.1 |
| 5 — relay + targeted catch-up | **done** | **G not passed** | WebKit, multi-tab, relay load — §5.4. Worker move **done** — §5.5. Relay G1–G3 — §5.8 |
| 6 — pairing, roster, rotation | **done** | D refusal half covered, adversarial half open on equipment | control ops in the log, the notice server — §5.6. Pairing UI **done** (2026-11-24) |
| 7 — export, compaction, mailbox | 7a **done**, 7b **done**, 7c not started | F partly; H | 7a is complete (§5.7) and 7b is complete (§5.13/§5.14). 7c is now two slices (§5.15): 7c-A (the mailbox, no money) is decidable and blocked only on a staging relay, 7c-B is gate H proper |

**Where the unrun clauses are written down.** Every gate clause that no local
run can decide — real engines, real workers, real networks, real time, load —
is a row in `owlshelf-gate-backlog.md` (`RW-*`), with the environment it needs,
the procedure, and pass criteria. That file is not a waiver list: it is the
schedule for the runs that turn "covered" into "passed". If a row there is open,
the gate in this table is not passed, whatever the local suites say.

**Steps 1 and 2 can be marked finished.** Step 1 has no gate, and every clause
is in the code: `db.on("blocked")` + `db.on("versionchange")` with the banner
(`db.ts:113-145`, `App.tsx` `DbBlockedBanner`), one manifest source
(`vite.config.ts` — there is no `public/manifest.json`), icons that actually
exist (`favicon.png` 1024×1024, `icons.svg`, `logo.png`), and manual SW
registration with `updateViaCache: "none"`, a one-shot reload on
`controllerchange`, and update checks on load/visible/online/15 min
(`src/lib/pwa.ts`).

### 5.-2 Gate A re-read: disclosure replaced the migration; Gate B has one untested clause

**The migration is gone (2026-11-24), and Gate A was re-read against what is
actually left.** The owner read `main`, found the deployed store was the demo
app's raw `inventoryDB` (one `items` store, `{id, name, condition: number,
description}`, no v2 equivalent for `condition`), and dropped the migration:
`migrate.ts`, the `migrateStaging` store, the idmap, `SEED_REMOVED`, the
demo-seed populate and the whole v1→v2 mapping are deleted. What ships instead
is **disclosure**: `src/lib/legacyNotice.ts` detects `inventoryDB`, never
writes, upgrades or deletes it, and offers a JSON dump.

That deletes most of Gate A's clause list, because the clauses described a
schema no user has. The surviving clauses, and where they are executed:

| Surviving Gate A clause | Where |
|---|---|
| a legacy database is detected, and its rows are readable in a dump | `legacyNotice.test.mjs` — a fixture built the way `main` built it (raw IDB v1, `items` keyPath `id`, a row with no `description`) |
| no silent data loss | the same suite: `detect` + `dump` leave the version at 1 and every row byte-identical |
| nothing is created just by looking | `legacyNotice.test.mjs` — no `inventoryDB` means absent AND no empty database appears; a database without `items` is absent and not upgraded |
| a write made while the notice shows survives | the notice never opens `owlshelf-db`; the app's writes go through the worker as before. `worker.test.mjs` covers the write path independently |
| first-run flows work | `profile-select` renders Create/Join/Load-backup beside the notice, which suppresses itself while another first-run dialog is open |

**What the deletion removed from the gate, on purpose:** interrupted/chunked
resume, quota-abort recoverability, identical legacy ids across devices, the
seed-removal rule, baseline-`authorSeq`-from-`nextAuthorSeq`, and the
fresh-peer-replays-baselines check — every one of them described machinery that
no longer exists. The `tools/audit/migration-smoke.mjs` suite (171 checks) is
deleted with it; the harness's 506 checks are the gate now.

**What Gate A now cannot prove locally, and must not claim.** The fixture is
built from `main`'s SOURCE, not from a real user's browser: `fake-indexeddb` is
not Blink or Gecko, and `indexedDB.databases()` exists there but not in every
engine this app targets. A real browser with a real legacy database is a manual
capture (`RW-A1` in `owlshelf-gate-backlog.md`): open the deployed bundle,
write an item, load this build, confirm the notice appears, download the dump,
confirm the old database still opens in the old bundle. Until that runs, "the
notice works" is a statement about the reader, not about a browser.

**Gate B — one clause has no test.** "No local key ever appears on the wire" is
structural (the envelope carries ciphertext, nonce and hash; `envelope.test.mjs`
proves the sealing) but nothing asserts it on an actual frame. Everything else
in Gate B has a named test, including the permutation property test
(`reduce.test.mjs:71`) and the digest agreement (`audit.test.mjs`).

That clause is `RW-B3` in `owlshelf-gate-backlog.md`: capture real frames from
the real client against the real relay and grep them. It is the cheapest item in
that file and it does not need a device — only a frame recorder.

### 5.0 Gate E status — step 4's own work is done, two clauses are forward references

Gate E is the gate for step 4, but two of its clauses cannot be verified until
later steps exist. Read this before declaring step 4 closed.

| Gate E clause | State |
|---|---|
| `idb://` renders + cleans up everywhere | done — `mediaUrl.ts`, `useMediaSrc` in all four consumers |
| data-URL/HTTPS migration without silent loss | done — `migrate.ts` `stageItemMedia` |
| quota during save keeps the dialog open with input intact | done — `AddItemDialog` |
| live search repaints | done — `GlobalSearchPage` + `useSearch` |
| counts/search exclude tombstones consistently | done — `visible.ts` |
| same-room move converges | done — one put, `cmd.test.mjs` |
| cross-room move copies then tombstones | done — copy before delete |
| a lost destination put loses nothing | done — copy before delete |
| a lost source delete surfaces the duplicate | done — copy before delete |
| **the blob is copied room-scoped** | done — `cmd.ts` copies the `files` row into the destination room in the same transaction |
| **a bulk move reports per item** | done — `executeMoveMany`, per-item results, partial success |
| **a partial move splits the row** | done — `amount` on `moveItem`; new destination row, remainder stays (§4) |
| **GC deletes nothing reachable** | **half done** — `cmd:` and acked-outbox pruning exist and are tested (§5.1). Blob GC and op pruning stay blocked on step 7: with no compaction the retained op tail references every blob, so a correct blob GC would delete nothing today. |
| **a revoked device is refused** | **blocked on step 6** — there is no revocation to refuse. |

So: step 4's own work is complete. Gate E cannot be signed off until step 6 and
step 7 land, and the plan should say so — a gate that names work from two later
steps is a gate nobody can pass on schedule.

### 5.1 Storage GC — the cheap half is done, the rest is step 7

What exists:

- `src/lib/gc.ts` — **the `cmd:` and acked-outbox prunes.** See "Closed — the
  cheap half" below.
- `src/lib/mediaUrl.ts` — object-URL ref counting and `revokeObjectURL`. This is
  **memory** GC, not storage GC.
- `src/lib/reduce.ts:214,221` — `pending` row cleanup after a contiguous run.
- `src/lib/hooks.ts:444` — `releaseMedia` on effect cleanup.
- `src/lib/sync.ts:821` — `activeTransfers()`, which returns the hashes of
  in-flight blob transfers. **This is a hook for GC, not GC.** Any blob GC you
  write must consult it first, or it will delete bytes out from under a
  transfer that is about to verify them.

What does not exist:

- **No blob deletion.** `files` rows and their bytes are never removed. §8.2's
  retention model is unimplemented.
- **No op pruning.** `ops` grows without bound. §8.2's compaction is step 7.
- **No compaction.** `snapshots` is declared in `stores.ts` and typed in
  `db.ts:60`, and is **never written or read**. §8.2 and §6.6's
  "snapshot-plus-tail" are unimplemented.

**Closed — the cheap half (`src/lib/gc.ts`).** `cmd:` records and acked outbox
entries are now pruned. Both are pure deletes with no reachability question,
which is why they could land before step 7: with no snapshot, the retained op
tail references every blob, so a correct blob GC would delete nothing today.

| Delete | TTL | Why it cannot lose data |
|---|---|---|
| `meta["cmd:" + cmdId]` | 24 h (§15.5) | The receipt is not the op. The op is in `ops` and its send record is in `outbox`; deleting the receipt only re-opens the window in which a retry would mint a second op. |
| `outbox` rows with `state: "acked"` | 24 h (§6.6's "grace period") | The entry's only job is to be sent. `drainPlan` already filters acked out, so nothing reads them — the only consumer was the dev panel's counter. |

Three details that are load-bearing:

1. **`OUTBOX_TTL` is NOT `ACK_GRACE`.** `ACK_GRACE` (7 days) answers a different
   question — when an unreachable peer stops blocking an ack — and reusing it
   would keep every acked entry for a week for no reason. The two constants are
   deliberately separate.
2. **A `cmd:` record with no `createdAt` is treated as expired, not immortal.**
   It was written by a build that had no TTL, and a build upgrade reloads every
   tab, so the tab that minted it is gone and no retry can arrive for it.
   Keeping it forever is the leak this closes.
3. **The `cmd:` scan is floored at 1 h** (`meta["prune:cmd"]`), because it walks
   the `meta` primary key globally. The floor row is written only AFTER a
   successful scan, so a throw leaves the gate open and the next start retries.
   The outbox scan is a room-scoped index range and needs no floor.

**The prune runs AFTER the dial, not before.** `SyncEngine.start()` is
`await connect(); await prune();`. Pruning first was the obvious ordering and it
was wrong twice: it put a `cmd:` scan between the user and their socket, and it
opened a window in which `resume()` — a tab reporting visible right after
`room-add` does exactly that — could dial before `connect()` did, leaving two
sockets where the first is orphaned. `syncStore.test.mjs` caught both.

**A GC failure is never a sync failure.** `prune()` swallows its own errors: a
quota error or a corrupt record would otherwise leave the room permanently
offline, which is far worse than a table that stays too big for another hour.

**Residual, stated rather than hidden.** Pruning a `cmd:` record re-opens the
idempotency window. §15.5 sets the TTL at 24 h and the port timeout at 10 s, so
a retry can only arrive inside the window if a tab was frozen for a full day
with an unanswered command still in `inflight`, then resumed and re-sent it.
That is outside the plan's model. The bound is the plan's, not an oversight.

**Owning step:** 7 for the rest (blob GC, op pruning, compaction, export/import).
The two deletes above are done and covered by `harness/suites/gc.test.mjs`.

### 5.2 The UI never requests a missing blob — CLOSED

`acquireMedia` returns `missing` when a row references a hash this device does
not hold. Nothing called `requestBlob` in response. The transfer machinery
(`src/lib/blob.ts`, `sync.ts`'s request/serve/receive paths) was complete and
tested; the UI path from `missing` → `requestBlob` was not wired.

**Closed by demand-driven pull.** The trigger is a render, not replication:
`useMediaSrc` demands a blob when its local read says `missing`, and
`src/lib/blobDemand.ts` is the registry that carries the demand to whoever owns
the engine. Three pieces, each with a reason:

1. **`blobDemand.ts`** — `registerBlobFetcher` / `demandBlob` /
   `clearBlobDemand`. The hook must not import the engine (that would drag the
   whole sync stack into every page with a thumbnail), and step 5's worker move
   turns this registration into a port message with nothing else changing.
   `DEMAND_COOLDOWN` (60 s, per `(roomId, hash)`) exists because a list of cards
   re-renders on every scroll: without a floor, one absent cover becomes a
   request storm against every peer. The fetcher is room-aware, so a card in
   another room cannot pull bytes into this one.
2. **`mediaUrl.invalidateMedia` / `subscribeMedia`** — a cached `missing` was
   permanent, so even a successful transfer left the image blank until a
   reload. `invalidateMedia` drops the entry, revokes the stale URL, and wakes
   every mounted consumer for that exact `(roomId, hash)`.
3. **`syncStore`** — registers the fetcher on `connect()`, unregisters on
   `disconnect()`, and calls `invalidateMedia` + `clearBlobDemand` from
   `onBlob`.

**Residual, and it is honest:** the engine only exists when the dev panel is
open, so outside `?sync=1` a demand is a no-op and media stays missing. That is
not a media bug — sync itself is not wired into the app path until step 5.

**Owning step:** 4. **User has authorized this fix.**

### 5.3 No client↔relay integration harness — CLOSED

`harness/` tested the client against a fake socket (`socketFactory` seam).
`backend/tests/` tested the relay against a fake client. **Nothing tested them
against each other**, so the wire was verified twice, independently, against two
different readings of §15.4 — which is exactly how the divergences in §1 went
unnoticed.

**Closed by `harness/suites/integration.test.mjs`.** `backend/main.py` runs as a
child process on a free port (`harness/integration/relay.mjs`, which gained a
`PORT` env var so it can sit beside a dev relay), and the shipped `SyncEngine`
dials it over `ws` with a real `Origin` header (`harness/integration/socket.mjs`
— `ws` can set headers, Node's built-in `WebSocket` cannot, which is why this
could not be done before). Six checks: an allowed Origin is admitted, a
disallowed one is refused 4401, two real engines converge, a late device pulls
history with no manual catch-up, the relay stamps `from`, and the outbox waits
for a reachable peer then clears when it adopts.

**What it taught, and why it was worth building:** `cursorIn` is what *we*
adopted; peer adoption lives in `peerCursors[peerDeviceId][author]`, and the ack
rule reads the latter. §6.6 has **no** "I adopted your op" message — adoption
proof arrives only in a catch-up request, a catchup-reply end marker, or an
audit high-water mark. So ack latency is bounded by the audit interval (5 min by
default), not by delivery. That is what "OUTBOX pending 2, acked 0" looks like,
and it is now a test rather than a mystery.

**Owning step:** 5 (Gate G).

### 5.4 Gate G is two engines, not the matrix (user-flagged)

§13's Gate G requires Chrome/Firefox/Safari desktop, Android Chrome, and iOS
Safari/Home-Screen PWA — "separate containers!" — plus multi-tab, PWA+tab dual
workers, leader fallback, BFCache, and reconnect storms.

**Covered:** Firefox (Gecko) and Chromium 158 (Blink, flatpak
`org.chromium.Chromium`), both driven by hand through the dev panel against the
real relay. Two engines is enough to catch a Blink-vs-Gecko divergence, which is
the class that matters most for IndexedDB and WebSocket behaviour.

**Not covered:** WebKit entirely — so Safari desktop, iOS Safari, and the
Home-Screen PWA are unverified, and those are the platforms §7.3's storage rules
and §7.4's onboarding exist for. Also unverified: multi-tab and PWA+tab dual
workers, leader fallback, BFCache restore, reconnect storms, and
`navigator.storage.persist()` granted/denied/unavailable.

**Owning step:** 5 (Gate G). The WebKit half cannot be closed without a Mac, a
device farm, or a Playwright WebKit build; the multi-tab and BFCache half can be
closed on the two engines already installed.

**The concrete schedule is `owlshelf-gate-backlog.md` §3.7.** `RW-G1` is WebKit,
`RW-G2` is the Ed25519-in-`crypto.subtle` probe that can invalidate Safari support
outright (`keys.ts` has no fallback, and Node's WebCrypto has Ed25519 while the
browsers gate it by version), `RW-G3` is the ladder in real tabs with
`owlshelf_relay_connections` as the oracle, `RW-G4` is BFCache, and `RW-G5`–`RW-G8`
are the storm, the tunnel, the single-room load test, and the VPS numbers.

### 5.5 The worker move — DONE

§5's single-writer split requires all writes to go through a worker via
`postMessage`. **The write path and the sync engine both do now.** The engine
lives in `host.ts`; `syncRuntime` and the dev panel are clients of the port.

**`src/lib/worker/`:**

| File | Role |
|---|---|
| `protocol.ts` | The tab ↔ worker contract. The plan's six messages (§6.6) plus the one documented gap, plus a `dev-*` block. |
| `host.ts` | `createWorkerHost({db, getDeviceId, ensureOpen?, socketFactory?, defaultRelayUrl?, …})`. Owns the `engines` map, the per-port room reference counts, the visibility map, and the per-room log ring. Takes a port and a database, so the harness drives it with a fake port and an isolated db — the only way §5 gets executed coverage, since Node has no `SharedWorker`. |
| `entry.ts` | The worker entry. Handles both `onconnect` (SharedWorker) and `onmessage` (dedicated). Holds no state of its own: clock, sequences, cursors and the outbox all live in Dexie, so a worker restart is a non-event. |
| `client.ts` | The tab side: `post`/`moveMany`/`createProfile`/`setVisibility`/`roomAdd`/`roomRemove`/`demandBlob`/`onEvent`, correlation by `id`, and the fallback ladder. |

`hooks.ts`'s three write entry points (`post`, `moveItems`, `addProfile`) go
through `getWorkerClient()`. `App.tsx` proxies `visibilitychange` to the worker,
because the worker has no `document`.

**The protocol is the plan's, verbatim — and the first draft was not.** §6.6
formalises six messages: `cmd`, `cmd-ack`/`cmd-error`, `visibility`,
`room-add`/`room-remove`, `sync-status`. The first attempt at this move invented
fifteen (`sync-start`, `sync-stop`, `sync-connect`, `sync-disconnect`,
`sync-resume`, `sync-snapshot`, `sync-catchup`, …) before re-reading the plan.
Two of the plan's six do more work than their names suggest, and both were
nearly re-invented:

- **`visibility` is also the resume trigger.** §7.1 says a visible tab, an
  `online` event and a `pageshow` all "resync all rooms". A tab reporting
  `hidden: false` IS that resync — the worker resumes every engine it holds.
  There is no `resync` message and there should not be.
- **The panel's counters are READS.** §5 gives tabs reads, so `ops`, the outbox
  buckets, `cursorIn` and `peerCursors` are read from Dexie in the tab. Only the
  engine's non-durable state (status, connId, members, log) and its operations
  cross the port. That removed a `sync-snapshot` message that was never needed.

The one addition is `blob-demand`/`blob-arrived`, already recorded as a plan gap
in §4 above. The `dev-*` block is Gate G instrumentation, prefixed and separated
so it cannot be mistaken for the contract.

**`room-add`/`room-remove` are reference-counted per port.** One worker serves
every tab, so tab A unmounting must not stop the engine tab B is still using.
The engine stops when the last port that asked for the room lets go. A closed
tab leaves its count behind, which is correct: the room should keep syncing, and
the browser terminates the SharedWorker when the last tab goes away.

**What this fixed.** Before the move, `syncRuntime` ran in every tab and
constructed its own engines, so N tabs meant N sockets per room — and the
relay's `conns_per_ip = 3` counts across all rooms, so two tabs with two
profiles already hit the cap. There is now one `engines` map, in one thread.
Covered by `harness/suites/syncRuntime.test.mjs` → "two tabs asking for the same
room share ONE socket" and "a tab that stops does not stop the engine another
tab still wants".

**Two things moved out of the dev panel, and one of them was a real bug.**
`importRoom` writes (a `room:` meta row and a `profiles` row in one
transaction), so it moved to `src/lib/roomShare.ts` and is reached through
`dev-import-room`. More importantly, the `blob-arrived` → `invalidateMedia` +
`clearBlobDemand` handler used to be registered by the dev panel, so a normal
page load could never wake the media cache after a blob arrived. It is
registered by `syncRuntime` now, which is always mounted.

**The ladder is implemented, not just described.** SharedWorker → Web Locks
leader + dedicated Worker + BroadcastChannel relay → tab mode with a
`single-tab-only` warning. The relay **rewrites ids**: a follower's id 1 and the
leader's own id 1 would otherwise collide and the follower would resolve its
command with the leader's ack.

**Leader handoff works.** The first version used `{ifAvailable: true}` once, which
is non-queuing: a follower got `null` and gave up forever, so a closed leader tab
left no writer until reload. The fix is the plan's own wording — *"the lock
auto-releases on leader unload and another tab takes over"* — implemented as
probe-then-queue:

1. Probe with `ifAvailable: true` to learn the initial role before the first
   command.
2. If denied, issue a SECOND request **without** `ifAvailable`. That one queues,
   and the browser grants it to the next waiter when the leader unloads.

Promotion is safe because of `switchableTransport`: a follower's command that
went out on the BroadcastChannel and was never answered is still in `inflight`,
and the swap to the new leader's own worker re-sends it. Re-sending is safe
because a command is idempotent on `cmdId` (§15.5) — if the dead leader had
committed it, the new leader reads the same IndexedDB, sees the `cmdId` already
recorded, and returns the ORIGINAL ack; if it had not, the new leader mints it
exactly once. The two mechanisms are load-bearing for each other: without
`cmdId` idempotency the re-send would be a duplicate-write bug.

Covered by `harness/suites/worker.test.mjs` → "a follower is promoted when the
leader tab goes away", which closes the leader's client and channel, posts a
command that is therefore stranded, releases the lock, and asserts the command
still commits exactly once.

**Two rung-2 bugs that only execution found.** Both were invisible in rung 1
(SharedWorker), which is why the ladder needs its own tests rather than a
description:

1. **Promotion lost every engine.** The leader owns a *dedicated* worker, and
   that worker dies with the leader tab. The promoted tab spawns a fresh host
   with an empty `engines` map — so it was a writer with no rooms, and sync
   stopped silently until reload. `switchableTransport` does not cover this: it
   re-sends *stranded* requests, and a `room-add` that already got its reply is
   not stranded. Fixed with an `onPromote` hook that fires at the end of
   `becomeLeader()`, on which `syncRuntime` re-sends `room-add` for every room
   it still wants.
2. **Followers never received events.** `leaderRelay` forwarded `inner.onReply`
   but not `inner.onEvent`, so a follower never saw `blob-arrived` and its
   thumbnails stayed blank until reload. Fixed by broadcasting events with
   `to: "*"` and accepting `"*"` in `relayTransport`.

Both were confirmed fail-then-pass by temporarily reverting each fix. The first
attempt at that confirmation *hung* instead of failing — an open
`BroadcastChannel` keeps Node's event loop alive — so the rung-2 test now closes
both channels and both hosts in a `finally`.

**Why not a Service Worker** (asked and answered, do not re-litigate). A SW is
widely available — Safari 11.1, 2018 — and is one per origin, which would solve
the N-tabs-N-sockets problem outright. It cannot hold the socket:

- The SW lifecycle is event-driven and the UA may terminate it at any time.
  Chrome kills an idle SW after ~30 s, and an *open* WebSocket does not reset
  that timer — only traffic does. Chrome 116's WebSocket keepalive is an
  extension-SW feature and still needs a message every <30 s.
- A SW is not started until an event fires. "The app is open, deliver a peer's
  op" has no event to wake it. `push` needs a push service (step 7's mailbox);
  `periodicSync` is Chrome-only and install/engagement gated.

The SW's real job here is the app shell (Workbox already generates `dist/sw.js`)
and, at step 7, waking the app for a mailbox notification.

**SharedWorker availability** (checked against MDN browser-compat-data and the
WebKit 16.0 release notes, 2026-11): Chrome 5 desktop, **Chrome Android 148**,
Firefox 29, Firefox Android 33, Safari 16 (Sept 2022 — WebKit had it in 5,
removed it in 7, reinstated it in 16), Safari iOS 16. So **rung 1 is the normal
path on every current browser** and rung 2 is a legacy path for Chrome Android
< 148.

**What is still open in §5.5.** Two things, neither of them the move itself:

- **Rung 2 has never run in a real browser.** The harness drives it with a fake
  `LockManager` and a real `BroadcastChannel` in Node. The lock semantics it
  depends on — grant-on-unload, queue ordering, `ifAvailable` returning `null`
  rather than blocking — are the browser's, not ours, and only a real
  Chrome-Android-<148 or a forced-rung-2 run on desktop proves them. Gate G.
- **The `dev-*` block is instrumentation.** `dev-op`, `dev-state`,
  `dev-export-room`, `dev-import-room`, `dev-set-relay` exist so the panel can
  drive the engine before step 6 gives it a real UI. They are prefixed and
  separated in `protocol.ts` so they cannot be mistaken for the contract, and
  they should be deleted when step 6 lands, along with `roomShare.ts`.

**Owning step:** 5 (Gate G for the rung-2 browser proof; step 6 deletes the
`dev-*` block).

### 5.6 Pairing, roster, revocation (step 6) — CLOSED, with three known holes

§6.7 is implemented and executed. Six new modules, one deleted function, and
two defects that only running the code could find.

| Plan clause | Where | State |
|---|---|---|
| QR minter, one minter for create AND re-pair | `pairing.ts` `mintJoinFragment` | done — takes a STORED `Room`, so a caller cannot pass a roomId and forget the anchor |
| `g` (generation) travels with the key | same | done — read from `room.keyGen`, never hardcoded |
| `o` + `s` (owner key + signed epoch 1) are the trust anchor | same | done — the fragment is refused if either is missing or malformed |
| join refusal is a closed set | `parseJoinFragment` → `JoinReject` (10 reasons) + `JOIN_REJECT_COPY` | done — typed reasons, never a thrown string from a hostile input |
| nonempty join rejected ROOM-scoped (N10) | `rooms.ts` `joinRoom` | done — refuses only when THAT room has data; a second room still joins |
| a device cannot roster itself | `roster.ts`, `control.ts` | done — `outbox.ts`'s `admitPeerToRoster` is DELETED; only an owner signature admits |
| epochs are monotonic, replays/rollbacks refused | `roster.ts` `applyEpoch` | done — holes are allowed (a joiner at epoch 5 never saw 2–4) |
| revoke = roster-epoch + rotate key | `rooms.ts` `revokeDevice` | done — key rotation, same `roomId`, old generation snapshotted to `meta["notice:<roomId>:<gen>"]` |
| a revoked device stops minting | `cmd.ts` + `Room.rotationPending` | done — `executeCommand` refuses with `validation` |
| rehome is a trust prompt, not a silent move | `control.ts` `mintRehome` → `pendingRelayUrl`, `confirmRehome` | done — staged, never applied by the op |
| leave purge (§15.17) | `rooms.ts` `leaveRoom` | done — exact set, statement written FIRST |

**Defect 1 — `ADMIT` was a self-service roster write.** `admitPeerToRoster`
added any device that made contact to the LOCAL roster. A revoked device could
therefore re-add itself and revocation was defeated. Deleted; `admitDevice`
(owner-signed epoch) replaces it, and `sync.ts` calls it on authenticated
contact from an unknown peer.

**Defect 2 — crypto inside a Dexie transaction.** `applyControlOp` and
`leaveRoom` awaited `crypto.subtle` inside `db.transaction`. A `crypto.subtle`
promise is not an IndexedDB request, so the transaction auto-commits
("Transaction committed too early") and the write is lost. Found by three
refusal tests and both rotation paths. Fixed by splitting `roster.ts` into
`applyEpoch` (verify, async, outside any transaction) and `adoptEpoch` (mutate,
synchronous, safe inside one); `leaveRoom` signs its statement before the
transaction opens. **Rule for future code: no `crypto.subtle`, no `fetch`, no
`setTimeout` between an `await db.transaction(...)` and its end.**

**Defect 3 — the ack rule acked entries it had never sent.** `decideAck`
returned `acked: true` for a single-member room, and `drainPlan` evaluates acks
BEFORE it sends. So the first drain tick acked every freshly minted op,
`pendingOutbox` (`state === "pending"`) stopped returning it, and the owner
never pushed anything minted before a peer appeared — the rows only ever arrived
by catch-up. That is the "the device never announces the new change" symptom.
Fixed: `attempts === 0` is never acked.

#### The step-6 UI — built (2026-11-24)

The surface §6.7 describes now exists, and building it exposed two defects that
would have made pairing fail for every user even with a perfect screen:

- **`db.createProfile` produced an UNPAIRABLE room.** It built the room record
  with no `ownerPub` and no `rosterAnchor`, so `mintJoinFragment` refused every
  profile the app ever created ("This room has no signed roster anchor") and
  `rejoinRoom` had nothing to verify against. `rooms.createRoom` already minted
  epoch 1 correctly — it was simply unreachable from the app. Fixed: the
  worker's `create-profile` calls `createRoom`, and the duplicate creator is
  deleted. **This is also why "share a profile" had nothing to show.**
- **Migrated rooms were unpairable too.** `stageAll` wrote a room with a roster
  but no anchor, so a user who upgraded from v1 could never share their shelf.
  Fixed: the anchor is minted (outside the transaction — it signs) and the
  room record now carries `ownerPub`, `rosterAnchor`, `rosterEpoch`,
  `rosterChain`. The migration smoke asserts all four.
- **`syncRuntime` never released a deleted room.** Its live query only ADDED
  rooms, so a `leave` left an engine dialling a purged key until reload. Fixed
  in the same change; `pairing-leave` also stops the engine before purging.

#### The share button said "That did not work" — three bugs in one symptom (2026-11-25)

Reported as: *"That did not work. Ask for a fresh invite and try again."* appears
when trying to share. The message is `pairingErrors.ts`'s `GENERIC` fallback, so
the interesting part is that a refusal existed and was thrown away.

- **`mintJoinFragment` returned SENTENCES, not reasons.** Its `MintResult` was
  `{ok: false; reason: string}` holding prose ("This room has no signed roster
  anchor."). `ShareRoomDialog` runs the reason through `describePairingFailure`,
  which looks it up in a table of codes, missed, and printed the generic line —
  hiding the one sentence that named the defect. Fixed: a `MintReject` union of
  8 codes and `MINT_REJECT_COPY`, merged into the same lookup as `JoinReject`
  and `RoomReject`. A refusal that cannot be named cannot be shown, and the
  harness now pins that **every** mint reason resolves to its own copy and never
  to the fallback.
- **Rooms written before the anchor fix can never be shared.** Their records
  have a key and an id but no `ownerPub`/`rosterAnchor`, so the minter must
  refuse them (an invite with no pin lets any member claim ownership) and the
  owner has no way out. Fixed by `rooms.ts` **`repairRoom`/`repairRosters`**: a
  room with no `ownerPub` was never joinable (`joinRoom` requires the fragment's
  `o`, and nothing can produce `o` from an anchorless room), so the device
  holding it IS its owner — it signs epoch 1 and persists it. A room pinned to a
  *different* owner is refused (`mint-not-owner`) rather than signed in that
  owner's name. The pass runs once per worker in `host.ts`'s `ready()` and again
  lazily in `pairing-mint`, so a room created by an older tab after boot is
  covered too. `keyGen`, the key, cursors and the op log are never touched: a
  repair cannot rotate a room or lose history.
- **`roomMeta.newRoom` still built anchorless rooms.** Dead code, but it was the
  template the broken creators copied. Deleted; `roomMeta.ts` now carries
  `listRooms` (which the repair pass needs) and a comment explaining why a room
  record may never be built without a signature.

Evidence: `pairing.test.mjs` gained three tests — a stripped room is repaired and
the new anchor verifies against the pinned owner key; a foreign-owned stripped
room is refused with nothing written; every mint reason maps to its own
sentence. 419 checks total.


| Piece | Where | State |
|---|---|---|
| Invite QR + copy + text | `components/rooms/ShareRoomDialog.tsx`, `ShareQr.tsx` (`uqr`, exact pin) | done |
| Join / re-pair dialog, typed refusals, "restoring" state with the 20 s peer path | `components/rooms/JoinRoomDialog.tsx` | done |
| Remove a device (two-step confirm, rotation notice, honest "not connected" copy) | `ShareRoomDialog.tsx` | done |
| Leave a shared shelf (member only, with the not-an-erase disclosure) | `ShareRoomDialog.tsx` | done |
| Rotation gate + rehome trust prompt | `components/rooms/RoomGate.tsx`, mounted in `App.tsx` | done |
| "Shared with N devices" on the profile card, Join entry point | `pages/ProfileSelectPage.tsx` | done |
| Worker commands + `room-info` | `worker/protocol.ts`, `host.ts`, `client.ts` | done |
| Re-pair adoption at a new generation | `rooms.ts` `rejoinRoom` | done — new mechanism, see §4 |
| Six worker commands, executed | `harness/suites/pairing.test.mjs` (16 tests, incl. the repair path) | done |

#### Still missing from step 6 — do not read the table above as complete

- **Control ops are not in the `ops` log.** They are minted, verified, applied,
  and broadcast over the `control` envelope, so a peer that is OFFLINE when one
  is sent does not get it from catch-up on reconnect. This is the remaining half
  of audit-4 D4/R4-P1-5, and the general fix still needs the log to carry a
  second op shape (or a parallel log sharing one `authorSeq` space).
  **Two of the four kinds no longer depend on it**, because both are idempotent
  and can be re-served by any device that accepted them, on request, when
  presence changes: the roster HEAD (`roster-request` → `answerRosterRequest`)
  and the baseline RESET (`reset-request` → `answerResetRequest`, reading
  `room.reset` — which is why that record keeps the signer's `sig`). Both are
  best-effort in the same way: they heal from any holder, so a room where NO
  surviving device ever saw the op cannot be repaired, and no protocol can
  invent a signature it never received. `rotate-key` and `rehome` stay
  broadcast-only, and for rotation that is not a gap to close: the key rotates,
  the relay routes by its hash, so the device that most needs telling is the one
  that can no longer reach the room — its members re-pair out of band (§6.7).
  The share screen still says what was actually delivered instead of implying
  the rest.
- **The 30-day notice SERVER is not built.** `revokeDevice` writes the
  `notice:<roomId>:<gen>` row, but nothing opens an engine on the OLD hash to
  serve it, so an offline-at-rotation member learns nothing until it re-pairs.
- **`roomShare.ts` and the `dev-*` block still exist.** The UI no longer needs
  them (the dev panel's "SHARE THIS ROOM (DEV ONLY)" block is superseded), but
  the harness's two-device setup uses the export path, so deleting them is a
  separate change with a test rewrite. Do not describe them as the pairing
  story any more.

**Gate D status.** The refusal half is covered by `harness/suites/rooms.test.mjs`
(43 checks): forged signatures, replays, rollbacks, cross-room control ops,
non-owner admits, non-owner mints, owner self-revocation, and every malformed
fragment reason. The adversarial half — a real attacker with a second origin, and
a revoked device actually trying to write — is still open on **equipment**, not
on code: both need a second device/origin and are listed as `RW-D1`/`RW-D2` in
`owlshelf-gate-backlog.md`.

**Owning step:** 6 (the two holes above are step 6/7 work, not new steps).

### 5.9 Sync failures are visible — CLOSED (the silent-failure report)

**Reported as:** sync silently fails, so users cannot tell "nothing to sync"
from "sync is broken", and there is no code to quote.

**Why it happened.** Every failure exits through a close: 1006 socket died, 1013
relay full, 4401 origin refused, 4403 room full, 4404 rotation, 1008 policy. The
engine logged each one into the worker's `logs`/`closes` maps — which only the
dev panel behind `?sync=1` ever read. §6.6 asks for a "badge state" and nothing
rendered one, so the product said nothing at exactly the moment it mattered.

**What now exists:**

| Piece | Where | Notes |
|---|---|---|
| One vocabulary for close codes and relay reasons | `src/lib/syncErrors.ts` | `describeClose(code, reason)` → `{code, kind, title, detail, retryable}`; 1000/1001/1006/1008/1011/1013/4401/4402/4403/4404 plus the relay's own reason strings (byte-budget, frame-cap, queue-full, idle, heartbeat, room-budget, governor, duplicate-conn, hello-shape, generation, join-refused) |
| Badge state, derived | same, `healthOf(status, lastClose, peers, running, shared)` | `offline / device-offline / connecting / reconnecting / syncing / synced / waiting-peer / exhausted / attention` × the close → `{tone, label, detail, trouble}`. A live session outranks a remembered failure; a shelf with no engine says "Not connected yet" instead of claiming a fault |
| App-wide store | `src/lib/syncHealth.ts` | one subscription to `sync-status` events, seeded by `room-info` for a cold tab; stable snapshots for `useSyncExternalStore`; `retry()` |
| Hook | `hooks.ts` `useSyncHealth` / `retrySync` | — |
| Surfaces | `components/rooms/SyncStatusPill.tsx` (`SyncStatusPill`, `RoomSyncPill`) | profile card (compact: dot + code), share dialog (full sentence), `RoomGate` banner for a failed connection |
| Worker protocol | `room-info` gained `lastClose`; `sync-status` events carry `lastClose`; new `sync-retry` request | cleared by a `synced` session, so a recovered shelf stops shouting |
| Retry | `host.ts` `sync-retry` → `engine.resume()` | skips the remaining backoff; refuses with `validation` when there is no engine, because "ok" would mean nothing was retried |

**Deliberate rules:**

- **The code is never hidden.** It is in the visible badge label for a failure
  and in the tooltip for everything. Support needs a number.
- **`retryable: false` renders no button.** A 4401 refuses forever and a 4404
  needs a new invite; a button that cannot work is worse than no button.
- **Colour is never the only signal** — every label states the condition in
  words, so the badge survives greyscale and a screen reader.
- **The retry lives in the app protocol, not the dev block.** A user told
  "offline, code 1006" needs a lever; pointing them at `?sync=1` is not a
  product.

**Evidence:** `harness/suites/syncErrors.test.mjs` (17 tests: every relay code
named, retryable flags, the relay's reason overriding the generic sentence, an
unknown code still reporting its number, and the sixteen `healthOf`
transitions including "a live session outranks a remembered failure", "a
rotation is a prompt, not an outage", and the local-only states below);
`harness/suites/syncHealth.test.mjs` (9 tests: stable
reference, cold-tab seeding, event → snapshot, `synced` clearing the code,
per-room isolation, retry → `syncRetry` + re-read, a failing refresh keeping
the last known state, and the two local-only cases); `worker.test.mjs` "a failed
connection is readable, and sync-retry dials again" (1006 visible in
`room-info`, retry producing a second dial, and no-engine refused). 493 harness
checks total.

#### Follow-up (2026-11-24) — "Syncing…" on a shelf with nothing to sync to

**Reported as:** a profile always shows syncing although there is no device to
sync to; same for a profile that is local only and has never been shared.

**Root cause, executed:** the relay's presence frame goes to EVERY member
*including the one that just joined* (`registry.py` `broadcast_presence`), so
`engine.presence` always contains this device's own `connId`. Every consumer
treated presence as "peers", so a room of one fanned its catch-up request out to
**itself** and set the status to `syncing`. The request could never be served:
`responderLadder` elects only a connection whose high-water mark *covers*
something the requester is missing (`catchup.ts` `covers`), and our own cursors
are exactly what we already have, so the ladder was empty; the fallback
(`lowestOther`) excludes the requester, which was also us. No reply, no `end`
marker, no `synced` — a spinner that could never stop.

**What changed:**

| Piece | Change |
| --- | --- |
| `sync.ts` | new `peers` getter = `presence` minus our own `connId`; `members` (what the badge and the dev panel read) is now `peers` |
| `sync.ts` | `requestCatchup` and `requestBlob` fan out to `peers` only, and `requestCatchup` returns `null` **without** entering `syncing` when there is nobody to ask |
| `sync.ts` | `handlePresence` with no peers sets `synced` — presence only arrives after the join, so "we are in the room and there is nothing to fetch" is the honest terminal state |
| `syncErrors.ts` | `healthOf(..., shared = true)`; a roster of one renders `Local only` (tone `ok`) instead of `Syncing…`/`Offline`, and a real close code still outranks it |
| `worker/protocol.ts`, `host.ts` | `RoomInfo.shared` — the roster, not the live member list, so a shared shelf with every peer offline is still "shared" |
| `syncHealth.ts` | `shared` carried in the snapshot, kept across `sync-status` events (they carry status/peers/close, never the roster) |

**Deliberate:** `presence` keeps its own connection on purpose — the responder
ladder needs it (`highWater.set(this.connId, …)` seeds it, and `responderLadder`
walks `presence`), so filtering at the source would have silently disabled
catch-up serving for every room. The two meanings are separated instead:
`presence` is the relay's list, `peers` is who to talk to.

#### Follow-up 2 (2026-11-24) — the device's own link state, and a ladder that ends

**Reported as:** a device used with no relay (or offline) should say so itself,
and the client should stop retrying at some point.

| Piece | Change |
| --- | --- |
| `sync.ts` | `SyncStatus` gains `device-offline`, `reconnecting` and `exhausted` |
| `sync.ts` | `setDeviceOnline(online)` — the host pushes `navigator.onLine` plus the `online`/`offline` events; going offline stops the ladder **without spending an attempt**, coming back resets it and dials at once |
| `sync.ts` | `isLoopbackUrl(url)` — loopback is dialled even when the browser says it is offline, because a dev relay answers with no network at all and `navigator.onLine` is a link-layer guess |
| `sync.ts` | `CONNECT_TIMEOUT = 10s`: a dial that never fires `open` OR `close` (black-holed route, a proxy that accepts TCP and never upgrades) is torn down and charged to the ladder. Without it `Connecting…` was unbounded — no close meant no retry, so the cap could never be reached. Reported as "waited a few minutes and it still said connecting" |
| `sync.ts` | `MAX_ATTEMPTS = 6`: `scheduleRetry` stops at the cap and reports `exhausted` instead of dialling every 30 s forever; `resume()` (tab focus, the badge's button), a new `online`, and a successful `onopen` all reset it |
| `syncErrors.ts` | `device-offline` → **No network** (warn) on a shared shelf, **Local only** on a roster of one; `reconnecting` → **Reconnecting…** (busy, code kept in the tooltip, so the red label stops flashing between attempts); `exhausted` → **Couldn't reconnect** with the last code kept and `canRetry: true` |
| `SyncStatusPill.tsx` | `canRetry` shows **Try again** even where there is no code to quote — the retry lever is the only action that state has |
| `worker/host.ts` | seeds each engine from `navigator.onLine`, listens for `online`/`offline` on `WorkerGlobalScope`, and passes `maxAttempts` |

**Deliberate:** going offline never tears an open socket down. An open socket is
better evidence than `navigator.onLine`, and the engine only refuses a dial it
could not have completed — so "offline" costs the user a label change, never a
connection that was working.

**Evidence:** `sync.test.mjs` (loopback matching incl. `localhost.evil.test`, the
ladder stopping at the cap and `resume()` restarting it, an offline device
spending no attempt and redialling on `online`, a loopback dev relay dialled
while the browser says offline, a hung dial timed out and charged to the ladder,
and a failed dial reading `reconnecting` instead of flashing `offline`);
`syncErrors.test.mjs` ("No network" vs "Local only", "Reconnecting…" with the
code kept, and the spent ladder offering Try again).

#### Follow-up 3 (2026-11-24) — `syncing` is bounded too, per §6.7

**Reported as:** "should syncing have a timeout too? and if nobody responded just
say 'No peer to sync'".

**The plan already said yes.** §6.7's mid-catch-up gating: *"if no responder
appears within `CATCHUP_FIRST_REPLY_TIMEOUT` (default 20s), it degrades to
'waiting for a peer — open your other device' with a retry — a QR join with no
peer online must never sit in 'restoring' forever."* It was not implemented, so
a room whose peer never answered sat at `syncing` indefinitely.

| Piece | Change |
| --- | --- |
| `sync.ts` | `CATCHUP_TIMEOUT = 20s`; every `catchup-request` gets a deadline, re-armed on each accepted chunk (so a peer that answers once and stalls is bounded too) and cleared when the end marker verifies |
| `sync.ts` | expiry drops the collector — a partial range cannot be verified, and keeping it was a leak — and reports the new status `waiting-peer` |
| `sync.ts` | **collector pruning on success**: finished requests are removed from `collectors`, which is the set of requests IN FLIGHT. Leaving them made both the deadline and the "nobody else is here" transition read as if history were still streaming |
| `sync.ts` | `teardown()` clears the dial deadline and every in-flight catch-up: a timer outliving its connection scheduled a stray retry or reported `waiting-peer` for peers that were already gone |
| `syncErrors.ts` | `waiting-peer` → **No peer to sync** (ok) when the member list is empty, **Waiting for a peer** (warn, `canRetry`) when a device is connected but silent; **Local only** for a roster of one |

**A peer that is talking to us is not a peer we are waiting for** (2026-11-24
follow-up: "the system can sync to each other but the status said waiting for a
peer"). The catch-up deadline only knows that *the catch-up request* went
unanswered; live ops travel on a different path (broadcast, not targeted), so a
room can converge perfectly while the badge claims silence. The engine now
records `lastPeerContact` on every **verified** envelope — the AEAD tag is proof
that somebody holding the room key just spoke — and:

- at the deadline, contact within the window reports `synced`, not `waiting-peer`
  (the audit still reconciles history every ~5 min, so this is a claim about
  *contact*, not about a verified digest);
- an envelope arriving while the room is `waiting-peer` flips it back to `synced`
  immediately;
- the deadline never downgrades `attention`: a contradiction outranks a silence.

**Evidence:** `sync.test.mjs` "live ops from a peer mean the room is not waiting
for anyone" and "a peer envelope clears a room that had given up waiting".

**Why two sentences:** "nobody is connected" and "somebody is connected and not
answering" are different problems with different user actions — open the other
device, versus press Try again.

**`waiting-peer` asks the ROSTER, not the presence list** (2026-11-24 follow-up:
"why wait for peer when there is only 1 device listed"). Presence is a list of
**connection hashes**, not devices: a leftover socket from *this* device (a
worker that did not close, a reloaded tab, a stale PWA worker) sits in the
relay's member list until the heartbeat/idle budget reaps it, and it will never
answer because its engine is gone. The union rule used everywhere else
(`shared || peers.length > 0`, which protects a dev-hand-off room whose roster
lags) therefore made a one-device shelf claim "Waiting for a peer". Here the
owner-signed roster is the only claim strong enough to say somebody else is in
the room, and the sentence now counts **connections**, not devices.

**Evidence:** `sync.test.mjs` "a catch-up request nobody answers ends at
'waiting for a peer'" (asked → `syncing` → `waiting-peer`, peer still listed);
`syncErrors.test.mjs` "an unanswered catch-up says 'No peer to sync' or 'Waiting
for a peer'" — including the roster-wins assertion (`peers: ["phantom"]` with
`shared: false` renders **Local only**).

#### Follow-up 4 (2026-11-24) — "identity unknown" is not "somebody else owns this shelf"

**Reported as:** "how to replicate this: 1 create new profile 2 refresh page 3
this" — with a screenshot of the share dialog saying *"This shelf was shared with
you by its owner"* over the reporter's **own** shelf, `DEVICES ON THIS SHELF (1)`
showing one device marked OWNER, and a **Leave this shelf…** button that deletes
the local copy (items, media, the lot).

**The screen was lying about a fact it did not have.** `host.ts`'s `room-info`
did `await getDeviceId().catch(() => null)`. A failed identity read therefore
became `deviceId: null` → `isOwner: false` → the **member** branch rendered,
including the destructive Leave button. "I could not read who you are" was being
displayed as "you are a guest on someone else's shelf".

| Piece | Change |
| --- | --- |
| `protocol.ts` | `RoomInfo.identityUnknown: boolean`, required, with `deviceId: null` documented as UNKNOWN rather than "no device" |
| `host.ts` | the failure is logged as `identity-failed` (dev panel) and reported as `identityUnknown` instead of being flattened into `null` |
| `ShareRoomDialog.tsx` | subtitle becomes "this device's identity could not be read…" (not "shared with you by its owner"); the owner-invite copy becomes an explanation of the failure and how to clear it; **Leave requires `me !== null`**, so an unreadable identity can never offer a purge |
| `db.ts` | `getDeviceId` → `getDeviceIdIn(db)`, one in-flight read per handle (no cached **value**), and it **returns the STORED id** when another context minted first |
| `db.ts` | `deviceIdDiagnostics()`: every resolution records `existing / minted / adopted / error:<Name>`, shown in the dev panel as `identity` — the next occurrence names its own cause instead of being reconstructed from a screenshot |
| `db.ts` | `requestPersistentStorage()` now returns the answer and, on refusal, says what a refusal costs. It had **no call path at all** before this; `main.tsx` asks once at startup |
| `useLocalStorage.ts` | **deleted.** Zero call sites; nothing in `src/` reads localStorage, so "the key is in localStorage and got blocked" cannot be the story |

**The actual repro, from the reporter.** *"User clears out user data and then
creates a new profile WITHOUT refreshing the page, so after refreshing it produces
this behaviour — and only with that one profile."* That is the ghost-identity
case, and it is the one the first version of this fix did not cover:

| Step | What happened |
| --- | --- |
| 1 | the tab is open, holding `meta.deviceId = X` and `meta.deviceKeys = K` **in memory** |
| 2 | site data is cleared; the store is gone, the page and its module state are not |
| 3 | a profile is created without a reload → `getDeviceId()` answers from memory, `X`, and never writes a row. The room and its epoch-1 anchor are stamped `X` and signed by `K` |
| 4 | reload → empty store → a NEW id `Y` and a NEW keypair `K2` are minted |
| 5 | `room-info` compares roster owner `X` against `Y` → `isOwner: false`, `shared: true` → **"shared with you by its owner"**, with the Leave button |

Only that one profile, because every room created after the reload carries `Y`
and agrees with itself. `getDeviceKeys` had the same defect with a worse
consequence: the anchor in step 3 is signed by a key that was never persisted, so
`ownerPub` can never be verified again and every control op for that room is
refused.

**Fix.** Both resolvers now cache **only the in-flight read** (`WeakMap`, entry
dropped in `finally`) and re-read the meta row on every call. The double-mint
dedupe that the cache existed for is preserved — that is what the in-flight entry
and the re-read inside the transaction do — while a resolved value is never
treated as evidence about a store that may have been emptied underneath the page.
Cost: one `meta.get` per resolution, against a shelf that can prove it is its own.

**Evidence.** `rooms.test.mjs` "an identity wiped under an open page is re-minted,
not remembered": id and keypair, delete both rows (what a wipe leaves the running
page facing), then the id must differ, both replacements must be **persisted**,
and a room created afterwards must be owned by the id and key a reload will find.
It fails on the previous code at the first assertion — the id came back from
memory.

**The mechanism the screen hid.** The tab and the worker are
two `OwlshelfDB` handles over one database, and both mint: `migrate.ts` (tab,
during the v1→v2 upgrade) and `createRoom`/`room-info` (worker). Both could find
no row, both mint, one put wins — and the loser returned **its own** id anyway.
The room and its signed epoch-1 anchor were then stamped with the worker's id
while `meta.deviceId` held the tab's, so after the reload the owner's own shelf
no longer matched its own roster. `getDeviceKeys` always returned the stored
record for exactly this reason; `getDeviceId` was the one that did not.

**What persistence does and does not do.** The reporter's follow-up — "only after
enabling persistent storage permission now it works" — and then the correction
"previous deployed versions never asked for persistent storage to use indexeddb,
so it must mean some layer in owner storage required it" both landed on the right
answer: **`navigator.storage.persist()` is not a gate on IndexedDB**, and this
repo gates nothing on it (the only quota-aware code is `cmd.ts`'s
`QuotaExceededError` retry). A refused origin is *best-effort*, so its data can be
evicted under disk pressure — real, worth telling the user, and **not** the
reason a shelf that rendered its own roster appeared to belong to someone else.
What actually produced the reporter's session is the ghost-identity sequence
above — the wipe, not the permission — and the reload is the step that made the
divergence visible. Recorded here rather than re-derived later: do not "fix" this
by requiring persistence.

**Evidence.** `rooms.test.mjs` "a device keeps ONE id across contexts, and the
roster records it" — two handles on one database, started together, must agree on
one id, the loser must report `adopted`, and a room created afterwards must name
that same id as its owner. `worker.test.mjs` "an unreadable device id is reported
as unknown, never as a foreign shelf" — `deviceId: null` **with**
`identityUnknown: true`, `isOwner`/`shared` both false, and `identity-failed` in
the dev log.

**Not done:** a user-visible "your shelf is in best-effort storage" row. The ask
is now answered and logged; the panel is dev-only.

**The state this leaves behind is a succession case** — the room's `ownerPub` is a
keypair that no longer exists while the device still holds all the data, so content
keeps converging (`admitRemoteOp` has no roster check) and **authority is frozen**:
no admit, no revoke, no rotation, no rehome, and the ghost owner can never be
removed because only that missing key could sign the epoch that removes it. Written
up in `owlshelf-ownership-succession.md` §4.7, together with the two facts that
bound the fix: succession has to be arranged **while the key is alive**, and step
7's export does not restore ownership (it carries the room key, not the owner key).

**Implemented locally:** `Room.createdBy` (set by `createRoom`/migration staging,
**never** by `joinRoom`) + `RoomInfo.orphaned` computed in `host.ts` from three local
facts, rendered by the share dialog with `leaveRoom` as the only action and no
re-pair offer. Not an `syncErrors`/`syncHealth` status: that vocabulary answers
"how is syncing" from connection facts, and this must hold with the relay down.
`createdBy` is what separates "my identity was cleared" from "I joined and the
owner has not admitted me yet" — the latter also has this device off the roster, so
inferring it from ids or roster size would tell healthy new members their shelf is
broken. Rooms created before the field say nothing, which is the honest default.
Evidence: `worker.test.mjs` "a room whose creating identity is gone reports
`orphaned`, a joined one does not" (including the negative where a matching
`ownerPub` key exists) and the wipe test's `createdBy` assertion.

### 5.7 Export/import, mailbox, license tokens (step 7) — 7a container landed

§8.3, §3.2, §15.18. `LICENSE_VERIFY_PUBKEY` and `REVOKED_TOKENS_FILE` are
deliberately absent from `RelayConfig` (see its docstring) so the relay does not
imply it authorizes anything. They arrive with 7c-A (§5.15), together with the
store they gate — their absence today is the honest state, not an oversight.

**Step 7 is three products in one plan row** (export/import §8.3+§15.9, compaction
§15.2, paid mailbox §3.2+§15.18), and only the first is locally decidable. Split
and ordered accordingly — owner decision 2026-11-24 — with `fflate` as the ZIP
dependency (§15.9 specifies a ZIP with binary blobs and the project had no zip
library).

| Slice | Status |
| --- | --- |
| **7a — export container** | **landed**: `src/lib/exportFormat.ts`, 15 tests |
| **7a — exporter** | **landed**: `src/lib/backupExport.ts` — rows (tombstones included), referenced blobs via `collectExportBlobs`, provenance (`ownerPub`, `ownerDeviceId`), no op log / room key / device identity; sealed in the worker |
| **7a — importer `load`** | **landed**: `src/lib/backupImport.ts` — re-roots (fresh room id, fresh room key, epoch-1 anchor signed locally), rows re-materialised as baseline ops + outbox, blob content addresses verified, duplicate load refused; one transaction or nothing |
| **7a — importer `restore`** (room already here) | **landed**: `restoreBackup` in `src/lib/backupImport.ts` — re-materialises the archive forward (fresh-HLC `put`s, tombstones for live rows the archive lacks), behind the fourth control kind `reset`; one transaction or nothing. Authority is `mayAuthorizeReset`: owner **or** a device the owner marked `recovery` |
| 7a — UI | **landed**: export + `Restore into this shelf…` in the share dialog (`RestoreBackupPanel`), `Load a backup` on the profile list; "not backed up" sentence from `missing[]` |
| 7b — compaction base + the low-water rule | **built 2026-11-30**: `src/lib/snapshot.ts` (the record, stable-JSON digest, fold, `adoptSnapshot`, §15.7's trigger, `compactRoom`) **and** catch-up's `lowWater`/gap refusal (`catchup.ts`, `sync.ts`) — §5.13 |
| 7b — serving the snapshot, pruning, blob GC | **built 2026-12-14**: snapshot chunks ahead of the op chunks on `catchup-reply`, `acceptSnapshot` + `verifyRosterChain` (gate F's clause), pruning ON by default with the incremental fold, `src/lib/blobGc.ts` behind §15.11's verified-end-marker gate, a frame-safe `CHUNK_BYTES`, and a prune-invariant audit digest — §5.14 |
| **7c-A — the mailbox, no money** | not started; needs a staging relay. The store (ciphertext, TTL, dedupe by `[roomId+deviceId+authorSeq]`), stateless token **verification** against `LICENSE_VERIFY_PUBKEY` with an operator-held test key, client-side re-encryption on rotation, snapshot-or-refuse past the TTL, and the copy. **Not gate H** — see §5.15 |
| **7c-B — money** | not started; **gate H proper**, and not startable until 7c-A passes `RW-H1`. Token *issuance* as a service, the signing key's custody, refunds/chargebacks/revocation, lost-token recovery, support, ToS, SLA |

**The container, as built.** `header.json` plaintext (KDF params + salt, no
secret, and the only part readable without the password), `manifest.bin`,
`meta.json.bin`, `rooms/<id>/rows.json.bin`, `rooms/<id>/ops.jsonl.bin`,
`rooms/<id>/files/<hash>.enc`; PBKDF2-SHA256 at §15.9's 600 000 iterations;
AES-256-GCM with a fresh 12-byte nonce per entry; SHA-256 per section in the
manifest.

**One decision §15.9 does not state, recorded because it is load-bearing:** every
entry's AAD is its PATH (`room:<id>:rows`, `room:<id>:file:<hash>`, `meta`,
`manifest`). Without it, an attacker who can rewrite the ZIP swaps two rooms'
sections and every GCM tag still verifies — the archive would decrypt *cleanly*
into the wrong room. Test: "two rooms' sections cannot be swapped — the AAD is
what stops it". Related rigidities, all tested: an undeclared entry is refused
rather than ignored (an importer that skipped one would report success over an
archive it did not understand), a missing entry is refused by name, a cut-short
file is `truncated`, a newer `v` is refused before any decryption, and a wrong
password is deliberately indistinguishable from tampering because GCM cannot
tell them apart — one message, both causes.

**The rule the owner stated, now enforced in code (2026-11-24):** *"intention of
export is to backup and restore on other devices without relay node, so it should
not contain owner"*, followed by the question that settles the design: *"if that
profile disappears, how would the restored device be able to contact it?"*

**It could not — so a restore re-roots (owner decision 2026-11-24).** Authority in
this design is the owner's private key, pinned in the epoch-1 anchor (§6.7). On a
lost device that key is gone, no peer can reconstruct it, and the relay never held
it. A restore that kept the old trust root would therefore be exactly §4.7's ghost
state, reached by the *intended* path: readable, syncable with peers who still hold
the room key, and permanently unmanageable. A backup whose restore is unusable in
the only situation that motivates it is not a backup.

So an archive is a **data** backup, and the import mints a new room: fresh
`roomId`, fresh room key, fresh epoch-1 anchor signed by the **restoring** device,
rows and blobs carried over, a fresh op-log baseline. It is a **fork** and the copy
says so: peers still on the old room neither see it nor can be reached from it.

| Travels | Never travels |
| --- | --- |
| rows (tombstones included), blobs, profile name, and **provenance** (`ownerPub`, `ownerDeviceId`) so a restore can say *"this came from Dana's shelf"* without believing it | `deviceId`, `deviceKeys` — a second physical device with the same id and signing key; "restore from backup" would become "clone an owner" |
| | `roomKey` — the credential to the OLD room; a restore mints its own, and the old one would let a restored copy haunt a roster it is not on |

Refused at **both** ends (`EXCLUDED_FROM_BACKUP` + `assertNoDeviceIdentity`): a
writer handed any of the three is a caller bug, and a reader that finds one is
looking at an archive this app did not build. Test: "device identity is refused at
both ends", which also asserts provenance is **not** refused.

The manifest now declares its own `kind: "backup"`, and a reader refuses any other
kind **before** decrypting a section. That is the guard against a future
`room-snapshot` (7b, which restores *into* its room) being read as a backup and
silently forked — or a backup being read as a snapshot and stranded behind a trust
root nobody holds.

**What this leaves succession:** a backup is no longer a carrier of authority, so
`owlshelf-ownership-succession.md` §5.2's "same trust-root block in export" applies
to the snapshot/pairing carriers only. Restoring *into* the original room stays
unbuilt and is the case a recovery phrase or a named successor would make possible.

**Compression, and the order it has to happen in.** Owner note: *"should be
compressed blobs since we will never have to catch up to anyone since the backup is
always the source of truth"*. Correct, with one correction to the implementation:
compression happens on the **plaintext, before sealing**. A GCM ciphertext is
indistinguishable from random, so deflating after encryption costs CPU and saves
nothing — the naive order produces a "compressed" archive the same size as the raw
one. Each section is `deflate → seal → (zip level 0)`, and the manifest reports
`codec: "deflate"` plus the **plaintext** size and digest, so a digest keeps meaning
the data rather than the container. Test: 64 KiB of zeros must yield an archive under
half that.

**The hole the owner spotted, and how the re-root answers it.** *"there is a hole in
this logic since other devices have to rewind ops to get to restore point"*. In a
live room they cannot: HLC ordering is monotonic, cursors only move forward, and a
device that restored to T would be re-sent everything after T by the next peer that
still holds it — the restore would be undone by ordinary convergence. **A rewind is
not expressible in this synchronisation model, and it must not be faked.**

What a backup can do instead is **re-baseline**, which is exactly what re-rooting is:
the restored device becomes a new room whose ops start at the restore point, so there
is nothing to rewind *to* — the old history belongs to a room the new one does not
claim. Peers that should follow are re-paired into the new room and pull a full
catch-up from the restorer (empty cursor → the new room's baseline), which the
existing protocol already does. Peers that stay behind keep the old room and its
post-T edits; that is the fork, stated plainly.

**Consequence for contents:** a backup therefore carries **rows + blobs, not the op
log**. History is not part of a restore point — the re-root starts a fresh log at T,
and shipping the old `ops.jsonl` would only invite an importer to replay history that
belongs to a different room (and to rewrite `roomId`/`authorSeq` on every op, which is
a data corruption waiting to happen). `logMode` stays in the manifest because the
*snapshot* carrier (7b) still needs it; for a backup it is `"full"` by definition.

**Two import modes, decided by whether the room is already here** (owner,
2026-11-24): same `roomId` present → **restore** into it; absent → **load** the
backup as a new shelf (the re-root above, already contracted).

**Restore is not "clear then catch up".** Catch-up replays the op log, so a cleared
device that resets its cursor and syncs re-folds T+1…T+n and arrives exactly where it
was — there is no inverse op, because rows are LWW registers and the previous value
was never stored. What does work is **re-materialising the backup forward**: every row
from the archive becomes a `put` with a **fresh HLC**, rows the archive lacks get
explicit **tombstones**, and convergence does the rest — everything older loses on
HLC, so peers land on the restore point without any rewind primitive. The output is a
**high-water mark, not a time machine**: an edit authored before the reset loses even
if it arrived later; an edit made by a device that has not yet seen the reset survives
its own HLC. Clock skew widens that window, and the UI must say "restored to the
backup from <date>; changes made after that date were discarded" rather than implying
surgery.

**Authority: owner + named recovery devices, both able to sign.** A room-wide reset
is a control-plane action (it discards other people's work), so it cannot be open to
every key holder the way row writes are (§6.7). The rule is `mayAuthorizeReset(room,
deviceId)` — owner, or a member whose signed epoch carries `recovery: true` — and both
of those may produce the op. Consequences, in order:

1. **`reset` is the FOURTH control kind.** §6.4's union was closed at three
   (`roster-epoch`, `rotate-key`, `rehome`); the restore widens it deliberately rather
   than inventing a parallel channel, so one verifier (`verifyOp`) answers for every
   control op and a peer has one code path to trust. Signed body: `head ||
   u32be(epoch) || lp(sourceRoomId) || u64be(baselineAt) || lp(digest)` — *which*
   roster, *which* shelf, *when*, and *which bytes*, because a reset that named none of
   those would authorise "throw the room away" and leave every peer unable to say what
   replaced it.
2. **A recovery device may author, and that is the whole point of naming one.** The
   earlier note here said "owner-signed reset only", because the op did not exist yet
   and the safe thing to ship was the case with no new verifier. With `reset` built,
   restricting it to the owner would have made the `recovery` flag decorative: the case
   it exists for is the owner being gone, and a rule that only the owner can restore is
   a rule that fails exactly then. The check stays the same shape — the roster names a
   key, the device must hold it (`mintReset` refuses a store whose roster key it lacks).
3. **Verification happens before the write, and the write is one transaction.** `verifyControlOp`
   runs outside the transaction (an `await crypto.subtle` inside a Dexie tx commits it
   early), then `applyVerifiedControlOp` + the row ops + outbox + blobs + the reset
   record commit together — a refusal cannot leave a shelf that claims a baseline it
   does not have.
4. **A restore cannot fork the room.** `nextAuthorSeq` and the clock continue from
   where they were; the roster, anchor, `ownerPub` and `keyGen` are untouched. A
   restore replaces data, not who may write it (test: "restoring replaces the rows,
   tombstones what the archive lacks, and does not fork").
5. **Roster v2 is a dependency of two features, not one:** the `pub` field is what
   makes either named recovery devices *or* succession's root chain
   (`owlshelf-ownership-succession.md` §3) verifiable at all. It is landed, one
   encoding, no compatibility marker (owner decision 2026-11-24: no rooms were ever
   deployed on `feat/sync-core`).

**Blobs: compress only when it pays** (owner note, 2026-11-24: *"some of 7b parts
deal with compress[ed] blob[s] so we should do blob one first"*). Checking that against
the code turned up a real flaw in the first cut: media is **already compressed before it
reaches storage** — `capture.ts` downscales to ≤1024 px WebP q0.8 per §8.1 — so deflating
a photo again spends CPU to save nothing, and can grow it. The writer now measures first:
a section is deflated only when it beats the plaintext by a 64-byte margin, and the
manifest records `codec: "deflate" | "raw"` per section so the reader never guesses.
Test: 4 KiB of CSPRNG bytes (what a compressed image looks like to deflate) must come back
`codec: "raw"` and byte-identical; 64 KiB of zeros must still be `deflate` and shrink.

**Not yet honest about one thing:** the size warning (§15.9's ~200 MB) is wired,
but nothing yet says "not yet copied to another device" (§8.3's rule that sync
must never be marketed as backup). That belongs with the export *flow*, not the
container.

### 5.8 Relay gaps G1–G7 — full write-up in `backend/RELAY-GAPS.md`

A 2026-11-24 review of `backend/` against §9–§11, §13, §15.4 and §15.18 found two
P0s and five lesser gaps. G1 and G2 were REPRODUCED BY EXECUTION (live uvicorn +
real WS frames); G3–G7 are source-read facts about components that do not exist.

- **G1 (P0) — admission caps are TOCTOU.** `endpoint.py:137-146` checks the global
  and per-IP caps BEFORE the 8s `await websocket.receive_text()` at line 150 and
  never rechecks. Five concurrent handshakes were admitted with `global_cap=1`
  (`total=5`, one IP bucket) — the §9 ceiling is not a ceiling. Fix: reserve a
  slot before the await, release on every refusal path via one `finally`, and
  commit the reservation inside the post-handshake `admit()` block with no await
  between check and mutation. **Pin:** `test_admission.py::TestConcurrentHandshakeCaps`.
- **G2 (P0) — the mandated deployment topology caps the relay at three sockets.**
  `constants.py:79` defaults `trust_forwarded_for=False`; behind the §10.3
  cloudflared-in-pod topology every peer is loopback, so every user shares the
  `127.0.0.1` bucket and `conns_per_ip=3` applies to the whole relay. There is no
  `compose.yaml` (O3) to set the flag. Fix: check in the compose unit with
  `TRUST_FORWARDED_FOR=1`, document the flag, and add a loud startup warning.
  **Pin:** `test_forwarded_ip.py::test_distinct_tunnel_users_get_distinct_ip_buckets_by_default`.
- **G3 (P1) — §10.1's always-on abuse controls are absent.** Only a per-connection
  INBOUND token bucket exists; no per-room aggregate budget, global egress
  governor, per-IP churn throttle, or message shedding. Fix: named knobs +
  egress accounting in the writer; shed frames and reject new admissions under
  pressure, disconnect only on hygiene. **Pin:** `test_load_controls.py`.
- **G4 (P1) — O1–O4 ops unbuilt.** No `relay.toml`, no metrics (`/healthz` is the
  placeholder), plain-text non-rotating logs, and `endpoint.py:201-204` swallows
  every exception with no log line. Fix: structured JSON lines + rotation +
  loopback-only `/metrics` + `compose.yaml` + structured error event.
- **G5 (P1) — `moved` absent** (§15.4, §12.5). No operator-configured redirect;
  a relay domain cannot be decommissioned as promised.
- **G6 (P2) — byte-budget units contradict** §9 (2 MB/s) vs §10.1 (2 MB/min);
  the code follows §9. Recorded in §7.6; do not leave both sentences live.
- **G7 (P2) — runtime deps** ship the whole test stack despite the README's
  contrary claim; pydantic/dotenv/yaml/httpx are unused. Recorded in §7.7.

**Owning step:** 5 (Gates C/G).

**Status 2026-11-24 (after the fix pass): all seven closed; zero xfails.**

| ID | Closed by | Test that fails if it regresses |
|---|---|---|
| G1 | `RoomRegistry.reserve/settle/admit` + `endpoint._admit`/`_serve` (one `try/finally`) | `test_admission.py::TestConcurrentHandshakeCaps`, `::TestReservationLedger` |
| G2 | `RELAY_TOPOLOGY` resolver, default-trust + loopback guard, `compose.yaml`, `main.topology_note` | `test_forwarded_ip.py` (13 checks), `test_ops.py::TestTopologyNote`, `::TestComposeIsTheUnitList` |
| G3 | `EgressBucket`, `charge_egress`, `_deliver` shed path, `note_refusal` bans, `SHED_POLICY` | `test_load_controls.py` (17 checks), `test_backpressure.py::TestEgressAccounting` |
| G4 | `ops.load_config`, `logging_setup`, `/metrics`, `frame-error` log, `compose.yaml`, `Dockerfile` | `test_ops.py`, `test_logging.py` |
| G5 | `moved_target` + `_moved`, `[moved]` in `relay.toml` | `test_ops.py::TestMoved` |
| G6 | §10.1 amended to 2 MB/s, marked inline | `relay.example.toml` matches the defaults (test) |
| G7 | `requirements.txt` split, unused pins dropped | `test_dependencies.py` (7 checks) |

Two things the fix pass did NOT do, and they are Gate G's, not code gaps:

- **No measured numbers.** §11's capacity model is still a model. The relay now
  *exposes* the counters a measurement needs (`/metrics`), and the 10-connection
  single-room egress test is written down in `test_load_controls.py`'s docstring
  but not run — it needs a live relay under real traffic.
- **No real tunnel.** Four distinct buckets through cloudflared is asserted
  against a loopback proxy in tests, not against Cloudflare. The compose unit
  carries the flag, so the deployed default is right; only the proof is missing.

One deviation worth flagging rather than hiding: **`trust_forwarded_for` now
defaults to `True`**, where the review's own fix plan said "make the flag a
property of the deployment unit". Carrying it only in `compose.yaml` would have
left every non-compose deployment (a bare `python main.py`, the integration
harness, any container built from the Dockerfile without that env) on the
3-socket behaviour, and would have kept the G2 pin a `strict` xfail forever. The
loopback peer test is the actual boundary (§7.2), so the default is safe; the
compose file and `RELAY_TOPOLOGY` remain the explicit statement.

---

### 5.10 Roster v2 — per-device public keys (the prerequisite for two features)

**Status:** designed in this section, **shipped 2026-11-30** — the *Shipped* block at
the end of §5.10 is what the tree does, and it supersedes the compatibility plan below.
Owner decision 2026-11-24: *"we need to do the missing piece first so we know what we
are doing"* — this section is what "the missing piece" meant, byte for byte, because it
changes what a signature covers.

**Owner decision 2026-11-24: there are no users on `feat/sync-core`, so there is no
compatibility burden — "go wild".** Everything below that existed only to keep old
epochs verifiable is **deleted from the plan**, and the change becomes one format:

| Removed | Why it is no longer needed |
| --- | --- |
| the `format: 2` tag and the `0x01` marker byte | there are no v1 epochs in the field to keep verifying |
| "strict validation per format" (v2 must have keys, v1 must not) | there is no v1 to downgrade *to*; one encoding, one rule |
| the frozen-v1-anchor fixture as a compatibility test | nothing to be compatible with |
| the `signingRequired` epoch + grandfathered unsigned ops (§5.11) | there are no unsigned ops in any store; signatures can be required from op zero |

**The standing rule this sets (owner, 2026-11-24):** *"only data migration from v1 to v2
is required to preserve anything else can be modify to reduce complexity."* Compatibility
is owed to **user data** — the Dexie v1→v2 migration must carry rows forward (Gate A) —
and to nothing else. Wire formats, signed encodings, op shapes, roster records and the
export container have no deployed readers, so they may be simplified freely. From here
on, a proposal that adds a format tag, a legacy branch, or a grandfathered path to the
*protocol* has to justify itself, and "someone might still have an old dev database" is
not a justification — that database can be cleared.

**The distinction that must not be lost:** dropping *backward* compatibility is the
point; *forward* refusal stays. `v` and `kind` checks (`exportFormat.ts`,
`ExportError("version")`) exist so a **newer** writer cannot be half-read by an older
reader — that is not legacy support, it is what keeps the next format change safe, and
deleting it as "complexity" would be a mistake.

**What a member is, now:** `{deviceId, pub, role, addedAt}` with
`role: "owner" | "manager" | "writer" | "reader"`, encoded as
`lp(deviceId) || lp(pub) || lp(role) || u64be(addedAt)` in the same signed byte stream
as today (`canonical.ts:334-343`). `pub` is **required**, so every verifier has a key per
member — which is what makes roles, named recovery devices and the queue claim checkable
at all.

**The one thing that is still hard, and it is not encoding:** admission must pin the
candidate's key. `admitDevice(roomId, targetDeviceId)` currently learns only an id from
presence, so it cannot fill `pub`. The v2 admit therefore needs the candidate to
**prove** the key it offers, before the owner signs it into an epoch:

- candidate → owner: `{deviceId, pub, sig}` where `sig` covers `roomId || epoch ||
  nonce` with that key;
- the owner verifies `sig` against the offered `pub`, **then** mints the epoch;
- without the challenge, an attacker names a victim's `deviceId` with its own key and the
  owner signs a substitution into the roster.

**Tests this owes (one commit, not a sequence of half-migrated steps):**

| Test | What it pins |
| --- | --- |
| a member without `pub` cannot be encoded | the field is structural, not optional |
| owner member's `pub` must equal `room.ownerPub` | self-consistency, not just shape |
| an admit whose signature does not match the offered `pub` is refused with zero materialised change | no key substitution |
| a `reader`'s row op is quarantined by every peer; a `writer`'s applies | role enforcement, once op signatures land (§5.11) |
| a `manager` may admit/revoke but may not rotate or rehome | management is not ownership |
| a recovery-role member's reset control op verifies; a `member`-role one does not | §5.7's chosen authority |

**Order:** (1) types + encoding + every member-construction site in one commit, with the
suite green; (2) the signed admit handshake; (3) roles in the reducer along with per-op
signatures (§5.11 — roles are advisory until authorship is provable); (4) recovery-role
authority for the in-room restore; (5) succession's root chain, which needs the same
field.

**Why it stops here for now:** it changes the bytes a signature covers *and* the shape of
every member. A half-applied version looks green while writing epochs that cannot verify
— and unlike the compatibility plan, there is no v1 fallback to catch it.

**Why it is a prerequisite.** `RosterMember` is `{deviceId, role: "owner" | "member",
addedAt}` (`stores.ts:193`) and `ControlRosterMember` mirrors it (`canonical.ts:251`).
Every control op is verified against `room.ownerPub` **only** (`control.ts:217-239`), so
nothing can check a signature by anyone else. That blocks:

- **Named recovery devices** (the chosen authority for an in-room restore, §5.7): the
  rule is "owner *or* a device named in the roster", and there is no key to check the
  second half against.
- **D-d's queue claim** (`owlshelf-ownership-succession.md` §4.8): "device X is next in
  line" is only checkable if X's key is pinned.

**What the signed bytes are today** (`canonical.ts:334-343`):

```
head("owlshelf/v1",0x00,"control",0x00, kind, 0x00, roomId, 0x00, signerDeviceId, 0x00)
u32be(epoch) || u32be(memberCount)
per member, sorted by deviceId bytes:  lp(deviceId) || lp(role) || u64be(addedAt)
```

Adding `pub` unconditionally changes those bytes for **every** epoch, including the
anchors already stored in the field, so every existing room's anchor would stop
verifying. That is not a migration; that is a break.

**The compatibility rule, and why it is safe:**

1. `ControlRosterMember` gains an **optional** `pub`, and an epoch becomes v2 when the
   body carries `format: 2`. v1 bodies keep the encoding above *unchanged*, so existing
   anchors verify for ever with no re-signing.
2. A v2 body's signed bytes start with a **format marker byte `0x01`** inserted after the
   head, before `lp(kind)`-style fields. This is deliberately *not* in the same shape as
   any v1 field: v1's next field is a 4-byte big-endian length, so a leading `0x01` makes
   the first four bytes `0x01000000` — a 16 MiB length, which no valid v1 payload can
   produce. **The two encodings cannot collide**, so "try v1, then v2" is not a downgrade
   attack; it is a parse, and only one of them can succeed.
3. **Strict validation per format**: a v2 epoch must carry `pub` on **every** member and a
   v1 epoch must carry none. Without that rule, an attacker could strip the keys and
   present a v2 member set as v1 — the very downgrade the marker exists to prevent.
4. `verifyEpoch`/`applyEpoch`/`adoptEpoch` also assert **self-consistency**: the member
   with `role: "owner"` must have `pub === room.ownerPub`, or the epoch names an owner it
   cannot authenticate.
5. Upgrading is an ordinary owner-signed v2 epoch, so no data migration and no re-pair
   for members — the same mechanism that already adds a member.

**Where the key comes from at admission** (the second half, and the part that is *not*
just encoding): `admitDevice(roomId, targetDeviceId)` today learns nothing about the
target but its id, from presence. A v2 admit must pin a key, so the candidate has to
present one, and the owner must verify it *before* signing it in:

- the candidate replies to a roster request (or joins) with `{deviceId, pub}` **plus a
  signature over a challenge** (roomId + epoch + a nonce) made with that key;
- the owner verifies the signature against the presented `pub`, then mints the v2 epoch;
- without the challenge, an attacker could name `deviceId` with their own key and the
  owner would sign a substitution.

**Tests this owes, before it is called done:**

| Test | What it pins |
| --- | --- |
| a v1 anchor (fixture, bytes frozen) still verifies | no break for rooms in the field |
| a v2 epoch verifies, and the same body **without** `pub` is refused | strictness, no silent downgrade |
| a v2 body re-labelled v1 is refused, and a v1 body re-labelled v2 is refused | the marker is disjoint in both directions |
| the owner member's `pub` must equal `room.ownerPub` | self-consistency |
| an admit with a signature that does not match the presented `pub` is refused with zero materialised change | no key substitution |
| a recovery-role member's control op verifies; a *member*-role one does not | the authority rule, once it exists |

**Order:** (1) the field + both encodings + strict validation + tests above, with nothing
yet requiring `pub`; (2) the signed admit handshake; (3) recovery-role authority for the
in-room restore; (4) only then succession's root chain, which needs the same field.

**Why it stops here for now:** this changes the bytes a signature covers. A half-applied
version — a field added, an encoding updated, verification not yet strict — would look
green while accepting epochs it should reject, and every room minted in that window
carries the flaw. It gets a full sitting, starting with the frozen v1 fixture so the
compatibility claim is executed rather than argued.

#### 5.10.1 Shipped — the authority table, the handshake, and what is not built

**Shipped 2026-11-30.** One encoding, no format tag and no marker byte: the compat
plan above (optional `pub`, `format: 2`, dual parse) was superseded by the owner's
2026-11-24 decision that no room was ever deployed on this branch. One encoding now,
and it is checked structurally everywhere.

*The member.* `{deviceId, pub, role, addedAt, recovery?, name?}`, signed as

```
lp(deviceId) || lp(pub) || lp(role) || u64be(addedAt) || u8(recovery ? 1 : 0)
  || u8(name ? 1 : 0) [ || lp(name) ]
```

after the same `control` head as before. `pub` is REQUIRED, `role` is one of
`owner | manager | writer | reader`, and `recovery` is a flag, not a fifth role.
`checkMembers` (`roster.ts`) is the single structural gate: the mint, the QR parser
(`pairing.ts`), `readControlOp` and the adopt path all call it, so a list one accepts
cannot be one another refuses. It refuses a missing/short `pub`, a retired `member`
role, a duplicate `deviceId`, a non-boolean `recovery`, and zero-or-two owners.

`SignedEpoch` also records `signer`. That is new and load-bearing: once a manager may
sign, "the anchor's owner signed it" stopped being safe to assume, and
`answerRosterRequest` re-broadcasts a head by rebuilding its signature input — with the
wrong `signer` every peer would reject it. The QR does not carry the field; epoch 1 is
owner-signed by construction, so `pairing.ts` derives `signer` from the anchor's owner
row and additionally requires it to equal the fragment's `o` (a fragment whose halves
disagree is `bad-anchor`, before any signature is looked at).

*Who may sign what.*

| Op | Who | Verified against |
| --- | --- | --- |
| `rotate-key`, `rehome` | owner only | `room.ownerPub` |
| `roster-epoch` | owner, or a manager inside `authorizeEpochChange` | `room.ownerPub` for the owner; the current roster's `pub` for a manager |
| the INVITE (`mintJoinFragment`) | owner or manager | `canMintRoster`: the actor's roster row must carry the key this store holds |
| `reset` (the in-room restore, §5.7) | owner, **or** a member with `recovery: true` | `room.ownerPub` for the owner; the current roster's `pub` for a recovery device (`mayAuthorizeReset`) |
| anything else | nobody | the union is closed at these FOUR (this row used to say three: `reset` was added for 7a's restore) |

Minting is not a signature — the fragment carries epoch 1, which the OWNER signed —
but it hands out the room key, so it is an authority and it is checked in the WORKER
(`pairing-mint`), not only in the dialog. A manager may hand out an invite because it
could already admit a writer/reader by signing an epoch: withholding the invite would
hide a control without removing the capability. What it still cannot do is unchanged —
a manager-signed epoch cannot name another manager, so a device that joins from a
manager's invite lands as a plain writer, and the dialog says so. A plain writer/reader
holds the key and still may not mint (`mint-not-authorized`).

A manager-signed epoch must leave the owner row untouched (id, key, `addedAt`,
`recovery`), change nobody's `pub`, flip nobody's `recovery`, involve no role change
that touches `manager` or `owner`, add only a plain `writer`/`reader` with no recovery
flag, and remove only a plain writer/reader. Recovery devices and managers are the
owner's to remove. The rules are one pure function (`authorizeEpochChange`) called at
the MINT (so a UI bug throws) and again at APPLY inside the transaction (so a
hand-signed op is refused where it would have landed). The tests do both: a
hand-forged manager promotion is `not-authorized` and the epoch does not move.

New reject reasons, because the old ones were a lie for these cases:
`bad-member`, `not-authorized`, `owner-changed`, `owner-key-mismatch` on the control
path; `key-mismatch` and `cannot-remove-the-manager` on the room path.

*Removal without rotation is a first-class outcome.* `rooms.ts`'s `removeMember`
mints a roster-epoch and nothing else; its result carries `rotated: false`, the
worker's `pairing-revoke` branches on the actor's role, and `PairingReply.rotated`
tells the dialog which sentence to show. `revokeDevice` stays owner-only and still
rotates. A manager's removal is stated honestly in the UI: the device leaves the list,
its copy of the key still opens the room, and only the owner can change that. The
confirm step's copy therefore differs by role — one boolean apart, worlds apart.

*Devices have NAMES, and the names are signed* (2026-11-30). A device id is a UUID
and showing one to a person is a dead end, so `RosterMember.name` carries a human
label inside the signed epoch:

- **Self-asserted, then owner-signed.** A joining device puts its name in its CLAIM
  (see below); the owner copies it into the epoch it signs. Renaming anybody else is
  an epoch edit through `setMemberName` (`rooms.ts`), authorised by
  `authorizeEpochChange`: self always, owner anyone, manager only the writer/reader
  rows it can already remove. A plain member renaming ITSELF cannot sign an epoch, so
  the name is stored in `meta["deviceName"]` and the reply carries `op: null` rather
  than claiming a broadcast that did not happen.
- **Where the first name comes from.** `deviceName.ts` mints and PERSISTS a coarse
  platform label ("iPhone", "Windows PC", "This device") on first use; a name that
  changed when the browser updated its user agent would silently rewrite the roster.
  `resolve()` in `rooms.ts` reads it, so `createRoom`'s anchor row and every
  `setDeviceName` agree.
- **Normalized once, at the mint.** `normalizeDeviceName` trims, collapses inner
  whitespace and bounds the text to 48 characters; `checkMembers`, `readControlOp` and
  the QR parser refuse anything un-normalized instead of silently rewriting signed
  bytes. Two devices normalizing the same text differently would be a signature that
  verifies on one and fails on the other — this was a real failure while building it
  (`pairing.ts`'s anchor reader dropped the name and every named invite said
  `bad-sig`).
- **A name grants nothing.** It is a label inside a list whose roles and keys are
  checked; nothing authorises on it.
- **UI.** The share dialog shows `name`, falling back to eight characters of the id
  (with the full id in the tooltip) and an `unnamed` marker, and offers Rename inline.

*Role edits are epochs too* (`setMemberRole`, `rooms.ts`). Owner: any of
`manager | writer | reader` plus the recovery flag on anyone but itself. Manager:
writer ↔ reader only, and never on another manager, the owner, or a recovery device —
the same boundary as removal, so a manager cannot manufacture a peer it could not
remove. Two rules are absolute and live in `authorizeEpochChange`, not in the dialog:
**the owner row is immutable except for its name** (handing the shelf to another
device is succession, not a dropdown — `owner-changed`), and **nobody edits its own
role**. The dialog mirrors these to decide whether to draw a `<select>`, but the
worker refuses independently; every refusal is a named reason, never a silent no-op.

*Admission is a signed claim over a nonce* (`sync.ts`). The owner/manager issues
`roster-challenge { roomId, nonce }` on the `control` envelope; the candidate answers
`roster-claim { roomId, deviceId, pub, epoch, nonce, name?, sig }`, signed over

```
"owlshelf/v1" || 0x00 || "roster-claim" || 0x00 ||
lp(roomId) || 0x00 || lp(deviceId) || 0x00 || lp(pub) || 0x00 ||
u32be(epoch) || lp(nonce) || u8(name ? 1 : 0) [ || lp(name) ]
```

— a domain of its own (`canonical.ts`'s `rosterClaimSignatureInput`), so a claim can
never be replayed as a control op. The nonce is single-use (deleted before the
signature is checked, so a failed attempt burns it), TTL 60 s, capped at 32
outstanding, and bound to the connection that asked and to the peer it was issued to.
`admitDevice(roomId, { deviceId, pub })` then refuses a `pub` that differs from an id
already on the roster (`key-mismatch`): admit can add a device, never re-point one.

*Built since this was written.* The in-room restore's `reset` control op (7a
`restore`, §5.7) — the fourth kind in the union above. `mayAuthorizeReset(room,
deviceId)` is the predicate both the minter and the verifier use: owner OR
`recovery === true`. A `reset` is NOT in the op log; it travels on the `control`
envelope like every other control op, and the DATA effect is carried by the ordinary
row ops the restore emits with fresh HLCs (§5.6's note on control ops in the log still
holds). **The offline case is closed for `reset` specifically**, because this is the one
control op whose absence is invisible in the data: the rows converge either way, so a
peer that missed the broadcast would show a restored shelf with no record of who
authorised it. `room.reset` therefore keeps the signer's `sig`, which makes the record
`resetRecordOp()`-able — and `sync.ts` asks on every presence change
(`reset-request`, answered only when the asker's `baselineAt` is older), exactly as it
already asks for the roster head. The receiver re-verifies the signature it is handed
(`applyControlOp`), so any holder can answer and the restorer does not have to be online.
Best-effort in the same sense as the roster: a room where nobody who saw the reset
survives cannot be repaired, and no protocol can invent a signature it never received.
Still open: role enforcement in the row path waits for per-op signatures
(§5.11) — a `reader`'s write is still applied today. The role is recorded now so that
day needs no format change.

*Tests.* `harness/suites/rosterV2.test.mjs`, 20 checks: the encoding refusals, the
owner-key pin, a signed body covering role/key/recovery, the manager delta rules at
both mint and apply, a writer's valid signature carrying no authority, removal with
`rotated: false` and a byte-identical key, `canManage` vs `mayAuthorizeReset`, claim
mint/verify and shape refusals, key substitution refused with the original key still in
place, and one end-to-end run of two real engines over the in-memory relay (challenge
→ claim → epoch → both rosters, pubs included). Three more since 2026-11-30: the role
matrix at both mint and apply (owner sets any; a manager flips a plain member and is
refused on a manager, the owner row, recovery and its own role, with no epoch minted),
the name being signed and readable (a tampered name is `bad-sig`; a writer naming
itself stores locally with `op: null`; the bounds refuse empty and 49 characters), and
the claim carrying a name into the owner-signed epoch. The worker's two requests are
covered in `harness/suites/pairing.test.mjs` ("role and name reach the roster through
the worker"), including a non-member's refusal.

`reset` — the authority the recovery flag exists for — is now exercised end to end in
`harness/suites/restore.test.mjs` (10 checks): the signed body's field refusals; a writer
refused at the mint, refused again as a forged op, and refused by `restoreBackup` with
no row and no reset record written; the owner's reset applied once with a re-delivery
`stale`; a **recovery device** signing its own reset after the owner's data was only
ever signed by the owner; the stored `sig` rebuilding into an op the verifier accepts
and refusing a doctored date or digest; a restore performed with NOBODY connected,
after which a peer that comes online later learns the record on presence and ends up
with a byte-identical `sig`; and two real engines where the baseline wins over a peer's
later edit.

*Dev rooms.* A room whose anchor predates v2 fails `checkMembers`, so `repairOne`
re-anchors it (dropping members that cannot be signed into a v2 epoch — a pre-v2
member has no key, so there is nothing to carry). That is a repair, not a migration:
`feat/sync-core` never shipped, and a room whose v2 anchor is intact but whose owning
device is gone still needs its store cleared.

### 5.12 The legacy migration is DROPPED (revised 2026-11-24)

> **REVISED — this section's body records the earlier "keep the migration" decision and is
> superseded.** Once `main` was actually read, the source turned out to be the **demo** app:
> raw `inventoryDB`, one `items` store, `{id, name, condition: number, description}`, seed
> already removed on `feat/no-demo-seed`, and `condition` with no v2 equivalent. Migrating
> it means inventing a mapping to carry demo rows. Owner: *"it is a good desition to drop
> the migraation it remove alot of test cases and part of the code which is redundent
> before."*
>
> **Replacement (runbook: `owlshelf-next-work.md` Part 1):** never read `inventoryDB` as
> data, never delete it; on first run detect it, say plainly it cannot be carried over, and
> offer a **JSON dump** of `store.getAll()`. Disclosure is what keeps "we did not migrate"
> from being "we silently lost it", and it needs no mapping, no staging, no resumability.
>
> **Removed:** the legacy reader, the `condition` mapping, the staging engine
> (`migrate.ts` ~600 lines), the `migrateStaging` store, the idmap and `SEED_REMOVED`
> manifest, the migration wizard, **171 migration-smoke checks**, and most of Gate A.
> Deletion lands in its own commit after the notice path is green, so the "remove legacy"
> diff is never mixed with the "add a dialog" diff.

**Decided, against the simplification.** The owner reported real visit statistics and
judged that nobody actively uses the pre-Dexie/v1 design — which matches spec-gaps **W1**
(`inventoryDB` never existed in any browser) — and then chose to **keep the resumable
v1→v2 migration anyway**. Recorded so the question is not re-litigated every time someone
notices that `migrate.ts`, `migrateStaging`, the migration wizard and its 171 smoke checks
are the largest remaining block of legacy machinery in the frontend.

The reasoning that survives the choice: the failure mode of a speculative deletion is a
user's data vanishing on an upgrade nobody tested, and the cost of keeping it is code
volume. Code volume is the cheaper mistake.

**Shipped (2026-11-25).** The replacement above is now code, not policy:

- `src/lib/legacyNotice.ts` — detect + JSON dump, READ-ONLY. It never upgrades,
  writes or deletes; `indexedDB.databases()` is tried first because a versionless
  `open()` would create an empty database merely by looking.
- `src/components/layout/LegacyDataNotice.tsx` — one dialog on the profile
  list, downloadable bytes, a footer link after dismissal.
- Deleted in the same sitting, in its own commit: `src/lib/migrate.ts` (628
  lines), the `migrateStaging` store and `StagedRow`/`MigrationProgress` types,
  `META_KEYS.idmap`/`migrate`/`seedRemoved`, the v2 upgrade's legacy detection
  and its `meta.migrate` record, the demo-seed `populate` and
  `src/data/mockItems.ts`, and `Room.migration`.
- Tests: `harness/suites/legacyNotice.test.mjs`, 4 checks, including the two
  traps the earlier draft hung on (every handle closed; a delete raced against a
  hard timeout).

**What the roster-v2 paragraph used to say is moot.** `migrate.ts` no longer
exists, so it is not a member-construction site and the 171 smoke checks are not
a regression net for anything. Roster v2's sites are `rooms.ts` (`createRoom`,
`joinRoom`, `admitDevice`, `revokeDevice`, `repairOne`) and `roomShare.ts`;
their assertions are in `rooms.test.mjs` / `roomShare.test.mjs`. The smoke
script is deleted with the engine — see §5.-2 for the Gate A re-read.

### 5.13 7b — the compaction base (2026-11-30)

`src/lib/snapshot.ts` exists and executes: 7 checks in `harness/suites/snapshot.test.mjs`.
What it settles, and what it deliberately leaves, in the order the decisions were forced.

**A snapshot is the state after the COVERED PREFIX, not the live state.** The live rows are
the state after the whole log, tail included; a snapshot built from them would make
"snapshot + tail" apply those ops twice, and the error would only appear on the device that
adopted it. So `buildSnapshot` FOLDS the covered ops — and it folds them with
`applyOpToRow`, a pure extraction of `reduceOp`'s winner decision (`reduce.ts`), because a
second implementation of the total order is a snapshot that can disagree with the room it
came from.

**The digest is over a key-SORTED serialisation.** `JSON.stringify` preserves insertion
order, and a row read back from IndexedDB does not promise the order it was written in, so
two devices with identical state could produce two digests and a receiver would reject a
correct snapshot. `stableJson` sorts recursively; `verifySnapshot` recomputes and refuses
before materialising anything.

**Adoption is a merge, never a bulk overwrite.** This device may hold rows the snapshotter
never saw — its own newer edits — and `put`-ing over them is the ghost state the plan keeps
naming. Per row the stored `winner` decides, and the snapshot's `cutoffs` only move a cursor
FORWARD.

**Pruning was off until serving existed — and it is now ON** (§5.14). `compactRoom` deletes
what the snapshot covers, because catch-up can SERVE that snapshot: a peer whose cursor is
below a cutoff gets "snapshot at K + ops above K", or an honest refusal. Before the serving
half this defaulted to false, since deleting the ops would have handed that peer a range that
looks contiguous and is not — §15.2's one prohibition. `keepOps: true` remains for a caller
that wants the log itself (a replay-based export or migration); it is stated separately from
`prune` because they answer different questions.

**Two findings the tests produced, both worth keeping:**

1. **The room's profile row is not in the log.** `createRoom` writes it directly (no
   `winner` column) so the room is usable before its first op; folding the log alone dropped
   it, and "snapshot + tail" diverged from the log for every room. The snapshot now carries
   rows the log does not describe verbatim, and adopts a winner-less row only into an EMPTY
   slot (it cannot be ordered against a peer's copy). The deeper fix — a baseline
   `putProfile` op at create, the way `backupImport` mints one — changes the op log of every
   new room, so it is its own decision, not a side effect of compaction.
2. **The room's profile row should be a baseline op, and that is deferred with its cost
   measured.** On inspection the fix is not local: it changes the invariant "a fresh room
   has no ops", and 29 harness call sites assert around it (`authorSeq === 1` for the first
   command, `nextAuthorSeq === 1` on a fresh room, op counts in `snapshot.test.mjs`), plus
   it interacts with `decideAck` for a room with no peers — a brand-new shelf would carry a
   pending entry it cannot clear. It also fixes a real product gap: a joiner currently has
   no way to learn the owner's shelf NAME (it is not in the QR and not in any op until the
   owner renames), so it shows a default. That makes it worth doing, in its own sitting,
   with those tests updated deliberately — not as a side effect of compaction.
3. **`adoptSnapshot` must re-read the room, not write the caller's copy.** The first version
   wrote the `Room` it was handed; a local mint in between made that copy stale, rolling
   `nextAuthorSeq` back, and the next mint reused an `authorSeq` and hit the ops store's
   unique index (the suite said "mint collided 3×"). Only `cursorIn` is adopted now, merged
   onto the record as it is inside the transaction.

**The low-water rule — the prerequisite for pruning, and a hole it closed on its own.**
`CatchupEnd` now carries `lowWater`: per author, the lowest `authorSeq` the responder can
still deliver. Two consequences, and the second was a defect before compaction existed:

- A responder that cannot cover the range contiguously answers with an EMPTY range plus
  its `lowWater`, instead of a range that merely starts late. The collector judges that
  against the cursors the request was made with and returns `gap`; nothing is adopted, no
  cursor moves, and the room goes to `attention` — never `synced`, and not `waiting-peer`
  either, because no retry against that peer can succeed.
- A store that answered from seq 5 for a device at cursor 0 used to hand over a range that
  verified and then moved that cursor to 5. `advanceCursor` cannot see a hole it is never
  told about; only the responder knows. Pruning would have created this state on purpose;
  a quarantine (`advanceCursor` steps over quarantined slots) can create it by accident.

`lowWater` is REQUIRED: a marker without it is a gap, not "I can serve from 1" — the
lenient reading is the assumption the field exists to stop making, and no peer is deployed
to be compatible with. Cost of the strictness: six hand-built markers in `catchup.test.mjs`
and one in `sync.test.mjs` gained the field.

**The copy is not finished.** `attention` had one cause (a pending rotation notice) and one
sentence: "This shelf has a pending notice". The gap gives it a second cause with no notice
to open, so `syncErrors.ts`'s fallback now names both. A dedicated reason field on the
status event would let the gap say "this shelf is missing history no device can supply —
restore from a backup or ask for a fresh invite"; that is a UI/protocol change, recorded
here rather than smuggled in.

**A refusal is about ONE peer.** `requestCatchup` fans out on purpose, so one member's
truncated history says nothing about the member beside it. The engine therefore keeps a
`refusedServers` set: a `gap` answer removes that connection from the round and re-requests
the rest, and `attention` is reached only when none are left. The set is cleared on every
presence change, because a peer that gains history (a restore, a reload from a fuller copy)
must be asked again. Without this, the first peer to answer decided the room's verdict —
which is a worse bug than the silent one the low-water rule replaced.

**`compactRoom` refuses to rewrite an unchanged prefix.** A snapshot is a pure function of
its prefix, so a prefix that has not moved is identical state — and with pruning still off,
the log stays past the tail forever, which would have made every app open and every `synced`
fold the whole log and move `createdAt` for nothing. `sameCutoffs` short-circuits it
(`reason: "already-current"`). This is a consequence of the "pure function" property, not an
extra rule: the trigger and the identity agree by construction.

**Pruning keeps a pending op.** `drainOutbox` resolves each opId and skips a miss, so
deleting an op whose outbox entry is still `pending` strands that entry forever. `prune`
now takes only ops with no entry or a non-pending one, and deletes the acked/dead entries in
the same transaction. `CompactResult.pruned` still reports whether anything went.

**The trigger lives in the worker** (`host.ts` `maybeCompact`): on `room-add` (app open) and
on `synced` (what §15.7's "after each catch-up completion" reduces to — the only moment this
device knows it has everything a peer can give). It re-checks the trigger itself, runs one
compaction per room at a time, and swallows failures: a compaction that cannot run is not a
sync failure. It is a WRITE, so it could not live in `syncRuntime`.

**`attention` now carries a reason** (`SyncNotice = "rotation" | "gap"` on the status event,
through `syncHealth` into `healthOf`). The gap's copy is its own: "This shelf is missing
changes that no connected device still has. Restore it from a backup, or ask for a fresh
invite from a device that has them." — both of those paths exist (§5.7's restore, and the
invite). An `attention` with no single cause (two responders disagreeing) keeps the older,
vaguer sentence, which is the honest one there.

**DECIDED — the trust-root field stays out of the snapshot.** The argument for naming a
format field early is that changing it later hurts. That applies to a backup archive, which
a user keeps and restores years later; it does not apply here. A snapshot is transient: one
per room, rebuilt by compaction, never handed to a user, and its store is keyed by roomId so
a version change replaces it wholesale. `SNAPSHOT_VERSION` exists for exactly that bump.
Guessing a `TrustRoot` shape before succession's design (D-a…D-d) is expressed as a record
would be the expensive mistake, not the deferral.

**Not built in this slice:** serving snapshot + tail over catch-up and blob GC — both landed
afterwards in §5.14.

### 5.14 7b — serving the snapshot, pruning, and blob GC (2026-12-14)

The half that makes compaction safe: +16 checks (client 561 → 577) — `catchupSnapshot.test.mjs`
(9 new), `blobGc.test.mjs` (5 new), the engine-level adoption test in `sync.test.mjs`, the
prune-invariance regression in `audit.test.mjs`, and `snapshot.test.mjs`'s compaction test
rewritten around the new default (8 checks either way).

**The wire shape reuses the chunk stream instead of adding an envelope.** A snapshot rides
`catchup-reply` as `snapshot: {chunkNo, chunks, digest, data}` chunks placed BEFORE the op
chunks, with ONE continuous `chunkNo` across both. That makes "the base arrived before the
ops that sit on it" the same guarantee as "chunks are strictly ordered", which the collector
already enforced, and it needed no new envelope kind, no new election, no new timeout. The
end marker names the snapshot (`end.snapshot.digest`) and the receiver refuses a reply where
the marker and the bytes disagree — a responder that shipped snapshot bytes it does not name
is a responder that changed its mind mid-transfer.

**The boundary is `max(cursor, cutoff)`, computed independently on both sides.** The
responder serves ops strictly above it and refuses when its lowest deliverable op is above it
too. The requester recomputes the same pair from the VERIFIED snapshot (never from the
marker's number) and reaches the same verdict. That single expression replaces the old rule
`lowWater > cursors[author] + 1`, of which it is the `cutoff = 0` special case — and it is
what separates "your prefix is gone" (fine, here is the state) from "there is a hole above
the snapshot too" (still a refusal, still `attention`). A test asserts the second case, or
bridging the prefix would have made the refusal unreachable and traded one silent gap for
another.

**Ownership is verified through the epoch chain — gate F's clause, now executable.**
`acceptSnapshot` parses, recomputes the digest, and only then checks `payload.rosterChain`
against the room's pinned `ownerPub` (`roster.ts` → `verifyRosterChain`): every epoch's
signature against the pinned key, the owner's deviceId taken from the ANCHOR so no epoch can
move the owner, and an epoch whose number equals the anchor's required to be the anchor
itself, byte for byte — a foreign epoch 1 is another room's genesis wearing this room's id.
Order matters: reversing it would materialise a room's worth of rows and then ask whether it
should have. A room with no pin (pre-step-6) refuses (`unknown-anchor`) rather than adopting
a chain it cannot judge; that refusal is honest and, since this branch was never deployed,
costs no real room anything.

**A finding that would have broken the first real compaction: the fold must be INCREMENTAL.**
With pruning on, a second `compactRoom` reads a log that no longer starts at seq 1, so
"fold the covered ops" folds the last few edits and silently produces a snapshot of
nothing else — a snapshot that deletes the room. `compactRoom` now folds only the ops the
previous snapshot did not cover, ON TOP OF its rows (`FoldInput.seed`), and merges the
cutoffs rather than replacing them. Bonus: each run replays only the increment, so
compaction stays cheap on a long-lived room. The previous snapshot is verified before it is
used as a seed, because a corrupt row would otherwise be carried into its replacement.

**A finding about the relay, which applies to ops too.** `catchup.ts`'s `CHUNK_BYTES` was
`512 * 1024` — the frame cap itself — while a sealed body is base64'd once and a row payload
is JSON whose every `"` doubles before that. A 512 KB op chunk was therefore a ~900 KB frame,
which the relay DROPS at the protocol layer (`frame_cap`, `endpoint.py`), not fragments: the
collector sees a missing `chunkNo` and the session restarts forever on a room it can never
fetch. It was latent while chunks stayed small and became load-bearing the moment a
multi-hundred-KB snapshot shipped. `CHUNK_BYTES` is now derived (`FRAME_CAP * 0.4` ≈ 205 KB)
and `catchupSnapshot.test.mjs` seals a worst-case chunk at exactly that size and asserts the
frame fits — the same discipline `blob.ts` already used, for the same reason.

**Blob GC lands behind §15.11's gate** (`src/lib/blobGc.ts`). Reachability is the union of
rows, retained ops and the snapshot's `mediaRefs`, plus a `held` set the caller supplies; the
sweep is floored at once per 24 h per room with the floor written only after a success, so a
throw retries at the next opportunity. The gate's first half is the CALLER's: `host.ts` runs
it from a new `onCatchupComplete` hook, which `SyncEngine` fires only when a collector
reached a verified end digest AND cleared SETTLE. Keying it off the `synced` status instead
would have fired on a shelf nobody shares, where no digest was ever verified — the same word,
a weaker claim. `held` comes from `SyncEngine.activeTransfers()`, the one registry in the tree
with real producers; the three readers that materialise bytes before their first yield need
no hold, which is stated in the module rather than left to be rediscovered.

**A second finding, and it would have made `attention` permanent: the audit digest counted
stored ops.** `localAuditDigest` digested the rows plus a per-author count of the ops in
`ops` (audit-4 R4-P2-5's log-shaped input). Pruning invalidates it: one device that compacted
holds 200 of an author's 20 000 ops and one that has not holds all 20 000, so two converged,
healthy devices produce different digests with identical high-water marks — which is rung 2's
signature (`rebuild`), raised on every audit, i.e. every ~5 min, forever. The input is now
the per-author ADOPTED depth (`adoptedByAuthor`, the same map the message already carried as
`highWater`), which is what rung 2 was always trying to compare: "how much of this room do I
know", not "how much can I still serve". The redundant `counts` field is gone from the
`audit` body rather than kept alongside a map it duplicated, and `audit.test.mjs` gained
"pruning the log does NOT change the digest" as the regression.

**The trade this accepts, in one line:** a peer still holding a row this device has
overwritten names a hash that may now be collectable, because reclaiming the bytes requires
forgetting the superseded version. That is what compaction is, and it is why the gate is
strict rather than a delay for its own sake.

**Still not built, and it is deliberate:** the baseline `putProfile` op at create (§5.13,
point 2 — a joiner cannot learn the owner's shelf name until the owner renames), and
`restore`'s in-room path beyond what §5.7 shipped.

### 5.15 7c split into a mailbox half and a money half (2026-12-14)

**Decision.** 7c — "paid mailbox" — is two slices. **7c-A** is the mailbox: a ciphertext store
with a TTL, stateless token *verification*, and the client work to use both. **7c-B** is
money: token *issuance* as an operated service, the signing key's custody, refunds and
revocation, recovery, support, and the SLA.

This is a *scheduling* split, not a cheaper bar: gate H still has to pass in full before
anything is sold, and a failure in 7c-A blocks charging exactly as one in 7c-B would. What the
split buys is that the storage clauses are provable years before the commercial ones are even
answerable, so they get their own run (`RW-H1`) instead of waiting inside a gate nobody can
close today.

**Why this is not a plan change.** The spec already draws the line, twice: its §3.2 says
*"Only verification is stateless; issuance is a service"*, and its §3.3 lists the mailbox's
build notes under the heading *"before charging money"*. Gate H's own wording is about
**charging** — "payment→token issuance, private-key custody, replay/refund/revocation,
lost token/key export, owner recovery, support procedures, stated storage/retention/privacy/SLA
limits" — plus three clauses that are about the store being *correct*: fresh-device restore
beyond the TTL with no peer, rotation with pending mailbox entries and offline members, and
"the server never needs plaintext keys". Those three move with the store, into 7c-A, and their
gate is the staging run `RW-H1` rather than a business decision. The plan's §13 tier sentence
— "H gates revenue, full stop" — is unchanged and still true: 7c-A collects no money, and nothing
in it is sold. The spec file is deliberately NOT edited; this file records the sequencing.

**Why it needed splitting at all.** Bundled as one slice, 7c was permanently undecidable, and
that hid a real fact: most of it is decidable. The store is a deployable service with
executable properties (dedupe, TTL, opaque bytes), the verification path is a pure function of
three fields and a public key, and the rotation re-encryption is client code the harness can
drive through the fake socket. Only the till needs a human to decide a price, and that is the
part that should wait.

**What 7b changed about 7c.** The first of the plan's mailbox notes (§3.3) is that a mailbox
cannot restore a device whose required ops predate the TTL unless it uses the same
snapshot-plus-tail model as local compaction. That model is now built and served over the
wire (§5.14), so 7c-A's hardest dependency is satisfied and the mailbox has a real choice
(upload the snapshot, or refuse and say "restore from a backup") instead of a research task.

**Two things 7c-A must NOT pretend.** It is not a backup (plan §8.3), and it does not carry
blobs — media restore still needs an online peer (plan §3.3). Both sentences are deliverables of
7c-A, because they are the ones a paying user will feel cheated by if they appear later.

**The optional extra, named rather than assumed:** `RW-D5` (an offline member never learns of a
rotation) is open because plan §6.7 serves the notice from the OWNER'S DEVICE for 30 days. A
TTL'd signed notice on the old room hash is the same store 7c-A already needs, and 7c-A is where it
becomes cheap. Whether to build it there is a decision for that slice; leaving it unmentioned
is what has kept it a "step 6 hole" for three sessions.

**Gate mapping:** 7c-A → `RW-H1` (staging: 1 000 rooms, TTL, opacity, snapshot-or-refuse,
rotation with an offline member). 7c-B → `RW-H2` (sandbox payment → token, custody, refund and
revocation, recovery), which cannot start until `RW-H1` passes. `RW-D5`, if built, runs inside
`RW-H1`. See `owlshelf-gate-backlog.md` §3.8–§3.9.

## 6. Test seams — the only ones in shipped code

Every seam is a parameter with a production default, never a global flag. If you
add one, add it here.

| Seam | File | Purpose |
|---|---|---|
| `now` | `hlc.ts`, `sync.ts` | Deterministic HLC and timer tests. |
| `uuid` / `randomUUID` | `cmd.ts`, `sync.ts` | Deterministic op and request ids. |
| `random` | `sync.ts` | Deterministic jitter in backoff. |
| `hiddenDisconnect` | `sync.ts` | §7.1's 20 s hidden-tab disconnect. |
| `auditInterval` | `sync.ts` | 5 min → milliseconds in tests. |
| `blobTimeout` | `sync.ts` | 30 s → milliseconds in tests. |
| `socketFactory` | `sync.ts` | Fake socket for the harness. |
| `db`, `getDeviceId`, `ensureOpen` | `worker/host.ts`, `db.ts` | The worker host takes its database and identity instead of reaching for the singleton, so the harness drives the real write path against an isolated db. |
| `onBlobDemand` | `worker/host.ts` | The engine seam the worker will call once the engine moves in. |
| `blobGcInterval` | `worker/host.ts` (→ `blobGc.ts`) | §15.11's 24 h floor → milliseconds in tests. |
| `onCatchupComplete` | `sync.ts` (used by `worker/host.ts`) | The "verified end digest AND SETTLE passed" moment, which §15.11 gates blob GC on; a status `synced` is a weaker claim. |
| `iterations` | `exportFormat.ts` (passed by `backupExport.ts`) | PBKDF2's 600 000 is the product's cost; the suite lowers it and asserts the shipped constant separately. |
| `now`, `uuid`, `random`, `keys` | `backupImport.ts` | Deterministic baseline stamps/ids, and a pre-minted keypair so a round trip does not race a key read. |
| `createSharedWorker`, `createDedicatedWorker`, `locks`, `channel`, `host` | `worker/client.ts` | The fallback ladder, injectable because Node has neither `SharedWorker` nor a browser `LockManager`. An explicit `null` means "absent" — `??` would fall through to the real global. |

**Rule:** a seam must not change behaviour when unset. `hiddenDisconnect` and
`auditInterval` default to the plan's values; the harness overrides them.

---

## 7. Relay-side divergences

`backend/app/relay/` implements §9. Where it differs:

### 7.1 Close codes

§15.4 assigns `1013` to capacity refusals. §6.6 reads `1013` as "not your
fault, back off".

- **Per-IP cap → `1013`.** Correct: it is a capacity refusal.
- **Hygiene disconnects → `1008`.** Byte budget exceeded, slow consumer,
  heartbeat miss, idle timeout. These are *client-caused*, and telling a client
  "back off" when the fault is its own is a lie that makes it retry into the
  same wall. `constants.py:114-118` documents this.

### 7.2 Forwarded headers are trusted from loopback — ON by default since G2

`RelayConfig.trust_forwarded_for` defaults to `True`. The boundary that makes
that safe is the **loopback peer test in `client_ip`**, not the flag: a remote
attacker cannot present as `127.0.0.1`, so it can never choose its own bucket.
`CF-Connecting-IP` is preferred over `X-Forwarded-For` because Cloudflare sets
the former itself and strips a client copy, while XFF's first element can be a
value the client appended.

The old default (`False`) was safe in isolation and wrong in the mandated
deployment: §10.3 puts cloudflared in the pod, so every peer is loopback and
`conns_per_ip = 3` would have capped the WHOLE RELAY at three sockets — with a
bare `1013` as the only symptom. That was G2.

`RELAY_TOPOLOGY=tunnel|direct` is the operator's assertion and wins over
`TRUST_FORWARDED_FOR=0|1`; setting both to contradictory values raises at boot
rather than picking one. `main.py`'s `topology_note` warns when a loopback bind
runs with trust OFF, because that is the one combination that silently caps the
relay.

### 7.3 Heartbeat counts the interval before checking

`heartbeat_misses = 2` at `heartbeat_interval = 30 s` drops at **~60 s**, not
30 s. The counter increments on each interval tick, then compares. This is
correct but reads as off-by-one; it is not.

### 7.4 `_is_version` rejects booleans

`1.0 == 1` and `True == 1` in Python, so a naive `isinstance(x, int)` accepts
`True` as version `1`. The check requires a non-bool int.

### 7.5 `FRAME_CAP` is enforced by uvicorn, not the process

`--ws-max-size` is the real bound. `RelayConfig.frame_cap` carries the value so
the run command and the config cannot drift, and `endpoint.handle_frame`
re-checks defensively. **If you change one, change both.**

### 7.6 Byte budget: §10.1 said per minute — RESOLVED, §9 was right

§9's knob list says "~2 MB/s sustained, ~5 MB burst"; §10.1 said "~2 MB/min
sustained, 5 MB burst". Everything else decides it for §9: the token bucket's
refill arithmetic is per second, `byte_budget_sustained` is consumed by a
`time.monotonic()` delta, and a 512 KB frame (§10.1's own reason for choosing
BYTES over message counts) would exhaust a 2 MB/minute budget after four frames
— a 20-second stall for four legitimate ops. **Resolved 2026-11-24 by amending
§10.1 to 2 MB/s**, with the correction marked inline in the plan. The constant
is unchanged; no budget test moved.

What §10.1 actually needed was the *distinct* number it did not have: a per-room
EGRESS budget. That gap was real and is now G3's `room_egress_burst = 20 MB`
(burst, as §10.1 says) refilled at `room_egress_refill_bps = 300 KB/s`, derived
from §10.1's own amplification math ("one zombie room ≈ 2.4 Mbps egress"). Both
are named knobs with env overrides, not literals.

### 7.7 Runtime requirements included the test stack, contrary to the README — CLOSED

`backend/requirements.txt` pinned pytest, pytest-asyncio, httpx, pyflakes,
Pygments, iniconfig and pluggy in the runtime install, while `backend/README.md`
said the runtime install "deliberately does not pull them in". It also pinned
pydantic-settings, python-dotenv and PyYAML, none of which `backend/app/` ever
imported — `tomllib` is stdlib on 3.11+ and covers `relay.toml`.

Closed by splitting the files and making the claim testable:
`tests/test_dependencies.py` parses both files, walks the AST of `app/` and
`main.py`, and fails if (a) a test-only package appears in the runtime file,
(b) an import the relay makes has no runtime pin, or (c) the dev file stops
building on the runtime file. `pydantic` stays: it is a FastAPI dependency, not
an unused pin. A from-scratch `pip install -r requirements-dev.txt` is the
operator's acceptance step in the README — a test that needs a cold install and
the network is a test that gets skipped.

---

## 8. How to close a divergence

1. **Decide which is right.** The plan, unless the plan is unimplementable —
   then the code, and the plan gets amended.
2. **Amend the plan in the same commit.** A code-only fix leaves the plan
   describing the old behaviour, and the next agent rebuilds it.
3. **Add or remove the entry here.** This file is a snapshot of *current*
   divergence, not a changelog. When an entry is closed, delete it.
4. **If it is a gap (§5), do not delete it** — move it to the step that closed
   it, or leave it with the step that still owns it.

**The failure mode this file prevents:** a future agent reads §6.6, sees "500 ms
suppression window", finds `responderLadder`, and "fixes" the code to match the
plan — reintroducing the simultaneous-fan-out bug the ladder exists to prevent.

### 7.8 Admission is a RESERVATION, not an observation (G1)

§9's seven checks are still seven, but steps 2 and 3 no longer read the counters
and hope. `registry.reserve(ip)` claims a slot synchronously — `total +
pending_total` against `global_cap`, `ip_count(ip) + pending_by_ip[ip]` against
`conns_per_ip` — BEFORE the handler awaits the hello. `registry.admit()` converts
that claim into a connection in the same synchronous block as the room-generation,
room-cap and duplicate-connId checks. One asyncio thread with no `await` between
read and write is the entire synchronisation argument; there is no lock because
there is no interleaving point.

Two consequences worth stating:

- **A held reservation counts against the cap.** A socket that opens and never
  says hello occupies a slot for `handshake_deadline` (8 s) and is then refused.
  That is the cost bounding §10.1 asks for, not a leak — but it means
  `global_cap` must be read as "8 seconds of handshakes plus live connections".
- **`settle()` is idempotent and called from ONE `finally`.** The six refusal
  exits (timeout, hello shape, generation, room cap, duplicate connId,
  disconnect-before-hello) do not each decrement their own counter. A missed
  decrement would ratchet the ceiling DOWN until the relay refused everybody,
  which is harder to notice than G1's ratchet up.

### 7.9 Egress is charged per recipient, in bytes, at the routing boundary

§10.1's budgets are in BYTES, so the relay serialises each outbound frame ONCE
(`protocol.encode`) and charges its length per recipient: the room's bucket
first, then the global governor. Two deviations from a literal reading:

- **`Connection.enqueue_frame` takes a serialised string**, not a dict. The
  writer sends text and never re-encodes, so the number charged is exactly the
  number on the wire. It also means a 10-recipient fan-out does one encode, not
  ten.
- **Keepalive pings bypass the budgets.** They are ~16 bytes of relay
  housekeeping, and charging them would let the governor shed the frames that
  prove a socket is alive — turning a budget event into a heartbeat disconnect,
  which is exactly the "hygiene violations only" rule §10.1 sets.

A refused frame SHEDS: counted in `registry.dropped[reason]` and in
`/metrics`, never a disconnect. `shed_policy = "disconnect"` reproduces the
pre-G3 behaviour and exists only so Gate G can measure the difference.

### 7.10 `/metrics` is loopback-guarded in the app as well as by the bind

O2 says "on 127.0.0.1 only". An ASGI app cannot bind an address, so there are
three layers, and the second one is the load-bearing one:

1. uvicorn binds `127.0.0.1` — no public listener.
2. `metrics_allowed` refuses a request carrying `CF-Connecting-IP` / `CF-Ray`.
   This is not paranoia: cloudflared shares the relay's network namespace
   (`compose.yaml`), so a request from the internet arrives with a **loopback**
   peer. A peer-only check reads like a control in review and would serve
   `/metrics` on the public hostname in the mandated deployment. Cloudflare
   stamps those headers; a host-side scraper (node exporter) sends neither.
3. `cloudflared-config.yml.example` forwards only `path: /ws`, so everything
   else 404s inside cloudflared before it reaches the relay.

404 rather than 403 for a refused caller so the route stays invisible.

Metric names are `owlshelf_relay_*` and every one is a gauge — the relay keeps
no history, and a counter that resets on restart is a gauge with extra steps.
None of them carries a room hash, an IP, or a connId: the exporter is scraped by
the host, and a room hash next to a connection count is still a room hash.

### 7.11 `moved` is matched by REQUEST PATH, from operator config only

§15.4 gives the frame (`{type: "moved", to: relayUrl}`) and §12.5 the policy, but
not the key. It is the request path (`/ws`) with `"*"` as a catch-all, checked
before a reservation so a redirect costs no slot. Keying on the room hash would
require the hello first, which would make a decommissioned relay pay a full
handshake to say one sentence — and O1 puts the map in `relay.toml`, where a
room hash does not belong.

### 7.12 `/health` is an alias of `/healthz`, not a second probe

The plan (§15.18/O2) names `/healthz`, and `compose.yaml`'s healthcheck uses it.
`/health` exists because that is the path operators and monitors guess first,
and the 404 it used to earn reads as "the relay is down" while the relay is
fine — a false outage costs more than one extra route.

Both paths call one `health_body()`, so they cannot drift, and
`tests/test_smoke.py::test_health_is_an_alias_of_healthz` pins that they return
an identical body at identical counts plus that a *typo* (`/health-check`) is
still a 404. The alias is not a catch-all: an unmatched path stays invisible,
which is the same reason a refused `/metrics` answers 404 rather than 403
(§7.10).

Nothing about it is public in the mandated deployment: `cloudflared` forwards
only `path: /ws`, so both health paths are loopback-only over the tunnel.

### 7.13 Rooms multiplex on one socket — the §15.4 amendment (2026-11-25)

**Why the plan's model had to change.** §9 bound a socket to exactly one room:
hello names a room hash, presence lists that room, fan-out is that room, the
byte and egress budgets are that connection. The client therefore opened one
`SyncEngine` — and one WebSocket — per room with a relay URL. The relay's
per-IP cap then had to be read as "one IP ≈ one device × its profiles", which is
not a number an IP can express: behind CGNAT a single public address fronts many
households, and even without CGNAT a household is 2–4 devices × 1–4 shelves.

The unit that is actually stable is **one socket per device**. A device is a
worker, a worker holds every room's engine, so the socket count stops depending
on how many shelves someone owns.

**New frames** (additive; a v1 single-room client still works byte-for-byte):

| Direction | Frame | Meaning |
|---|---|---|
| client → relay | `{v:1, type:"join", roomId, keyGen, hash}` | add one room to an admitted socket |
| client → relay | `{v:1, type:"leave", hash}` | drop one room, keep the socket |
| relay → client | `{type:"joined", hash, keyGen}` | the room was adopted; frames may flow |
| relay → client | `{type:"join-refused", hash, code, reason}` | that ROOM is refused, the socket stays |
| relay → client | `{type:"presence", hash, members}` | presence now names its room |

**Rules, and where each is executed:**

- **A join passes the same room checks as a hello** — generation, room cap,
  duplicate connId — or a second room becomes a way around them
  (`registry.join_room`, `tests/test_multiplex.py::TestJoin`).
- **A refused join refuses one room.** A stale generation on one shelf must not
  disconnect the others; that is why the refusal is a frame and not a close
  code, and why the client turns it into a local close for that room only
  (`socketHub.ts` `join-refused` → `RoomAdapter.refuse`). The engine sees 4404,
  stops, and raises `onRepairNeeded` exactly as it did when it owned the socket.
- **A frame is routed by the room it NAMES.** `registry.route` resolves
  `msg.roomId` against the connection's memberships and charges egress to that
  room; a frame naming a room the socket never joined is dropped, never
  broadcast. The AEAD tag remains the cryptographic gate behind it.
- **Presence is per room.** A member list with no room attached is unusable on
  a socket that holds several, so `presence_frame` carries `hash`.
- **One heartbeat per wire.** The relay pings the connection; the hub answers
  once and never shows the engine a ping, so N rooms do not mean N pongs.
- **Wires are per relay URL**, because `relayUrl` is per room (§6.7 rehome). Two
  rooms pointing at the same relay share a socket; a rehomed room gets its own.
- **The client holds a non-primary room's frames until `joined`.** An envelope
  for a room the relay has not routed yet would be dropped, and "dropped" is
  indistinguishable from network loss (`socketHub.ts` `pending` + `flush`).

**Defect found in use (2026-11-24) — the `already-joined` storm.** The relay log
showed the same `connId` refused `already-joined` for two room hashes every
~300 ms, for as long as the tabs were open.

- **Cause.** `already-joined` is the relay *confirming* that the connection is
  already a member of that room, but the hub treated every `join-refused` as
  fatal: it deleted the room from the wire and closed the adapter with 1013. The
  engine backed off, dialled, attached a **fresh** adapter, sent `join` again,
  and was told `already-joined` again. Every new adapter fires `onopen`, which
  resets the engine's retry counter — so `MAX_ATTEMPTS` could never stop it, and
  the ladder that was supposed to bound retries was reset once per 300 ms.
- **Second half.** A room could end up with two adapters on one wire (the stale
  one never detached). `dispatch`'s `find` then handed every frame to the
  *first* adapter — the abandoned listener — while the live engine saw nothing:
  "connected but never syncing".
- **Fix, in `socketHub.ts`.** (1) `already-joined` is success: mark the room
  joined and flush its queue. (2) A real refusal now also sends
  `{type:"leave", hash}` so the relay does not keep a membership that would make
  every retry refuse with `already-joined`. (3) `attach` supersedes an older
  adapter for the same hash (`RoomAdapter.supersede`, NORMAL close) so exactly
  one listener per room receives its frames.
- **Evidence:** `harness/suites/socketHub.test.mjs` "an 'already-joined' refusal
  is success, not a fatal close" and "a second adapter for one room supersedes
  the stale one".

**Defect found in use (2026-11-30) — the joined room had no identity.** Reported
as: a shelf is exported, loaded on a second device, a third device joins — and
only the importing device ever sees the rows. "It's like the op didn't get sent
to the other device."

- **Cause.** Every room on a device with an existing shelf shares one wire, so
  the imported room is the SECOND room on it: its `hello` becomes a `join` and
  the relay adopts it on the connection that was already admitted. The relay
  therefore lists it in presence under that CONNECTION's id — while
  `SyncEngine` kept comparing presence against the `connId` it mints per dial
  and never sends for a joined room. Three consequences, all silent: `peers`
  contained the device's own connection (it sent catch-up requests to itself
  and got the self-echo the `peers` note above exists to prevent), the
  responder ladder never contained it (`indexOf` → -1), and `lowestOther !==
  self`, so `handleCatchupRequest` neither served nor scheduled — every
  incoming request was answered by nobody. The roster still converged (control
  frames are targeted by `from`, not elected), which is why both devices listed
  each other while the shelf stayed empty. It also explains why no other test
  saw it: the in-memory relay had no `join` at all, and every suite started
  from a device with exactly one room.
- **Fix.** `SocketLike.connId` (the id the relay knows this room by, present
  only on a shared wire) set by `RoomAdapter` from its hello, or from the
  wire's primary room when it joins; `SyncEngine.relayConnId` prefers it for
  `peers`, `connectionId`, and the election's self-seat. `SocketLike` is the
  seam the engine already took, so a dedicated socket (no `connId`) behaves
  byte-for-byte as before.
- **Evidence:** `harness/suites/importJoin.test.mjs` "the imported room is the
  SECOND room on the wire" — real relay, real worker host and runtime, the
  importer holding its own shelf and the imported one on ONE socket
  (`dials === 1`), a third device joining by invite, the row arriving; plus
  `harness/suites/socketHub.test.mjs` "a room on a shared wire reports the
  CONNECTION's id, not its own". `harness/lib/relay.mjs` now models
  `join`/`leave`/`joined` per room, because a fake that dropped `join` made
  this whole configuration untestable.

**Where it lives:** relay `protocol.py` (`parse_join`/`parse_leave`,
`joined_frame`, `join_refused_frame`, `presence_frame`), `registry.py`
(`join_room`, `leave_room`, `membership_for`, `_deliver(…, room_hash)`),
`endpoint.py` (`_handle_join`, per-room presence on teardown); client
`src/lib/socketHub.ts` (the whole hub), `worker/host.ts` (one hub per host, its
`socketFactory` handed to every engine). `SyncEngine` itself is unchanged: it
still gets a `SocketLike`, still sends its own hello, still reads its own
presence — which is why the existing sync suites kept their meaning.

**Evidence, executed:**
`backend/tests/test_multiplex.py` (9 tests: join, double join, stale
generation refusing only that room, frames routed by the frame's room, a frame
for an unjoined room dropped, wrong generation dropped, leave, presence naming
its room, disconnect clearing every membership);
`harness/suites/socketHub.test.mjs` (14 tests: idempotent already-joined, stale-adapter supersede, one wire for two rooms, the
shared wire's connection id, hello
before join, held frames, per-room dispatch, one pong per wire, join-refused is
per-room, wire death fans out, last room closes the wire, per-URL wires,
rotation without a second wire, stop);
`harness/suites/integration.test.mjs` "two shelves on one device share ONE
socket, and both still sync" — the shipped worker host against the real relay,
two rooms, one socket per device, ops crossing in both rooms.

**What this does NOT change:** the relay is still blind (cannot read `body`),
still stores nothing durable, still binds one room's egress budget per frame,
and still refuses a cross-room frame three ways (shape check, membership
lookup, AEAD tag). `room_cap` remains per room, so a room is still bounded by
how many devices may listen to it, not by how many sockets they arrived on.

**Known consequence of the merge:** the per-connection byte budget (§9's
~2 MB/s, 5 MB burst) is now shared by every room on the wire, where it used to
be per room. Ops are tiny, so the only realistic contention is a blob transfer
in one shelf briefly throttling another's op frames on the same device. The
budget is inbound per connection and the relay still charges EGRESS per room,
so the amplification math in §10.1 is unchanged. If Gate G shows a real
interaction, the fix is a per-room charge against the same connection bucket —
not a second socket.

**Post-validation fixes (2026-11-25).** Execution found two defects the nine
multiplex tests missed:

1. **Every `join-refused` carried 4404.** `endpoint.py` hardcoded
   `CloseCode.GENERATION_MISMATCH` for all three refusal reasons, so a FULL room
   (4403) told the user to re-pair with the owner — `socketHub.ts` branches on
   `frame.code`, and 4404 means "stop, permanent". Fixed with a named mapping in
   `protocol.py::join_refusal_code`: generation→4404, room-cap→4403,
   already-joined→1013, unknown→1013 (a server bug must never look like a
   rotation). Executed: a full room now refuses with `code: 4403`. Pinned by
   `test_protocol.py::TestJoinRefusalCode` and
   `test_multiplex.py::TestRefusalCodes`.
2. **Reaping leaked one egress bucket per room.** `registry.reap()` deleted the
   room but not its `EgressBucket`; any well-formed hash mints a room, so the
   leak was unbounded over churn. Executed: after reap, `rooms=0` but
   `egress_buckets=1`. Fixed by popping the bucket in the reaped branch; pinned
   by `test_reaping.py::test_reap_also_drops_the_rooms_egress_bucket`.

Backend suite: 285 passed. Client harness: 493 checks, 0 failed.
