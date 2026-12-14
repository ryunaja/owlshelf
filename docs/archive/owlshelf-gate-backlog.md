# owlshelf — the gate backlog: verification no local harness can close

**Status:** 2026-12-14, branch `feat/sync-core`. Steps 1–6 are code-complete but only
step 1's gate is closed; step 7a and 7b are code-complete (export container, exporter,
`load`, the in-room `restore`, compaction with snapshot serving, blob GC). 7c is split into
7c-A (the mailbox, no money — `RW-H1`) and 7c-B (money — `RW-H2`), which re-scoped `RW-D5`.
Local suites at the time of writing: 285 pytest / 577 harness checks, all green. The
migration-smoke suite is deleted with the migration itself (2026-11-24) — see
`owlshelf-code-vs-plan.md` §5.-2.
**Scope:** plan §13's gates A–H, **minus** everything already proven by the local suites.
This file is the residue: the clauses that need real browsers, real workers, real
networks, real devices, real time, or load — and therefore must be run later, at scale.
**Companions:** `owlshelf-code-vs-plan.md` §5.-1 (step status), §5.-2 (Gate A/B detail),
§5.4 (what Gate G already covers), `backend/RELAY-GAPS.md` (relay G1–G7),
`DEPLOYMENT.md` §10 (deployment-time honesty note).

**Evidence standard (plan §13).** A behaviour that has not executed is unverified. That
rule cuts three ways, and this doc exists because only two of the three were written down:

1. **Not written** — a code gap. It belongs in `§5` of the code-vs-plan doc.
2. **Written, executable locally** — belongs in `harness/`, `tools/audit/`, or `backend/tests/`.
3. **Written, executable only in the world** — belongs here. ← *this file*

A green local suite must never be read as covering (3). The suites are honest about it
(`harness/README.md` says so in one paragraph); this file is that paragraph expanded into
a checklist with procedures.

---

## 0. The rule for this file

- An item is listed here **only** if a local run cannot decide it. "We have not written the
  test yet" is not a reason to defer — that is a missing test, and it goes in the suites.
- Every item carries: why local fails, what environment is needed, what code must exist
  first, the procedure, and pass criteria. Anything without all five is not ready to schedule.
- **Nothing here is waived by being here.** Listing an item does not lower the gate; it moves
  the gate to a run that has not happened. §6 covers what a waiver would have to say.
- Closing an item = running the procedure, recording numbers, and updating **this file plus
  `owlshelf-code-vs-plan.md` §5.-1** in the same change. Reading the code is not a run.

---

## 1. Two kinds of "open" — do not book a device farm for code that does not exist

