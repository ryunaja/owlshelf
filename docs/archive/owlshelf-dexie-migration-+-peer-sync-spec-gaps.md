# owlshelf — where the plan needs more spec to function

**Date:** 2026-11-18
**Subject:** `owlshelf-dexie-migration-+-peer-sync-plan.md` (819 lines, pass 5)
**Companion:** `tools/audit/audit-history.md` (the defect audit; round 4 is §7)

---

## 0. Diagnosis: the plan is strong on invariants, weak on mechanisms

Read the plan as two documents layered on top of each other.

The **invariant layer** is good. "The cursor is the highest contiguous `authorSeq` prefix." "A delete leaves a tombstone." "The relay cannot forge durable state." "Counts are derived." These are precise, testable, and mostly correct. Three rounds of audit have hammered them into shape, and the 26 ledger defects were almost all invariant violations.

The **mechanism layer** is thin. What bytes go on the wire. What a signature covers. Where a snapshot is stored. What a command's ack contains. What happens when the leader dies mid-command. These are the questions an implementer asks on day one, and the plan answers most of them by restating the invariant in different words.

That is why the audit found what it found. **Roughly 12 of the 23 findings in audit 4 are missing spec rather than wrong design** — R4-P0-1 (no quarantine store), R4-P0-4 (no delete predicate), R4-P1-1 (no reachable-set rule), R4-P1-3 (two contradictory completion rules), R4-P1-4 (no chain in the snapshot), R4-P1-5 (no rotation notice), R4-P2-2/3/4/5/11/12. The design is not the problem. The problem is that the design is stated at a level of abstraction that leaves the implementation underdetermined.

**So the missing document is not more prose about invariants. It is an interface appendix** — types, byte layouts, state machines, and constants. The plan needs about 8–12 pages of that, and it needs it before step 3, because every gate from B onward depends on it.

Below: 7 gaps that block implementation, 10 that block a gate, 3 wrong premises, and 4 operational gaps.

---

## 1. Blocking gaps — two implementers would build incompatible things

### G1. Canonical encoding for everything that hashes or signs

**Missing.** The plan hashes and signs in six places and never defines the byte string:

| Consumer | Where | What it covers |
|---|---|---|
| Control-op signature | §6.7, §10.2 | roster-epoch, rotate-key, rehome payloads |
| AEAD associated data | §6.6 | "keyGen bound in the associated data" — and what else? |
| Consistency-audit digest | §6.6 | "sha256 over sorted `(table, rowId, winner, deletedAt)` tuples" |
| End-marker digest | §6.6 | "a digest of all served opIds" |
| Export manifest hashes | §8.3 | "per-section hashes" |
| Room hash | §9, §10.5 | `sha256(roomKey)` — this one *is* pinned: 64 hex chars |

**Why it blocks.** "Sorted" and "digest" are not encodings. Two correct implementations that sort differently, encode integers differently, or include a field the other omits will produce different digests for identical state. The consistency audit then reports divergence on a converged room, the repair ladder takes rung 2, and both devices rebuild forever. This is not a hypothetical: it is the default outcome of an underspecified digest.

**What to write.** One section, ~1 page:

- A canonical byte encoding: UTF-8, length-prefixed strings, big-endian fixed-width integers, arrays length-prefixed, no whitespace, no key ordering ambiguity (either sorted keys or a fixed field order per type).
- For each of the six consumers, the exact byte string, written out. E.g. `AD = "owlshelf/v1" || 0x00 || roomId || 0x00 || keyGen_be32 || 0x00 || kind`.
- A test vector per consumer: a known input and its expected hex digest. This is the only way to prove two implementations agree, and it is 20 lines of fixture.

**Gate:** B (digest), D (signature), F (manifest).

---

### G2. The snapshot has no store

**Missing.** §8.2 defines a snapshot's *contents*: "materialized rows + required tombstones/winner metadata + roster/keyGen + per-author high-water marks + media references". The v2 schema in §6.1 has nine stores — `profiles, locations, items, ops, outbox, pending, migrateStaging, files, meta` — and **none of them is a snapshot**.

**Why it blocks.** Compaction cannot be implemented. The catch-up path "peers whose cursor predates the retained tail receive snapshot + tail" has nothing to send. And the snapshot is the thing that makes the storage model bounded, so without it §8.4's entire sizing argument is unbacked.

