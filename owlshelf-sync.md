# owlshelf — shared sync: as built, the rules, and what is left to ship

**Status 2026-12-14, branch `feat/sync-core`.** This is the one document for the
sync/backup/relay subsystem. It replaces six long ones (5 371 lines), which are preserved
verbatim in [`docs/archive/`](docs/archive/) for narrative depth — read them for *why a
decision was fought over*, never for *what the code does now*.

---

## 0. The release being prepared: the free one

**Ship target: client + stateless relay. No mailbox. No payment.** This is a scope decision,
not a partial implementation:

- The app has **no paid surface**: no price, no purchase flow, no licence check, no mailbox
  UI, no "upgrade" prompt. Verified by search, not by memory — the only hits for
  `paid|mailbox|licence|subscription` in `src/` are LiveQuery subscriptions and the
  pre-existing `business` profile label, which is a data-model field, not a tier.
- **Nothing in the shipping path depends on 7c.** The relay's config deliberately omits
  `LICENSE_VERIFY_PUBKEY` and `REVOKED_TOKENS_FILE` (`backend/app/relay/constants.py`), so it
  cannot even imply it authorises anything.
- A room with no relay works: a shelf nobody has shared stays local, reports `synced` (not
  "connecting" forever), and syncs the moment a peer appears on the same relay.
- **A networked release must be built with `VITE_RELAY_URL` set.** Without it there is no
  default relay at all (rule 46), by design: a phone dialling `localhost` is a worse failure
  than a shell with no sync. Deployment instructions: `DEPLOYMENT.md` §5–§6.
- The mailbox remains a **later product**, split into 7c-A (the store, no money) and 7c-B
  (money — the only part gate H guards). Both are post-ship; §4 says what they need.

What still stands between the code and a release is **real-world verification**, not
features. Per plan §13, the free release needs gates **A–E + G**; the export/compaction
additions additionally need **F**. §5.2 is the register.

| Gate | What it proves | State |
| --- | --- | --- |
| A | First run, legacy disclosure, quota, old tabs | Code complete; **RW-A1 open** (real browser, real `inventoryDB`) |
| B | Reducer permutations, crash mid-transaction, real clocks | Code complete + property tests; **RW-B1/B2/B3 open** |
| C | Fresh/gap/interrupted/symmetric catch-up on real networks | Code complete; **RW-C1…C5 open** |
| D | Forgery, replay, cross-room, revocation, hostile relay | Code complete; **RW-D1…D5 open** (D2 runnable now) |
| E | Media, UI, retention under real storage pressure | Code complete; **RW-E1…E4 open** |
| F | Export/import/restore/compaction against real files and devices | Code complete; **RW-F1…F4 open** (F2 runnable now) |
| G | Real browsers, workers, load | Code complete; **RW-G1…G11 open**, `RW-G2` is the pre-flight |
| H | **Not in this release.** Was the paid mailbox; now only 7c-B | Out of scope |

---

## 1. State of the build

| Step | State | Evidence |
| --- | --- | --- |
| 1 — raw-IDB compatibility | done | `versionchange` close/reload, blocked banner (`db.ts`) |
| 2 — Dexie + first run | done | `owlshelf-db` v2; create/join/import; **legacy migration dropped** — `inventoryDB` is disclosed, dumped as JSON, never read or deleted (`legacyNotice.ts`) |
| 3 — protocol core | done | `hlc.ts`, `cmd.ts`, `reduce.ts`, `outbox.ts` + the harness (§5.1) |
| 4 — media, live UI | done | `capture.ts`, `mediaUrl.ts`, `blobDemand.ts`, `hooks.ts` |
| 5 — relay + catch-up | done | `socketHub.ts`, `sync.ts`, `catchup.ts`; backend `285 passed` |
| 6 — pairing, roster v2 | done | `pairing.ts`, `roster.ts`, `rooms.ts`; `rosterV2.test.mjs`, `pairing.test.mjs` |
| 7a — export/load/restore | done | `exportFormat.ts`, `backupExport.ts`, `backupImport.ts`, `restore.test.mjs` |
| 7b — compaction, serving, GC | done | `snapshot.ts`, `blobGc.ts`, `catchupSnapshot.test.mjs`, `blobGc.test.mjs` |
| 7c-A — mailbox, no money | **not started** | needs a staging relay; plan in §4 |
| 7c-B — money | **not started** | gate H; needs 7c-A proven first |