| Kind | Meaning | What to do | Items |
| --- | --- | --- | --- |
| **Needs the world** | The code path exists and the local suite exercises it, but only a real engine/network/device can decide the clause. | Schedule the run. §3 has the procedure. | A1, B1–B2, C1–C5, D1–D3, E1–E4, F1–F4, G1–G11, X1–X5 |
| **Needs code first** | The clause cannot be tested because the component does not exist. | Build it, then it becomes "needs the world". | D5 (7c-A's notice store), H1 (7c-A), H2 (7c-B) |
| **Closable now, cheaply** | A local or single-machine run can decide it today; it is here only because it involves the real client **and** the real relay. | Do it in the next sitting. | B3, D4 |

The middle row is the trap: a gate that names unbuilt work looks "blocked on the world" and
gets deferred forever. It is blocked on **us**.

---

## 2. The register

`RW-` = real world. IDs are stable; cite them in commits and run records.

| ID | Gate | Item | Why local cannot decide it | Needs | Prereq |
| --- | --- | --- | --- | --- | --- |
| **RW-A1** | A | The legacy notice and JSON dump against a REAL `inventoryDB` | fake-indexeddb does not reproduce a real engine's `indexedDB.databases()` quirks, a real connection held by another tab, or a real Service Worker serving the deployed bundle. The fixture is built from `main`'s source, not from a browser | Chrome + Firefox + Safari, one profile that has used the deployed bundle | deployed bundle available |
| **RW-B1** | B | Worker/tab death mid-transaction, then restart | Node kills a module, not a renderer; the real browser can lose a tab between `put` and `oncomplete` | A real browser, a kill | — |
| **RW-B2** | B | Real clock step (sleep, NTP, manual backwards) | The harness injects a clock; a device's clock genuinely steps | A phone and a laptop, sleep + manual change | — |
| **RW-B3** | B | "No local key ever appears on the wire" on an actual frame | Structural in the code, asserted nowhere on a frame | Real client + relay + a frame recorder | — |
| **RW-C1** | C | Half-open socket (no FIN): reconnect and repair | The browser's own socket state machine is the subject; a fake socket cannot be half-open | `iptables -j DROP` on the relay host, or airplane mode | — |
| **RW-C2** | C | Wi-Fi↔LTE switch; phone backgrounded 30 min | Visibility proxying lives in a real `SharedWorker`; mobile suspend is an OS policy | Phone + laptop, both directions | — |
| **RW-C3** | C | Relay/edge restart mid-blob-chunk | Needs a real 30 s+ transfer interrupted mid-flight | The real relay, a large file | — |
| **RW-C4** | C | Cloudflare's ~100 s idle timeout vs the heartbeat | Only a real tunnel applies the edge timeout | A tunnel + an idle room | RW-G6 (tunnel up) |
| **RW-C5** | C | Two-island partition (A↔B, C↔D) then heal | Timing and fan-out with three real peers; the harness fakes the transport | Three clients, two relays or a partition switch | — |
| **RW-D1** | D | Attacker with a second origin | `Origin` is a browser header; a Node client sets whatever it likes | A second hostname serving a copy of the client | — |
| **RW-D2** | D | A revoked device actually writing | The pairing UI now exists (2026-11-24), so the clause is runnable: mint, join on a second device, revoke it, and watch it try to write. What local tests cannot show is a real second device holding the old key across a reload | Two real devices + the tunnel | — (notice server still unbuilt: the offline half is `RW-D5`) |
| **RW-D3** | D | Replay of a frame captured off a real network | Needs a real capture and a real re-send | mitmproxy or a WS recorder | — |
| **RW-D4** | D | Malicious relay: modify / inject / reorder / drop | Closable on one machine, but only with the real client | A proxy in front of the relay | — |
| **RW-D5** | D | An offline member learns of a rotation | §6.7 serves the notice from the OWNER'S DEVICE, so an owner who is offline warns nobody; no store exists on the old hash | A TTL'd notice on the old room hash — the same substrate as the mailbox | **7c-A** (re-scoped 2026-12-14: it was a "step 6 hole" only because no store existed anywhere) |
| **RW-E1** | E | Media across two real devices, including the 24 h GC sweep with a peer OFFLINE | Real `Blob` storage, real transfer, real decode — and the one GC case local tests cannot state: a peer that is away while a sweep runs here | Two devices or two engines | dev-panel hand-off works today; **7b GC built 2026-12-14** |
| **RW-E2** | E | Eviction under **disk pressure** (Chrome), and `persist()` granted/denied/unavailable | No engine evicts for fake-indexeddb; `persist()` is a real grant/deny decision | Chrome with a squeezed profile | — |
| **RW-E3** | E | iOS Home Screen PWA is a **separate storage container** | Plan §7.3 asserts it; no emulator reproduces it | An iPhone | RW-G1 |
| **RW-E4** | E | 5–50 MB media on a phone | Memory ceiling, chunk pacing, UI responsiveness | A phone | RW-G1 |
| **RW-F1** | F | Export → wipe → import on real devices | The container and `load` path are built and locally executed, but only a real browser decides the file-picker, `Blob` download, a real 600k-iteration KDF, and a browser killing the tab mid-import | Chrome + Firefox + Safari, two devices, a large shelf with media | — |
| **RW-F2** | F | Compaction over months of ops: time and space, and a joiner that arrives AFTER the prune | Needs a real, old, large database; `fake-indexeddb` measures nothing about a browser's `structuredClone` cost or quota | An aged corpus (or an accelerated one: 25 000 minted ops) on a real browser, plus a second device to join afterwards | **met** (7b built 2026-12-14) |
| **RW-F3** | F | Load from a sole-copy file with no peer, on a real device | The re-root is executed locally; what is not is a real browser's storage being empty, a real file transfer, and a user confirming the fork sentence | Two devices (one wiped), no relay | — |
| **RW-F4** | F | Restore INTO a room that is already here (7a `restore`) | The path executes locally (`restoreBackup`, plus two real engines in `restore.test.mjs`), but the clause is about a real second device: the file picker, a real 600 000-iteration KDF over a shelf with media, a peer that was OFFLINE during the restore and must still learn the authorisation when it reconnects, and a user reading a sentence that promises their newer edits are being discarded | Two real devices + the tunnel, a shelf with media | — (**built 2026-11-30**) |
| **RW-G1** | G | WebKit: Safari desktop, iOS Safari, iOS Home Screen PWA | Playwright WebKit is a proxy, not Safari: no ITP, no storage containers, no Home Screen mode | A Mac and/or an iPhone | — |
| **RW-G2** | G | `crypto.subtle` **Ed25519** per engine | Node's WebCrypto has Ed25519; browsers gate it by version. Harness-green says nothing | Every claimed engine, at its minimum version | — |
| **RW-G3** | G | The worker ladder in real browsers: one engine across N tabs, Web Locks handoff on tab kill, rung 2, tab mode | SharedWorker/Web Locks lifecycle is the subject | Chrome, Firefox, Safari; Android for rung 2 | — |
| **RW-G4** | G | BFCache restore with a live socket | No BFCache in Node | Back/forward on a real tab | — |
| **RW-G5** | G | Reconnect storm against the reservation ledger | Needs ≥200 sockets arriving at once | Load generator (§4.2) | §4.2 |
| **RW-G6** | G | Four users, four distinct IP buckets, through a **real** tunnel | Loopback peers are indistinguishable without the tunnel | A tunnel + four real egress IPs (four networks, or VPNs) | §4.2 |
| **RW-G7** | G | 10 connections in one room: egress under the governor, shed frames recovered by catch-up | Needs real bytes and real timing | Load generator + a real client | §4.1, §4.2 |
| **RW-G8** | G | §11.1's capacity numbers on the actual VPS | A model is not a measurement | The VPS (2 vCPU / 2 GB / 200 Mbps) or its equivalent | §4.1 |
| **RW-G9** | G | UA spoof both ways (Chrome-as-Safari, Safari-as-Chrome) | `isAppleUA` copy must be harmless and sync identical | Both engines, devtools UA override | — |
| **RW-G10** | G | PWA install and **update** per platform ("latest version on connect") | SW update, `updateViaCache`, and the reload-once path are platform behaviour | iOS, Android, desktop install | — |
| **RW-G11** | G | Real `wss://` + TLS: secure context, mixed content, `VITE_RELAY_URL` from a real origin | `localhost` is a secure context, so `crypto.subtle` works there and **not** over `http://192.168.x.x` on a phone | A tunnel with TLS | §4.2 |
| **RW-H1** | H | The mailbox in staging, with no money involved: 1 000 rooms, TTL sweep, opaque bytes, snapshot-or-refuse past the TTL, rotation with an offline member | The store, the sweep and "the server never needs a plaintext key" are claims about a DEPLOYED service; 1 000 rooms is load, not a unit test | A staging relay with the mailbox store, ~1 000 provisioned rooms, an operator-held test token keypair | **7c-A** |
| **RW-H2** | H | Money: payment → token issuance, the signing key's custody, refunds/chargebacks/revocation, lost-token recovery, the SLA paragraph | Commercial and operated; no local test can decide a refund or a key-custody procedure | The payment sandbox + an operator holding the issuance key offline | **RW-H1** |
| **RW-X1** | X | 24 h room reaping with real idle-but-live clients | Wall time; also the false-positive risk (a quiet room is not an empty one) | 25 h | — |
| **RW-X2** | X | 30-day rotation-notice window | Wall time | 31 days | **step 6 hole** |
| **RW-X3** | X | 14-day log retention and 100 MB × 5 rotation at real volume | Wall time and real traffic | ~2 weeks of a live deployment | — |
| **RW-X4** | X | Storage growth per 1 000 ops over months; GC over a real years-old DB | §8.4 is a model; growth is monotone and slow | Months, or an accelerated corpus | — |
| **RW-X5** | X | Safari ITP eviction at 7 days idle, and what the user sees | Policy, not code | 8 days | RW-E2 |

---

## 3. Per gate: procedure and pass criteria

Only items whose procedure is not obvious. Everything else is "do the numbered thing in §2".

### 3.1 Gate A — the legacy notice against a real browser (RW-A1)

**RW-A1.** On a profile that has used the DEPLOYED bundle, create a profile with a few
items (two with images), then serve THIS build on the same origin and open it.

- *Pass:* exactly one notice appears; it names the row count; **Download JSON** produces a
  file whose `items` array matches the old shelf; the old `inventoryDB` is still at version 1
  and still opens in the deployed bundle; nothing was written to it; a second load does not
  show the notice again (the footer link still offers the dump); creating a profile while
  the notice is open works and survives a reload.
- *Refusal to check:* if the browser has no `indexedDB.databases()`, the first load may
  create an EMPTY `inventoryDB` (version 1, no stores). That is a known limitation of the
  probe, not data loss; confirm the empty database is not mistaken for legacy data (the
  notice must not appear).
- *Record:* engine + version, the notice's count vs the old app's count, and the dump's
  filename.

The migration's quota and old-tab scenarios (formerly RW-A2/A3) are **closed by deletion**:
there is no upgrade, no promote and no baseline mint to interrupt, and `owlshelf-db` is a
different database from `inventoryDB`, so an old tab cannot block anything.

### 3.2 Gate B — real death and real clocks (RW-B1, RW-B2, RW-B3)

**RW-B1.** Mid-`mint` or mid-backup-import, close the tab (or force-crash the renderer with
`chrome://crash` / Safari's process kill). Reopen.

- *Pass:* no op exists without its row, no row without its op; `nextAuthorSeq` did not skip
  backwards; the peer sees either the whole op or nothing. Repeat 10×.

**RW-B2.** With a room open, set the device clock back 2 h, mint, restore the clock, mint.
Then sleep 12 h and mint.

- *Pass:* no bricked room (the N5 class), ordering preserved, the peer accepts both ops,
  and the HLC never goes backwards in `db.ops`.

**RW-B3 (do it now, it is an afternoon).** Record frames from the real client to the real relay
(a raw frame log on the relay side, or mitmproxy in front of a local `ws://` relay). Grep the capture
for the room key, the device private key, and any plaintext item name.

- *Pass:* the capture contains only `{type, roomId, authorSeq, hlcTs, hlcCounter, nonce,
  ciphertext, hash, …}` — no key material, no plaintext. Keep the capture as the artifact.

### 3.3 Gate C — networks and time (RW-C1…RW-C5)

**RW-C1.** Connect on a laptop. On the relay host: `iptables -I OUTPUT -p tcp --sport 8000 -j DROP`
(blackhole, no RST). Wait 2 minutes. Remove the rule.

- *Pass:* the client notices within the heartbeat window, does not spin, reconnects once,
  and repairs both directions; `/metrics` shows one new connection, not a storm.

**RW-C2.** Phone on Wi-Fi, room synced. Switch to LTE mid-transfer. Then background the PWA
30 min and reopen.

- *Pass:* reconnect on `online`/`visibilitychange`, catch-up repairs, no duplicate rows, and
  the engine did not connect while every tab was hidden (the visibility proxy — watch
  `owlshelf_relay_connections` drop to 0 after ~20 s hidden, rise on visible).

**RW-C3.** Start a 20–50 MB file transfer, `kill -9` the relay mid-chunk, restart it.

- *Pass:* transfer resumes or restarts cleanly, `sha256(bytes) === hash` before the `files`
  row is written, no zero-length `idb:` row survives, and a second attempt succeeds.

**RW-C4.** Over a real tunnel, leave a room idle 5 min with the client open.

- *Pass:* pings hold the edge open **or** the idle close is handled as a normal reconnect;
  either way no op is lost and the client does not treat it as an error.

### 3.4 Gate D — adversaries (RW-D1, RW-D3, RW-D4)

**RW-D1.** Serve a copy of the client from a second hostname (`attacker.example`) and point it
at the relay.

- *Pass:* handshake refused (policy violation), `owlshelf_relay_connections` stays 0, no room
  is created, and the relay logs `refused` with a code and reason. The origin itself is **not**
  in the log allowlist (`logging_setup.ALLOWED_FIELDS`), by design — do not "fix" that to pass
  this test. Then check the spoofed case: a Node client sending
  `Origin: https://owlshelf.example` **is** accepted — the origin check is not authentication.
  Write that down where operators read it.

**RW-D3.** Capture one encrypted frame, replay it byte-for-byte 10 min later.

- *Pass:* dedup by op id — zero materialized change, one quarantine record at most, and the
  author's cursor does not advance on the replay. Replay it from a *different* connection id
  too, and from a different device id (should be refused as a signature/room mismatch).

**RW-D4.** Put a TLS-less proxy between client and relay that (a) drops every 3rd frame,
(b) reorders two frames, (c) injects one forged frame, (d) rewrites one ciphertext byte.

- *Pass:* (a) and (b) cost availability only — catch-up repairs, digests agree; (c) and (d)
  are rejected with zero materialized change. Any path where a mutated frame lands a row is a
  Gate D failure, not a bug.

### 3.5 Gate E — media and eviction (RW-E1…RW-E4)

**RW-E1.** Device A: add an item with a 4 MB photo. Device B (other engine): wait for catch-up.

- *Pass:* B pulls the blob on demand (not eagerly), renders, and the `files` row is
  room-scoped; delete on A, B drops it; a move between shelves on A copies the blob and then
  tombstones the source (never the other way round — watch the order in the log).
- *Pass, the GC trade:* with the 24 h sweep now running on A, take B offline, overwrite an
  item's photo on A, and wait for a sweep. A may collect the old bytes (the row no longer names
  them and the covering op has been pruned) — that is the accepted trade, not a bug. What must
  NOT happen: a sweep collecting bytes any CURRENT row on A names. Record whether B, still
  holding the older row, is told "not held" when it asks — that is the user-visible edge.

**RW-E3.** On an iPhone: use the app in Safari, add an item, then Add to Home Screen and open
the PWA.

- *Pass:* you can state definitively whether the PWA sees Safari's data (plan §7.3 says it does
  not). If it does not, the onboarding copy must say so **before** the user creates data, and
  §7.3's claim is confirmed rather than assumed.