This is the same class as N1 (`migrateStaging` absent from the schema), which cost a full round. The plan fixed that one by adding a store; it has not noticed that the snapshot has the same problem.

**What to write.** A `snapshots` store in the §6.1 table: primary key, indexes, and the invariant that exactly one snapshot per room is current. Plus: is the snapshot a row set (many rows) or a serialized blob (one row)? That choice determines whether "receive snapshot + tail" is a bulk put or a blob transfer, and it changes the catch-up chunking.

**Gate:** F.

---

### G3. Per-table payload validation

**Missing.** §6.1 says a row op carries "an optional `payload` validated per table and per type". §6.4 says a winning put "writes the payload content FLAT into the row". No field list exists for any table.

**Why it blocks.** The reducer writes payload fields directly onto the row, and the row also carries two reducer-owned columns, `winner` and `deletedAt`. §6.1 says those are "stripped at the facade boundary and never accepted from inbound envelopes" — that is a principle, not a mechanism. An inbound op with `payload: { winner: [0,0,0,"x","y"], deletedAt: 0 }` overwrites them if the implementation spreads the payload. The result is a row that is invisible (R4-P2-1) and whose winner metadata is attacker-chosen, which breaks the total order for that row permanently.

**What to write.** A table per row type:

| Table | Field | Type | Required | Constraint |
|---|---|---|---|---|
| items | `name` | string | yes | 1–200 chars |
| items | `stock` | integer | yes | 0–1e6 |
| items | `condition` | integer | yes | 1–5 |
| items | `tags` | string[] | yes | ≤32 entries, each ≤64 chars |
| items | `imageUrl` | string | no | scheme ∈ {`idb:`, `data:`, `https:`} |
| … | | | | |