Local suites, all green at hand-off: **client 579 checks**, **backend 285 passed**,
`tsc -p tsconfig.app.json`, `eslint src harness`, `npm run build`.

---

## 2. How it works, as built

**One writer.** Every mutation is a *command* (`cmd.ts`) executed inside one Dexie
transaction in the worker (or the leader tab). Commands are idempotent by `cmdId`
(`meta["cmd:<id>"]`), so a retry after a leader death commits once. Nothing in a tab writes
rows directly.

**The log is the truth; rows are a cache.** A command mints an op (`hlc.ts` clock, per-author
`authorSeq`), appends it to `ops`, and applies it to the row tables through `reduce.ts` — one
total order, tombstones as a row state, cursors that only move forward over *filled* slots
(`pending` indexes the beyond-prefix ops, `quarantine` holds refused ones).

**The outbox is the delivery queue.** Every minted op gets an `outbox` entry; a 5 s drain
sends what is pending to a live socket, and an entry clears when a peer's advertised cursor
covers it (three sources of that proof: a catch-up request's cursors, an end marker's
responder cursors, an audit's high-water marks — each authenticated, since presence only
carries connection ids).

**Catch-up is symmetric and targeted** (`catchup.ts`). The request fans out to every presence
member; replies are *elected* by a ladder (lowest connection id first, each later rank
suppressing for `RESPONDER_SUPPRESS × rank`). A reply carries ops plus an end marker with the
responder's cursors, `lowWater` (the lowest seq it can still serve) and, when it applied, a
snapshot. Completion is one verified end marker *and* a clear `SETTLE` window; a verified
marker that admits a hole returns `gap`, which names ONE peer, so the engine re-requests the
rest and only reports `attention` when none are left.

**Compaction is a pure function of a prefix** (`snapshot.ts`). A snapshot is the state after
the covered ops, folded with the same `applyOpToRow` the live reducer uses, digested over
key-sorted JSON, and rebuilt incrementally (each run folds only the increment onto the
previous rows). Pruning the covered ops is safe only because catch-up can *serve* the snapshot
ahead of the tail, and a receiver adopts it only after recomputing the digest and verifying
the roster chain against the pinned `ownerPub`. Blob GC runs behind that verified marker plus
`SETTLE`, once per 24 h (`blobGc.ts`).

**Media is content-addressed and pulled on demand** (`blob.ts`, `blobDemand.ts`): `idb://<hash>`
in a row, chunks bounded so a sealed frame fits the relay's 512 KiB cap, and a hash that does
not match the name it was requested under is never stored.