### 3.6 Gate F — export, load, and the in-room restore (RW-F1, RW-F3, RW-F4)

Gate F is "no silent data loss", and all three of its clauses now have code. F1 and F3 are
the numbered thing in §2; what is not obvious is F4, because two of its failure modes are
invisible in the data (a peer that converged on the rows but never learned who authorised
them, and a shelf that looks restored on one device only).

**RW-F4 — a restore into a shelf that is already on both devices.** Two real devices (A and
B) on the tunnel, both members of one shelf, at least one item with a photo.

1. On A, Share → **Export a backup…**, set a password, download the file.
2. On B, **edit an item and add a new one** — this is the work the restore must discard.
3. On A, Share → **Restore into this shelf…**, choose the file, the password, then confirm.

- *Pass, copy:* the confirm step names the backup's date and says changes made after it are
  discarded, and the result says "restored to the backup from <date>"; the password is not
  kept in the dialog after success.
- *Pass, data:* A shows the archive's rows; the item B edited is back to its archived value
  and B's new item is **gone on both** devices; the new item's row still exists locally as a
  tombstone, not silently deleted.
- *Pass, not a fork:* `keyGen`, `ownerPub` and the roster are unchanged on both, and nothing
  asks either device to re-pair. A restore replaces data; a load would have been a new shelf.