Plus three rules: unknown fields are **dropped** (not stored, not rejected — rejecting would freeze the cursor, see R4-P0-1); `winner` and `deletedAt` are **never** writable from a payload; and a max payload size (the relay's 512 KB frame cap is the transport bound, but the client should reject far below it).

**Gate:** B (reducer), D (forgery).

---

### G4. Wire shapes

**Missing.** The envelope's *fields* are named (§6.6) but nothing is typed or encoded. Specifically absent:

| Item | Status |
|---|---|
| Envelope serialization | JSON text (the relay "parses frames as text") — but `body` encoding is undefined: base64 of `nonce‖ciphertext`? Separate fields? |
| Nonce | Size and generation. 96-bit random? Counter? Included in `body` or beside it? |
| AEAD associated data | See G1. |
| Hello shape | "a 64-char hash string, a UUID connectionId, a bounded roomId string, and an integer keyGen in range" — field names, and the bounds: roomId charset/length, keyGen range. |
| Presence frame | "the room's member connectionIds" — an array? An object with a generation? |
| **Heartbeat layer** | "a heartbeat `pong` is consumed, never routed". Is this a WebSocket protocol-level ping (the browser answers automatically, so the relay can count pongs but cannot carry a payload) or an app-level frame? The relay's 30s/2-miss rule works at either layer, but §6.6 says the consistency audit **piggybacks on the 30s heartbeat** — which requires an app-level frame. If the heartbeat is protocol-level, the audit has no ride. |
| Catch-up request | Shape, and **`requestId`** — it appears in the §14 sequence diagram (`catchup-reply chunks {requestId, chunkNo, end digest}`) and nowhere in §6.6. Without it, two concurrent catch-ups after a reconnect cannot be told apart. |
| Chunk ordering | Are `catchup-reply` chunks ordered? Can they interleave with another reply? What is `chunkNo`'s base? |
| Blob negative response | What does a peer send when it does not have the blob? Timeout? |
| Audit message | Shape. And the **bisect** step ("on mismatch, bisect by table") has no `kind` — the union is closed at `op, control, catchup-request, catchup-reply, blob-request, file-chunk, audit`. This is N7 again, one rung down the ladder. |
| Close codes | "close 1013", "refuse politely", "hygiene disconnect" — a table of codes and the client's response to each. |
| `moved` | Shape. |

**Why it blocks.** Every one of these is a decision two implementers will make differently, and several are not recoverable later: the heartbeat layer and the `requestId` change the protocol, not just the code.

**What to write.** A wire appendix: one JSON schema per message kind, the AEAD construction written out, and the close-code table.

**Gate:** C, D, G.

---

### G5. Command idempotency and port timeouts

**Missing.** §5.4's fallback ladder has follower tabs posting commands to a leader over BroadcastChannel. §6.3 says a command "awaits a commit ack". Nothing says what happens when the leader commits and then dies before acking.

**Why it blocks.** The follower retries. The retry re-reads the room, gets the next `authorSeq`, and mints a **second op** with the same semantic effect. For `putItem` that is two rows. The unique index does not help: the two ops have different seqs, so both are valid. There is no client-supplied command id anywhere in the plan.

The same gap exists one level down: `portRpc` has no timeout, so a dead worker leaves the caller's promise pending forever, and the dialog's "disable submit while saving" state never clears.

**What to write.** A `cmdId` (UUID) minted by the tab, carried in the command, and recorded in `meta` as `cmdId → opId` inside the mint transaction. A retry with a known `cmdId` returns the original ack instead of minting. Plus a `portRpc` timeout (e.g., 10 s) with a defined rejection, and the rule that a timeout is *not* proof the command failed — the caller must re-query.

**Gate:** B, G.

---

### G6. Migration mechanics

**Missing.** Beyond the delete predicate (R4-P0-4), the migration task is a nine-step list with no state machine:

- Chunk size and checkpoint granularity. "Chunked and checkpointed" — how many rows per chunk? What is written per checkpoint?
- `meta.migrate` shape. "progress in `meta.migrate`" — which fields? Per-table cursors? A phase enum?
- `meta.idmap` shape. "persist the old→new map in `meta.idmap`" — one meta row holding a 2,000-entry object, or one row per id? The former is a single large record rewritten on every chunk; the latter is an index scan.
- Is the app writable during migration? Step 8 implies yes (the UI offers retry/export); step 5 says the live stores are untouched. The combination is only safe with the idmap-scoped delete.
- What does the UI show during migration, and what happens if the user closes the tab mid-chunk?
- The `inventoryDB` field mapping — see W1, which may delete this requirement entirely.

**What to write.** A state machine: `idle → scanning → staging → promoting → promoted | failed`, with the exact `meta.migrate` record per state, the chunk size, and the resume rule for each state.

**Gate:** A.

---

### G7. Compaction trigger

**Missing.** §8.2: "The op log compacts to snapshot-plus-tail **BEFORE quota pressure**." §8.4: "compaction runs BEFORE quota pressure". No threshold, no event, no schedule.

**Why it blocks.** "Before quota pressure" is not a trigger. An implementer must invent one, and the choice determines the tail length, the storage bound, and how often a peer needs snapshot-plus-tail instead of a plain range. §8.4's tail rule ("≥ the longest expected peer absence, ~90 days of ops") is stated in days but implemented in ops, and the conversion needs the trigger to be defined.

**What to write.** A concrete trigger, e.g. `ops` count for the room > `TAIL_OPS` (default 20,000) **or** `estimate().usage / estimate().quota > 0.6`, whichever first; the tail rule in ops (`TAIL_OPS`), with the 90-day figure as the derivation; and the crash-resume behavior (compaction is idempotent because the snapshot is a pure function of the log).

**Gate:** F.

---

## 2. Gate-blocking gaps — the gate cannot be written without these

| ID | Missing | Why the gate needs it | Gate |
|---|---|---|---|
| **G8** | `meta` key namespace and record shapes | `clock` (global or per-room?), `deviceId`, `idmap`, `migrate`, `room:*`, notice flags. The schema says `meta` holds all of them and defines none. The clock question is load-bearing: a global clock serializes every room's mints on one meta row; a per-room clock does not, and the plan's §5 comment (`meta "clock"`, singular) implies global while the per-room cursor model implies per-room. | A, B |
| **G9** | Export file format | §8.3 gives a pseudo-structure, not a format. JSON or zip? How are `files` blobs encoded (base64 in JSON is +33%)? File extension? Max size? The KDF input, salt/nonce sizes, and what the manifest authenticates. | F |
| **G10** | QR payload encoding and size budget | §6.7 says "relayUrl and the anchor are base64url-encoded" — the fragment's overall structure is undefined. And the payload is large: roomId + relayUrl + keyGen + 256-bit key (43 chars b64url) + Ed25519 pubkey (43) + a signed roster (200+). That is ~350–450 bytes, which is a dense QR (roughly version 12–16 at ECC M) and hard to scan on a phone. The plan needs a size budget and a fallback (short code + relay-mediated exchange, or a file). | D |
| **G11** | GC trigger and grace | "GC runs per room, AFTER catch-up completes and its end digest verifies" — on what event? How often? What is the grace period for a blob referenced only by an in-progress export? | E, F |
| **G12** | Rebuild chunking and UI | "re-reduce the room's full op log into fresh materialized rows in one transaction" — for 12k ops that is one large transaction. Chunked? What if it exceeds quota? What does the UI show? Who decides to rebuild when two devices disagree? | B |
| **G13** | Error taxonomy | `cmd-error` carries what? A code enum (quota, constraint, validation, offline, timeout) and the user-facing string for each. Without it, every dialog invents its own. | E |
| **G14** | Sync status states | "badge state, sole-copy warning, catch-up progress" are named, never enumerated. The UI cannot be built from names. | E, G |
| **G15** | Notice flag definitions | §7.4: "Notice flags live in Dexie `meta`" — flag names, the "2nd session" definition, the 30-day re-nudge arithmetic, and what happens when the flag is absent (first run). | G |
| **G16** | Orphan quarantine presentation | §12.12: "orphans … are quarantined visibly, never hidden". A separate section? A badge? What action does the user have? | E |
| **G17** | Leave purge set | §6.7: "purge that room's rows, ops, files, and meta locally". Does that include the profile row? The room metadata? The notice flags? The exact set matters because the leave op must survive it. | D |

---

## 3. Wrong premises — spec that describes work that should not exist

### W1. `inventoryDB` has never existed in any browser — **RETRACTED 2026-11-24**

> **This claim is false and it caused a wrong migration source.** Checked against the
> deployed branch: `main:frontend/owlshelf/src/data/database.ts` opens raw IndexedDB with
> `DB_NAME = "inventoryDB"`, `indexedDB.open(DB_NAME, 1)`, and
> `createObjectStore("items", { keyPath: "id" })`. **Every browser that ran the deployed
> app has this database.** The section below is kept only as a record of the reasoning that
> went wrong; the migration's legacy source is raw `inventoryDB`, not a Dexie v1 store.
> Consequence, resolved 2026-11-24/25: `src/lib/migrate.ts` read a Dexie v1 `owlshelf-db`,
> a schema that existed only because the new build created it. The owner dropped the
> migration instead of re-pointing it, because the old data is mostly demo rows; the file
> and its stores are deleted and `src/lib/legacyNotice.ts` now discloses `inventoryDB` and
> offers a JSON dump without writing or deleting it. See `owlshelf-code-vs-plan.md` §5.12
> and §5.-2.

###### (original text, superseded)

**The plan says** (four places): step 2 "migrate real copies of BOTH legacy DBs"; §6.1 step 1 "Detect BOTH legacy databases (`owlshelf-db` v1 rows AND raw `inventoryDB`)"; step 7 "the untouched legacy `inventoryDB` still allow re-derivation"; step 8 "`inventoryDB` import requires a destination choice"; Gate A "Real v1 data + both legacy DBs migrate".

**The evidence.** `frontend/owlshelf/src/data/database.ts` defines `inventoryDB`. It was added in commit `3bd1909` ("add hopfully working db wrapper") and **never imported by any file** — `git log --all -S "data/database"` returns nothing, and `grep -rn "data/database" src/` returns nothing. A database that is never opened is never created. `DOCUMENTATION.md:417` calls the file "Legacy … This was an earlier implementation", which is where the plan's belief came from — but "legacy" there means "superseded before it shipped", not "deployed".

**Why it matters.** The plan specifies a second migration path, a destination-choice import wizard, a field mapping between two incompatible `Item` shapes, and a Gate A requirement — for zero users. Worse, the import wizard is a new attack surface (it ingests arbitrary rows into a room) and it is the only place where the two `Item` types disagree:

| Field | `inventoryDB.Item` | `owlshelf-db.Item` |
|---|---|---|
| `itemType` | `"book" \| "electronics" \| "etc"` (closed) | `string` (free-form) |
| `condition` | `number` | `1 \| 2 \| 3 \| 4 \| 5` |
| `imageUrl` | required | optional |
| `profileId` | absent | required after migration |

**What to write.** Either delete the requirement, or replace it with a census: "before building the import path, confirm with a real user-DB sample that `inventoryDB` exists; the current evidence is that it does not." If it is kept, the field mapping above must be specified (what does `"etc"` become? what happens to `condition: 7`?).

### W2. The `deviceId` localStorage migration is a phantom task

**The plan says** (§12.3): "one-time migration from the old localStorage key, then delete the key."

**The evidence.** `grep -rn "deviceId\|DEVICE_ID" frontend/owlshelf/src/` returns nothing. There is no old key. `useLocalStorage.ts` exists but is unused.

**What to write.** Delete the task. `deviceId` is minted fresh in `meta` on first v2 open.

### W3. Two type deltas are missing from the "known contract deltas" list

**The plan says** (§6.5): the deltas are `error` (string → Error) and `LocationSelectPage` losing `itemCount`.

**The evidence.** Two more are implied by the schema and not listed:

- `Item.profileId` is a new required field (§6.1, §6.4). It breaks 13 literals in `mockItems.ts` and `addItem`'s construction.
- `Location.itemCount` becomes derived, so the field should be removed from the type — which breaks `mockLocations` (6 literals) and `AddLocationDialog`'s `Omit<Location, "id" | "itemCount">`.

**What to write.** Add both to the delta list, or make `profileId` optional in the type and required in the reducer's invariant.

---

## 4. Operational gaps

| ID | Missing | Why it matters |
|---|---|---|
| **O1** | Relay config sources | The origin allowlist, the Ed25519 verification key, and the "optional tiny revoked-token-ID list" all need a home. The relay is stateless by design, so these are config files or env vars — the plan never says which, and a revoked-token list is state the statelessness argument says cannot exist. |
| **O2** | Metrics format | "Metrics endpoint on localhost only" — which metrics, in what format (Prometheus text?), scraped by what? |
| **O3** | Deployment units | `systemd MemoryMax/CPUQuota` are named without values; the cloudflared pod topology is described in prose but not as a compose file or unit list. |
| **O4** | Log format and retention | "log connections/bytes/errors, NEVER payloads or keys" — format, rotation, retention. |

---

## 5. What to write, in what order

The gaps are not equal. This order minimizes rework, because each item is a dependency of the next.

1. **G1 — canonical encoding.** Everything that hashes or signs depends on it, including the test vectors that prove two implementations agree. Nothing else can be finalized first.
2. **G2 + G3 — the two schema-level omissions.** The snapshot store and the payload allowlist. Both are table edits, both are load-bearing, and both are the same class of defect that cost a round each (N1, N14).
3. **G4 — wire shapes.** One JSON schema per message kind, the AEAD construction, the close-code table. This is the largest single piece of writing and the one that most changes the protocol.
4. **G5 + G6 + G7 — the three lifecycle state machines.** Command idempotency, migration, compaction. Each is a small state diagram plus the meta records it writes.
5. **G8–G17 — the gate-blocking set.** These can be written alongside the gate they serve, but not after it.
6. **W1–W3 — the corrections.** W1 is a deletion, not a spec. Do it first; it removes work.

**A note on form.** The plan's prose is good and should stay. What is missing is a different kind of document: an appendix of types, byte layouts, and state machines, with test vectors. Roughly 8–12 pages. It is not a rewrite, and it does not reopen any of the 26 ledger decisions — it fills in the layer beneath them.

---

## 6. Summary

| Category | Count | Blocks |
|---|---|---|
| Blocking gaps | 7 | Implementation (G1–G7) |
| Gate-blocking gaps | 10 | Gates A–G (G8–G17) |
| Wrong premises | 3 | Work that should not exist (W1–W3) |
| Operational gaps | 4 | Deployment (O1–O4) |

**The one-line answer to "where does the plan need more spec":** in the layer between the invariants and the code — the bytes, the records, and the state machines. The invariants are done. The mechanisms are not, and 12 of the 23 audit findings are symptoms of that rather than of a wrong design.

**The highest-value single item is G1.** Without a canonical encoding, the consistency audit — the plan's only runtime safety net — cannot distinguish a converged room from a divergent one, and the repair ladder will rebuild forever on rooms that are already correct.