**The roster is signed** (`roster.ts`). The owner mints epoch 1 (it travels in the QR with
the owner's public key, pinned forever); later epochs are owner- or manager-signed and
monotonic; a revoked device stops writing because its next epoch never arrives, and a
rotation re-keys the room rather than trusting a grace list. Authority is checked, never
inferred: `mayAuthorizeReset`, `canMintRoster`, `canManage`.

**Export is a sealed archive** (`exportFormat.ts`, `backupExport.ts`): header + manifest +
rows + blobs, PBKDF2-600k, AES-256-GCM per section, per-path AAD, **no op log, no room key,
no device identity**. `load` re-roots (fresh room id, fresh key, epoch-1 anchor signed
locally); `restore` re-materialises forward behind a signed `reset` op from the owner or a
`recovery` device.

**The relay is stateless** (`backend/`): opaque AEAD envelopes routed by room hash, admission
as a reservation, egress charged per recipient, `/metrics` loopback-only, and `moved` served
from operator config. It never holds plaintext, keys, ops or cursors.

---

## 3. Rules you must not re-derive

One line each. Most were found by execution; the archive has the story.

### 3.1 Order and identity

1. The total order is `(hlcTs, hlcCounter, rank, deviceId, opId)`, and `profiles` ranks
   before the row tables. Any second implementation of it is a divergence waiting.
2. A rejected op must never freeze its author's successors: a quarantined slot is *filled*
   for cursor purposes.
3. An inbound op with a same `authorSeq` but a different `opId` is a FORK, not a duplicate.
4. A received far-ahead HLC advances the local clock inside the adoption transaction, before
   the next mint — otherwise the mint collides.
5. A hostile far-future HLC is rejected as malformed; absorbing it (clamping to `ts+1`)
   split rooms permanently.
6. Dedup runs before the clock check.
7. The reducer always writes `deletedAt` (null for live rows); an absent field is a bug, not
   a default.
8. `winner`, `deletedAt`, `id` and `profileId` are never payload-writable.

### 3.2 Catch-up and the wire

9. `requestId` is required: two catch-ups after a reconnect cannot be told apart without it.
10. `lowWater` is required in an end marker; a marker without it is a gap, never "serve from 1".
11. The serve boundary is `max(cursor, snapshot cutoff)`, computed on BOTH sides — the
    responder picks what to send from it, the requester recomputes it from the *verified*
    snapshot.
12. A gap is a fact about ONE peer: remove that connection from the round, ask the rest,
    report `attention` only when the set is exhausted. Clear the set on presence change.
13. Chunks are strictly ordered by `chunkNo` across snapshot AND ops; a missing chunk breaks
    the session, it does not skip.
14. Chunk budgets are DERIVED from `FRAME_CAP` (512 KiB), never stated: `blob.ts` uses
    293 888 (two base64 expansions), `catchup.ts` uses 209 715 (one expansion plus JSON
    escaping). A frame over the cap is dropped by the relay's protocol layer, not fragmented.
15. A sealed body that names a `deviceId` is the only authenticated conn → device mapping;
    presence carries connection ids only.
16. `catchup-started` is needed because "will not start" is unobservable without an
    announcement.
17. Every body carries `deviceId` where the ack rule needs attribution; `file-chunk` also
    carries `contentType`.
18. A snapshot's end marker names its digest, and bytes without a name (or a name without
    bytes) are a contradiction, not a retry.

### 3.3 Snapshots, retention, GC

19. A snapshot is the state after the COVERED PREFIX — never the live rows, or "snapshot +
    tail" applies the tail twice.
20. The digest is over key-sorted JSON, because IndexedDB does not promise key order.
21. Adoption merges by winner and moves cursors FORWARD only; it never bulk-overwrites.
22. A snapshot compaction folds the increment onto the previous snapshot's rows; after a
    prune the log no longer starts at seq 1, so folding "the covered ops" alone would delete
    the room.
23. A previous snapshot is verified before being used as a seed.
24. Pruning never takes an op whose outbox entry is `pending` (`drainOutbox` skips a miss);
    acked/dead receipts go with their ops.
25. An unchanged prefix is `already-current`, not a rewrite.
26. Blob reachability = rows ∪ retained ops ∪ snapshot `mediaRefs` ∪ held. GC needs a
    verified end marker AND `SETTLE`, at most once per 24 h.
27. The audit digest's log-shaped input is per-author ADOPTED depth, never the stored op
    count: pruning makes stored counts differ between healthy peers, which reads as
    `rebuild` forever.

### 3.4 Roster, trust, rotation

28. `ownerPub` is pinned from the QR (or minted at create) and every epoch verifies against
    it — not against the key the epoch carries.
29. A snapshot's roster chain is verified against that pin before a row is materialised; an
    epoch whose number equals the anchor's must BE the anchor, byte for byte.
30. No trust-root field in the snapshot: a snapshot is transient and regenerable, so
    `SNAPSHOT_VERSION` is a free bump (unlike the export, which a user keeps).
31. A joining device proves key possession with a signed, nonce-bound claim; the nonce makes
    a removed device's old admission unspendable.
32. Roles are `owner | manager | writer | reader`; `reader` is advisory until row ops carry
    signatures, and the UI must say so rather than imply enforcement.
33. Rotation re-keys (new hash, no grace list); the old room's owner device serves a signed
    notice for 30 days so a stale member stops minting into a dead room.
34. The in-room `restore` discards other people's work, so it is a signed control op
    authorisable by the owner or a `recovery` device — never a client-side convention.