- *Pass, the offline case:* repeat step 3 with **B offline**. B's rows must converge when it
  reconnects, and B must end up with the `reset` record (who signed it, and the backup's
  date) — that arrives by `reset-request` on presence, so if B shows the rows and no record,
  the pull side is broken. The dialog's "no other device is connected" sentence must appear
  on A in that run.
- *Pass, refusals (each changes NOTHING — compare item counts before and after):* a member
  that is neither owner nor a `recovery` device is refused with the authority sentence; a
  wrong password is refused as a wrong password, not as a corrupt file; a backup of a
  **different** shelf is refused by name.
- *Pass, interruption:* crash the renderer (`chrome://crash`) mid-restore and reopen. The
  shelf is either fully restored or untouched — one transaction, no half-restored state, and
  no `reset` record without the rows it authorises.
- *Record:* engine versions, `reset.signer` + `reset.at` on both devices, the copied dates,
  item counts before/after each refusal, and screenshots of the confirm and result copy.

**RW-F2 — compaction, and a joiner that arrives after the prune.** One real browser (A) with an
aged or accelerated corpus: 25 000 minted ops is past `TAIL_OPS` (20 000) and takes minutes, not
months. Then open the app (the `room-add` trigger) and watch.

1. On A, confirm the log compacted: `ops` count drops to the retained tail, one `snapshots` row
   exists, and `meta["gc:blobs:<roomId>"]` appears only after a catch-up has completed.
2. Record: the wall time of the compaction, the snapshot's serialised size, and the size of the
   `owlshelf-db` before/after (devtools → Application → Storage).
3. On B (a second device), join with a fresh invite **after** the prune, with A holding the only
   copy of the history.
4. Then leave A offline, wait for the next sweep window, and confirm a blob B still shows is
   still there — and that a genuinely orphaned one on A is gone.

- *Pass, the joiner:* B's shelf arrives at all — before 7b this is precisely the state a pruned
  log could not serve, and the failure mode is a silent hole rather than an error, so compare
  ROW COUNTS on both devices, not just "it looks right".
- *Pass, ownership:* B's roster names the owner and its own member row, and B never shows an
  `attention` badge. The chain check is `verifyRosterChain` against the pinned `ownerPub`; a
  refusal here means the QR's anchor and the snapshot's chain disagree, which is a real bug.
- *Pass, the refusal is still reachable:* delete A's `snapshots` row (devtools) and re-join B.
  B must end in `attention` with the missing-history sentence — NOT `synced`. If it syncs, the
  low-water refusal is not firing and the hole is silent.
- *Pass, time and space:* compaction finishes inside a few seconds on the aged corpus, and the
  database does not grow back after the next app open (the `already-current` short-circuit).
- *Record:* op counts before/after, snapshot size, timing, `gc:blobs` row, and the two badges.

**RW-F1 / RW-F3 in one sitting.** Same two devices: export a shelf with 20 items and a few
photos, wipe B's site data, load the file as a **new** shelf on B (this is the re-root: B is
the owner of a copy, and A never sees it), then restore B's phone from the file. The two
failure modes only a browser shows: the file picker handing back a `Blob` rather than a path,
and the tab being killed between `put` and `oncomplete`.