35. Leaving purges an exact set (`§15.17`) and never its own leave op: mint the op + outbox
    entry first, purge second.

### 3.5 Relay

36. Admission is a RESERVATION (pending → admitted), so a reconnect storm cannot overshoot
    the cap between observing and recording.
37. Egress is charged per recipient, in bytes, at the routing boundary.
38. Forwarded headers are trusted from loopback only (the tunnel is on loopback); anything
    else can spoof its IP bucket.
39. `FRAME_CAP` is enforced by uvicorn (`--ws-max-size`) and re-checked in the process.
40. `moved` is matched by request path from operator config only.

### 3.6 Platforms

41. `crypto.subtle` needs a secure context: `http://<LAN-IP>` on a phone is NOT one. Use the
    tunnel.
42. iOS Home Screen PWAs get a separate storage container from Safari — the onboarding copy
    must say so before the user creates data.
43. UA may only modulate advisory COPY; no protocol, storage or sync branch may depend on it.
44. `persist()` denied, quota errors and eviction are warnings on every platform; only the
    Safari-specific text is UA-gated.
45. Media is already compressed at capture (WebP q0.8); do not add a compression step to
    compaction.
46. **A release build has no default relay.** `ws://localhost:8000/ws` is gated on
    `import.meta.env.DEV`, so `npm run build` with no `VITE_RELAY_URL` yields
    `DEFAULT_RELAY_URL === null` and an unpaired room stays local. Shipping the dev fallback
    would have had every phone dialling its own port 8000 and blaming a relay nobody gave it.
    `resolveDefaultRelayUrl` is the tested contract; the built bundle was checked at both ends
    (no env → `null`, env set → that URL). **`VITE_RELAY_URL` is therefore mandatory for a
    networked release** — a build without it is a local-only shelf, silently, by design.
47. **The dev panel and the whole `dev-*` command surface are compiled out of a release.**
    `PANEL_ENABLED = import.meta.env.DEV === true || import.meta.env.VITE_DEV_PANEL === '1'`
    gates a `lazy()` import, so a default build emits no `SyncPanel-*.js` chunk at all; and
    `devToolsEnabled()` makes `dispatch` refuse `dev-state`, `dev-import-room`,
    `dev-export-room`, `dev-set-relay` and `dev-op` with a validation error. The gate is not
    cosmetic: **`dev-import-room` takes an unsigned room blob and writes it past the roster**,
    which is a signature check that does not exist. Absent env (Node, harness) is *not* a
    release — both helpers default to "dev tools available" so the suites keep working.
    Verified by bundle inspection: 2 chunks without the flag, 3 with it.

---

## 4. Not built

| Item | Why it is not here | What it needs |
| --- | --- | --- |
| **7c-A — the mailbox**, no money | Out of the ship scope; also genuinely decidable later | A staging relay. Store (ciphertext per room, deduped by `[roomId+deviceId+authorSeq]`, TTL-swept), stateless token verification against an operator-held test key, client re-encryption of the backlog on rotation, and a decision: upload the snapshot so a post-TTL device still restores, or refuse and say "restore from a backup". Plus the copy: not blobs, not a backup, TTL ≠ full history |
| **7c-B — money** | Gate H | 7c-A proven on staging first, then token issuance as a service, key custody, refunds/revocation, recovery, support, SLA |
| **Baseline `putProfile` op at create** | Deferred with its cost measured | A joiner currently cannot learn the owner's shelf NAME until the owner renames. The fix changes the op log of every new room, touches ~29 harness call sites, and interacts with `decideAck` for a peerless room |
| **Audit rung 2 — the rebuild** | Rung 1 (catch up) is implemented; rung 2 reports `attention` and stops there | A deterministic rebuild from the log into fresh rows, swapped in one transaction (§15.12). An honest badge today, not a lie |
| **Succession** | Design only (`docs/archive/`) | Owner death, recovery devices, roles — roster v2 shipped the authority checks it will build on |
| **The notice server on the old room hash** | `RW-D5`; §6.7's notice is served by the owner's device, so an owner who is offline warns nobody | The same TTL'd store 7c-A needs. Build it there or name why not |

---

## 5. Verification

### 5.1 Local — run all five before and after any change