### 3.7 Gate G — browsers, workers, load

**RW-G2 (pre-flight; a first-run blocker).** In each engine's console, on the real origin:

```js
await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
```

- *Pass:* resolves in every engine the plan claims. If an engine throws, profile creation and
  every control op fail there — so either the platform-support claim in §7 is narrowed, or a
  fallback (WebCrypto ECDSA P-256, or a JS Ed25519) is chosen deliberately.
- *This is exactly why the check is here:* Node has Ed25519, so `harness` is green while a
  browser could be unable to create a profile at all — the same symptom as the storage bug
  that started this whole audit.
- Also confirm `window.isSecureContext === true` on the real origin. A phone pointed at
  `http://192.168.x.x:4173` is **not** a secure context, so `crypto.subtle` is `undefined`
  there and nothing key-related works. Use the tunnel, not the LAN IP.

**RW-G3.** Three tabs, one room, one engine.

- *Pass:* `owlshelf_relay_connections` is **1** (the relay is the oracle — no client-side
  self-report to trust), all three tabs see live updates, and closing the *owning* tab leaves
  the other two working. Then force the non-SharedWorker path (devtools override, or a build
  without `SharedWorker`) and repeat: exactly one tab holds `navigator.locks`, kill it, a
  survivor takes over with no duplicate mint and no lost op. Then tab mode: a second tab shows
  the single-tab notice and refuses writes rather than writing twice.

**RW-G4.** With a live socket, navigate away and press Back.

- *Pass:* the page restores from BFCache, the port is either alive or cleanly re-established,
  and the connection count returns to 1 — not 2, and not 0 forever.

**RW-G5.** 200 clients reconnect within one second (load generator, §4.2), `GLOBAL_CAP=150`.

- *Pass:* no `/metrics` sample (scrape at 100 ms during the storm) shows `connections +
  pending` above the cap; refusals are `1013` with a retry hint; `pending` settles to 0 within
  30 s (the G1 ledger does not leak); the server survives without a restart.

**RW-G6.** Through a real tunnel, connect four clients from four distinct egress IPs
(four networks, or VPNs). Note that a client cannot forge `CF-Connecting-IP` — the edge
overwrites it — so this needs real addresses, not a header trick.

- *Pass:* `banned_ips`/refusals show four distinct buckets, the 4th user connects, and a
  direct (non-tunnel) client cannot choose its bucket with a forged header.

**RW-G7.** One room, 10 connections, a client pushing 5 MB/s of ops.

- *Pass:* `owlshelf_relay_shed_frames` rises, `dropped{reason=…}` names the budget, **no**
  `1008` hygiene close occurs, egress stays under the governor, and after the burst a
  catch-up on a fresh client reconstructs the full state (shed ops were durable client-side).

**RW-G8.** On the VPS: 300 idle connections 10 min; then a 1 MB fan-out to 20 peers; then a
sustained 2 MB/s single room.

- *Record:* RSS, CPU %, p50/p95 frame latency, bytes out per frame, reconnect time.
- *Pass:* each §11.1 number is reproduced within ~20 % **or** the plan's table is rewritten
  with the measured value. A withdrawn claim is a pass; an unmeasured claim is not.

**RW-G10.** Deploy a visible change; on each platform, open the installed PWA.

- *Pass:* the new build is served without the user clearing site data (the SW `updateViaCache:
  "none"` + reload-once path), and a *stale* client that was mid-import does not leave a
  half-written shelf (the import is one transaction, so it either committed or it did not).
  This is the "pull the latest version on connect" behaviour; if a platform caches
  the old bundle until a second launch, that is a platform fact to document, not a bug to hide.

### 3.8 Gate H — the mailbox first, money second (RW-H1, RW-H2)

Gate H used to be one row because "paid mailbox" was one idea. It is two: the store, the
client work and token **verification** need no payment provider, no price and no permission to
charge — the plan draws that line itself (`§3.2`: *"Only verification is stateless; issuance is
a service"*). So H is split: **H1 proves the mailbox is correct and opaque; H2 proves the
business around it can be run.** Nothing in H1 charges anybody, and H2 does not start until H1
passes.

Both halves are still gate H. A failure in H1 blocks charging exactly as one in H2 would — the
split is about *what can be scheduled now*, not about a cheaper bar, and the three storage
clauses H1 carries are preconditions of charging rather than alternatives to caring about it.
A staging deployment is the prerequisite for both, and it is the only thing 7c-A is waiting on.

*On ids:* H1 keeps its number and loses its payment clause; H2 is new. A run record that cites
`RW-H1` before 2026-12-14 meant "the whole of gate H", so any record written from here on should
say which half it closed. Splitting an id is cheaper than leaving a gate that mixes a storage
property with a business decision, but it is still a change to a "stable" id and is recorded as
one.

**RW-H1 — the mailbox in staging, no money.** A staging relay with the store enabled, ~1 000
provisioned rooms (a loop, not a business), an operator-held test keypair in
`LICENSE_VERIFY_PUBKEY`, and a `REVOKED_TOKENS_FILE`.

1. Provision a room, upload ~500 ops from two devices, then read the store back at the
   datastore. *Pass:* every frame is byte-identical to the AEAD envelope a peer would send, and
   no plaintext name, room key or device key appears in the store, in the logs (O4) or under
   `/metrics` (O2). Grep for a distinctive item name — a negative that is only provable by
   searching.
2. Shorten the TTL (60 s on staging), let it elapse, and confirm expired frames are gone while
   two live devices still sync normally (overlap sync, no mailbox involved).
3. Take a third device to cursor 0 and demand history the TTL has dropped, **with no peer
   online**. Two acceptable outcomes, and the product must match whichever is true:
   - *if the snapshot is uploaded:* the mailbox answers snapshot + tail and the device
     converges — compare ROW COUNTS on both devices, not a screen;
   - *if it is not:* the device lands in `attention` with the missing-history copy naming a
     backup, and it must NOT report `synced`.
4. Rotate the key with a member offline and a mailbox entry pending under the OLD `keyGen`.
   *Pass:* an authorized client re-encrypts and re-uploads under the new generation; the
   returning member, presenting a valid token, reads the NEW generation; old-generation frames
   are gone or unreadable by design; nothing the member already had is lost.
5. Kill the store mid-upload and mid-sweep. *Pass:* no partial frame is ever served (a torn
   envelope fails its AEAD tag), the upload is retryable, and the sweep leaves no half-expired
   room readable-as-empty.
6. *Record:* bytes/room/day, sweep lag, upload and download throughput on one vCPU, and the
   exact log lines around a rejection. **`RW-D5` runs here too** if the rotation-notice store
   is built (bring the owner down and confirm the stale member learns of the rotation).

**RW-H2 — money.** Only after H1 passes, and only once the decision to sell has actually been
made.

1. In the payment provider's sandbox, buy for room X; the token lands in the client and the
   mailbox accepts it. Present the same token on a DIFFERENT device of that room: accepted
   (entitlement binds to the room, so any member may pay).
2. Present, in turn: an expired token; a token for another room; a token with a tampered
   signature; a token whose id is listed in `REVOKED_TOKENS_FILE`.
   - *Pass:* each is refused with a distinct reason, a valid unlisted token still works, and
     SIGHUP takes effect without a restart.
3. Lapse a subscription. *Pass:* the mailbox stops accepting NEW ops at expiry; everything
   already accepted is still delivered to a valid token; both devices fall back to peer sync
   with no read-only lock and no data loss (§3.1's settled rule).
4. Walk the recovery procedure the support runbook will describe: lost device, lost token,
   lost room key, and a token restored from a profile export.
5. *Pass, and this one gates everything else:* the operator can state in writing the custody of
   the Ed25519 issuance key (offline copy, who holds it, how it rotates), the refund and
   chargeback path, the retention/privacy/SLA statement, and the support contact. No charging
   until that paragraph exists — the absence of that paragraph is exactly what H was for.

### 3.9 Cross-cutting calendar items (RW-X1…RW-X5)

These are the ones that no amount of cleverness compresses: 24 h reaping, a 30-day notice
window, 14-day retention, months of growth, 8 days of ITP idleness. The unit tests prove the
*code path* with an injected clock; only the calendar proves the *policy* against real
traffic — in particular that a quiet room is not reaped and a live one is.

**RW-X4** deserves its own run: take a real database (or an accelerated corpus of 100 k ops),
record bytes-on-disk per 1 000 ops per table, and check it against §8.4's model. If the model
is off by more than ~2×, the storage advice in the plan is wrong and the export reminder is
under-scheduled.

---

## 4. Instrument before the run

A run that cannot be measured becomes an anecdote. Three gaps, in order:

### 4.1 Relay metrics

`/metrics` currently exposes connections, pending, rooms, queue depth, heartbeat misses,
`shed_frames`, `shed_bytes`, `banned_ips`, and `dropped{reason}`. Missing for RW-G7/G8:

- `owlshelf_relay_bytes_in` / `owlshelf_relay_bytes_out` — the pass criteria for "egress stays
  under the governor" need the actual denominator, not a subtraction of shed bytes.

Add them at the same place `charge_egress` already computes the frame size.

### 4.2 A load generator

`backend/tools/loadgen.py` (does not exist yet): N sockets with valid hellos, a storm mode
(all connect within one window), a room mode (M sockets in one room pushing framed traffic),
and a summary line of p50/p95 + refusals. It dials the relay directly, so every socket shares
one IP bucket — per-bucket behaviour is RW-G6, and needs the tunnel.

Node `ws` clients are enough for admission, egress, shedding, and storms. They are **not**
enough for anything in RW-G3/G4/G10 — those need engines.

### 4.3 A run record

One file per run, e.g. `tools/audit/runs/2026-12-01-g7.md`: commit sha, build sha, engine
versions, item IDs exercised, numbers, verdict, artifact paths (captures, screenshots, the
`/metrics` scrape). Without this, a "passed in November" claim cannot be re-checked, which is
the exact failure mode §13 exists to prevent.

---

## 5. What a local proxy cannot substitute

Written down so a later run does not quietly accept a substitute:

| Substitute | Cannot stand in for |
| --- | --- |
| Playwright WebKit | Safari: no ITP, no separate Home Screen container, no real `navigator.storage` policy, a different network stack |
| fake-indexeddb | Quota, eviction, a second real connection holding a version open, the engine's own storage backend |
| Node `ws` client | `Origin` enforcement, mixed content, secure-context rules, half-open sockets, BFCache |
| Node WebCrypto | Any browser's Ed25519 availability or its version gate |
| A loopback relay | Latency, jitter, reordering, edge timeouts, TLS, Cloudflare |
| An injected clock | Device sleep, NTP steps, ITP's wall-clock policy |
| A fake socket | The browser's reconnect behaviour, which is the thing under test |
| A unit test of the reaper | That a quiet room is not reaped and a live one is |
| Two engines over the in-memory relay (how 7a's restore is tested locally) | A real file picker handing back a `Blob`, a real 600 k-iteration KDF on a phone's CPU, a renderer killed mid-transaction, and a genuine second device whose storage is a different container |

---

## 6. If a run cannot happen: waivers

One machine, two engines (Gecko and Blink), no WebKit and no phone. Some items may ship
unrun — that is a product decision, and it must be written down instead of absorbed:

- a waiver names the item ID, the environment that was unavailable, the product consequence,
  and the mitigation **in the product** (e.g. Safari support declared "best effort" in §7.4's
  onboarding copy; `crypto.subtle` probed at startup with a real fallback message rather than
  a thrown error);
- a waiver does **not** move the gate: `owlshelf-code-vs-plan.md` §5.-1 keeps saying "not
  passed", with a pointer to the waiver;
- waivers are re-examined at every release, and a waiver for a first-run path (RW-G2, RW-A1)
  is the kind that turns into "the app does not work on my phone".

---

## 7. Closing an item

1. Run the procedure on the listed environment.
2. Record the numbers and artifacts (§4.3).
3. Update this file's row (or delete it) **and** `owlshelf-code-vs-plan.md` §5.-1, in the same
   commit as any code the run forced you to change.
4. If the run found a defect, it becomes a named regression test in the local suites — that is
   the only way a real-world finding stays fixed (§13's "every executed failure becomes a test").

## 8. Suggested order

Cheapest first, and it front-loads the items that can invalidate a design rather than a build:

1. **RW-G2** (an hour, and it can invalidate "Safari works") → **RW-B3** → **RW-D1**.
2. **RW-A1/A3/G1** WebKit pass — the upgrade and the engine nobody has run. One borrowed Mac
   or one iPhone closes more of this file than any other afternoon.
3. **§4.1 + §4.2**, then **RW-G5/G6/G7/G8** on the VPS with the tunnel — the whole relay
   section of §11 stops being a model at that point.
4. **RW-C1/C2/C3** on real networks; **RW-E1/E3** on real devices.
5. **RW-G3/G4/G10** across tabs, BFCache, and installs.
6. **RW-F1/F3/F4** are runnable as of 2026-11-30 (7a is code-complete: container, exporter,
   `load`, in-room `restore`), so they go with the next two-device afternoon. **RW-F2** joined
   them on 2026-12-14 (7b is code-complete: compaction, serving, GC — it needs an accelerated
   corpus, not months); **RW-D5** now waits on 7c-A's notice store rather than a "step 6 hole";
   **RW-H1** for 7c-A (a staging relay is the only prerequisite), **RW-H2** for 7c-B after it.
   **RW-D2**
   moved to the runnable set on 2026-11-24 (the pairing UI exists), so it can go with the
   D1/D3 batch.
7. **RW-X*** on the calendar, started as soon as there is a staging deployment — they are the
   only items that cannot be run late.