```bash
cd frontend/owlshelf
env -u LD_LIBRARY_PATH npm run harness            # 579 checks; -- --suite "<name>"
env -u LD_LIBRARY_PATH npx tsc -p tsconfig.app.json --noEmit
env -u LD_LIBRARY_PATH npx eslint src harness
env -u LD_LIBRARY_PATH npm run build
cd ../../backend && env -u LD_LIBRARY_PATH .venv/bin/python -m pytest -q   # 285
```

`env -u LD_LIBRARY_PATH` is required on this machine. The harness runs the SHIPPED modules
against real Dexie on `fake-indexeddb`, with an injected clock and randomness; the
integration suite drives the real client against the real relay.

### 5.2 Real world — the residue no local test can close

One line per item here; the procedures are in
[`docs/archive/owlshelf-gate-backlog.md`](docs/archive/owlshelf-gate-backlog.md) §3, which
stays authoritative for *how* to run them.

**Needs the world (code exists):** `RW-A1` the legacy notice against a real `inventoryDB` ·
`RW-B1` worker/tab death mid-transaction · `RW-B2` a real clock step · `RW-B3` a captured
frame with no key on the wire · `RW-C1` half-open socket, `RW-C2` Wi-Fi↔LTE, `RW-C3` relay
restart mid-blob, `RW-C4` Cloudflare idle timeout, `RW-C5` two-island partition · `RW-D1` a
second origin, `RW-D2` a revoked device writing, `RW-D3` a replayed capture, `RW-D4` a hostile
relay · `RW-E1` media across two devices, `RW-E2` eviction under pressure, `RW-E4` 5–50 MB on
a phone · `RW-F1` export→wipe→import, `RW-F3` sole-copy load, `RW-F4` in-room restore, `RW-F2`
compaction + a post-prune joiner (accelerated corpus, not months) · `RW-G1` WebKit/iOS/PWA,
`RW-G2` Ed25519 per engine (**pre-flight — a failure here blocks every profile creation**),
`RW-G3` the worker ladder, `RW-G4` BFCache, `RW-G5` reconnect storm, `RW-G6` four IPs through
the tunnel, `RW-G7` ten connections in one room, `RW-G8` the VPS numbers, `RW-G9` UA spoof,
`RW-G10` PWA update, `RW-G11` real `wss://`.
**Needs code first:** `RW-D5` (7c-A's notice store).
**Calendar:** `RW-X1` 24 h reaping · `RW-X2` the 30-day notice window · `RW-X3` retention at
volume · `RW-X4` growth/GC over months · `RW-X5` ITP eviction.

Closing an item = run the procedure, record the numbers, update the archive copy and this
file in the same change. Reading the code is not a run. Harness-green has never been evidence
about any of the above.

---

## 6. History

| File | What it holds |
| --- | --- |
| [`owlshelf-sync-plan.md`](docs/archive/owlshelf-sync-plan.md) | the full design spec: protocol, platform rules, relay, capacity model, the §15 interface appendix (bytes, records, state machines), and the §13 gate definitions |
| [`owlshelf-code-vs-plan.md`](docs/archive/owlshelf-code-vs-plan.md) | every divergence from that spec with Plan/Code/Why, the per-step closure notes, and the audit-4 defect narratives |
| [`owlshelf-gate-backlog.md`](docs/archive/owlshelf-gate-backlog.md) | the `RW-*` register with full procedures, environments and pass criteria |
| [`owlshelf-next-work.md`](docs/archive/owlshelf-next-work.md) | the sitting-by-sitting working plan that produced §1 |
| [`owlshelf-dexie-migration-+-peer-sync-spec-gaps.md`](docs/archive/owlshelf-dexie-migration-+-peer-sync-spec-gaps.md) | the spec-gap review (W1/W3 retractions, the migration premise that was wrong) |
| [`owlshelf-ownership-succession.md`](docs/archive/owlshelf-ownership-succession.md) | succession design: owner death, recovery devices, the open decisions |
| [`backend-RELAY-GAPS.md`](docs/archive/backend-RELAY-GAPS.md) | the relay review ledger's narratives (G1–G7); the table now lives in [`backend/README.md`](backend/README.md) |
