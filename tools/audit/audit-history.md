# owlshelf — Audit History (rounds 1–4)

**Consolidated:** 2026-11-18
**Subject:** `owlshelf-dexie-migration-+-peer-sync-plan.md` (819 lines, pass 5) — at the repo root
**Companion:** `owlshelf-dexie-migration-+-peer-sync-spec-gaps.md` — the interface appendix the plan still needs (repo root)
**Harness:** this folder — see `README.md`

This document replaces five separate audit files. It records what each round found, how the
defect IDs relate, what is still open, and the fix plan. It does not re-audit: every status is
taken from the round that established it.

---

## 0. How to read this

Four rounds have audited this plan. Each round rewrote it, and each rewrite closed the named
defects while introducing narrower ones. The pattern is the finding:

> **Each rewrite closes the named defect and leaves a narrower one in its place.**

Round 2 closed round 1's eight P0s at the design level and introduced ten blocking defects.
Round 3 closed six of those and introduced five P0-class defects — two of which re-open the
original P0s one layer down. Round 4 found that the plan's *text* is now largely correct while
its *behavior* remains unproven, and that the remaining P0s are places where the plan specifies
a step by **intent** rather than by **predicate**.

The rule round 4 applies, and the one this history adopts:

> **A fix is proven only by evidence that is not the plan saying it is fixed.**

"§6.4 rejects a resolve without content" is not evidence that resolves without content are
rejected; it is evidence that the author intended them to be. Three rounds have failed on that gap.

### Status vocabulary (round 4)

| Status | Meaning |
|---|---|
| **PROVEN (exec)** | A check ran and passed. The check is in the harness. |
| **PROVEN (text)** | The defect was *about the text* (a contradiction, a wrong field name, a missing gate item). Reading the corrected text is the right evidence, because the text is the artifact. |
| **ELIMINATED** | The defect was a code-level error and the code is gone. Nothing remains to be wrong — but the design question it exposed may still be unproven. |
| **UNPROVEN** | The plan asserts the behavior. Nothing demonstrates it. Not a defect, not a fix — an open question. |
| **UNPROVEN + GAP** | Unproven, *and* the text is incomplete or contradicted, so an implementer must guess. |
| **OPEN** | Affirmatively not fixed. |

---

## 1. The rounds at a glance

| Round | Audited | Plan size | Verdict | Found |
|---|---|---|---|---|
| 1 | The original plan | 862 lines | Not implementation-safe | 8 P0 + 6 other areas |
| 2 | The rewritten plan | 976 lines | Not implementation-safe yet | 10 blocking (8 P0, 2 P1) + 7 P1 + 5 P2 |
| 3 | The plan after round 2's fixes | 1095 lines | Closer, still not implementation-safe | 21 new (5 P0, 10 P1, 6 P2) |
| 4 | The plan after round 3's fixes (pass 5) | 819 lines | Text much better; behavior largely unproven | 26 re-adjudicated + 23 new (4 P0, 7 P1, 12 P2) |

Round 2's verdicts on round 1's 14 areas: **2 fixed, 3 mostly fixed, 9 partial.**

Round 3's verdicts on round 2's 22 defects: **2 fully fixed, 4 fixed with a residual, 4 partial;
6 of 7 P1s fixed, 1 not; 4 of 5 P2s fixed, 1 acknowledged.**

Round 4's verdicts on the 26 open defects: **5 proven by execution, 5 settled by the text,
3 eliminated, 12 unproven (6 with gaps), 1 not fixed at all.**

### The five documents this replaces

| File | Round | Lines |
|---|---|---|
| `...-audit.md` | 1 | 487 |
| `...-plan-review.md` | 2 | 228 |
| `...-plan-audit-2.md` | 3 | 192 |
| `...-audit-consolidated.md` | 1–3 reconciliation | 319 |
| `...-audit-4.md` | 4 | 426 |

---

## 2. The ID scheme

Round 1 and round 2 both number their blocking defects `P0-1` … `P0-8` / `P0-10`, but they are
**different defects**. A straight merge would silently overwrite one set with the other. This is
why the prefixes exist.

| ID | Round 1 means | Round 2 means |
|---|---|---|
| P0-1 | Version 2 does not migrate existing inventory into sync | Re-pair after rotation is broken |
| P0-2 | The op schema cannot support its queries or wire format | No roster trust anchor |
| P0-3 | The HLC is neither worker-only nor a safe logical clock | Targeted catch-up cannot address a peer |
| P0-4 | LWW is arrival-order dependent; local writes bypass conflict resolution | The outbox never drains |
| P0-5 | Catch-up cannot guarantee history transfer; outbound durability is illusory | The cursor can regress and stick |
| P0-6 | Rotation and revocation do not revoke access | `resolve(keep:"row")` materializes the wrong row |
| P0-7 | The relay and importer permit forgery and cross-room leaks | The table allowlist is a comment, not code |
| P0-8 | The relay skeleton does not implement its own rules | `hlcReceive` is never called |
| P0-9 | — | Sequence allocation is not serialized |
| P0-10 | — | Migration leaves the old rows in the live stores |

**Prefixes used throughout:**

- **A-** round 1 defects
- **R-** round 2 defects
- **N-** round 3 defects
- **R4-** round 4 defects

Original IDs are kept in parentheses where a source document used them.

---

## 3. Round 1 — the original plan (862 lines)

**Verdict: not implementation-safe.** It must not be implemented phase-by-phase as written, and
the relay must not be enabled against the proposed op, catch-up, rotation, or media protocols.

The plan had a useful product direction, but its skeletons could lose preexisting data, diverge
replicas, strand offline writes, leak data across rooms, and allow a relay or revoked member to
retain or forge access. Several snippets referenced missing indexes, undefined names, or
incompatible APIs and would have failed before synchronization could be tested.

The central conclusion was not that the skeleton needed a few patches. The op identity, clock,
reducer, cursor, authorization, and retention models had to be replaced as one coherent design.

### The eight P0s

| ID | Defect | Core evidence | Required correction |
|---|---|---|---|
| A-P0-1 | Version 2 does not migrate existing inventory into sync | No `.upgrade()` callback, no backfill, no room metadata, no baseline ops. Two legacy DBs (`owlshelf-db`, `inventoryDB`). Deterministic seed IDs (`profile-personal`, `loc-home-shelf`, `p1`) collide across installs. | Resumable migration snapshot: detect both DBs, create room metadata, remap IDs with a persisted old→new map, emit a complete idempotent baseline, define the `inventoryDB` import, reject nonempty joins. |
| A-P0-2 | The op schema cannot support its queries or wire format | Missing `rowId` index; two-part index ranged by three-part bounds; uniqueness claimed but not declared; local `++seq` can leak onto the wire; dedup and application are not one atomic decision. | UUID `opId` primary key; `&[roomId+deviceId+authorSeq]`; `[roomId+table+rowId]`; never transmit a local auto-increment key. |
| A-P0-3 | The HLC is neither worker-only nor a safe logical clock | Tab-owned mutations call `hlcNow()`; `counter & 0x3ff` wraps at 1024; remote counter ignored; module state starts at zero; equal HLCs have no total order; malformed/future HLCs poison the clock. | One writer allocates HLC and `authorSeq`; persisted high-water state; unmasked bounded counter; standard receive-max rule; total order; validate before `hlcReceive`. |
| A-P0-4 | LWW is arrival-order dependent; local writes bypass conflict resolution | `.last()` selects by insertion order, not max HLC; equal-HLC put/put and put/delete have no tiebreak; local writes bypass the winner; hard delete loses the tombstone; `recentPut` is 30 ms, not 30 s. | Replace the reducer: tombstones, winner metadata, full total order for local and remote, conflicts derived from ordered ops. |
| A-P0-5 | Catch-up cannot guarantee history transfer; outbound durability is illusory | Fresh cursor returns no history; max-HLC cursors skip gaps; pull-only replication strands offline ops; cursor updates non-atomic; replies have no request identity or completion; outbound messages can be dropped. | Contiguous `authorSeq`; cursors are contiguous prefixes; symmetric catch-up; durable outbox; targeted request/reply with end digests. |
| A-P0-6 | Rotation and revocation do not revoke access | `rotateKey` broadcasts `newKey` to the room; 30-day old-key grace; roster roles are plain data; `deviceId` self-asserted; rotation object is not a valid op; offline leave purges its own evidence. | Re-pair all members after revocation, no grace, no key broadcast — or per-device wrapped keys. Owner-signed roster epochs; per-device signatures on control ops. |
| A-P0-7 | The relay and importer permit forgery and cross-room leaks | Relay forwards arbitrary JSON; membership-only check; cross-room catch-up and blob exfiltration; dynamic `db[op.table]`; client-hash/relay-hash mismatch. | Canonical versioned envelope; room-bound AEAD; per-device signatures for control ops; allowlist types and tables; authorize catch-up against the socket's bound room. |
| A-P0-8 | The relay skeleton does not implement its own rules | Aliases and expiry are dead code; restart loses security state; socket identity contradicts the multi-context design; heartbeat/frame/rate limits are prose; sequential sends block the room; multi-process fan-out has no shared state. | One explicit room/generation lookup; key by `connectionId`; bounded per-connection writers with concurrent fan-out; enforce a single-process or shared-state topology. |

### Other production blockers

The plan cites these by their original numbering (`audit 4.1.5`, `audit 4.2.6`, …), so the item
numbers are preserved here.

**§4.1 Media**

1. `idb://` is not an image source — browsers cannot resolve a custom scheme from IndexedDB.
2. Existing media needs a migration policy — data URLs and seeded HTTPS covers.
3. Hash and transfer validation are absent.
4. Current-unreferenced GC contradicts retained history.
5. Global content dedup makes room purge unsafe.
6. Save failures currently close the dialog and discard input.

**§4.2 Migration and UI contracts**

1. The first upgrade can be blocked by old tabs.
2. The hook skeleton breaks existing mutation/error contracts.
3. Global search remains stale.
4. Soft-deleted rows remain visible and counted.
5. New installs reach a dead end.
6. `itemCount` is non-atomic and order-dependent.
7. Location deletion, orphan, and move semantics are undefined.
8. The SharedWorker fallback is only a name.

**§4.3 Build and configuration** — `dexie`, `dexie-react-hooks`, `nanoid` absent; duplicate
`const room`; undefined `metaDB`; `DEVICE_ID` vs `deviceId`; dynamic `db[op.table]`; DOM-only
tsconfig; two manifests; missing `favicon.svg`; `48x46`; dev SW enabled.

**§5.1 Durability** — sync is not backup; "never delete" eventually fails on quota; export/import is
not a safe backup format.

**§5.2 Platform claims** — ITP deletes `meta` too; `persist()` is a request; `estimate()` is
origin-wide; the item-count predicate is a Promise bug; the 10.4k arithmetic; Cloudflare numbers
unverified; the abuse policy contradicts itself.

**§5.3 Deferred paid tier** — TTL is not full history; "never blobs" leaves media unrestored; the
server cannot re-encrypt; token issuance is missing infrastructure; paid recovery raises the
durability bar; "zero client rewrite" is false.

### Retained good ideas

These survived the redesign and should not be touched:

| Idea | Why it is worth retaining |
|---|---|
| Room-per-profile isolation | The right isolation boundary, provided every message is bound to that room. |
| Local row change and op append in one transaction | Correct durability intent; must extend to op creation, reduction, cursors, and outbox. |
| One worker/leader owns synchronization | A single HLC/sequence allocator and socket owner avoids multi-tab races. |
| Event-driven reconnect and catch-up | App-open, visibility, online, BFCache, worker-restart triggers suit a browser-only system. |
| Honest overlap requirement for the free tier | A stateless relay cannot do asynchronous delivery; say so. |
| Content-addressed media, separate from ops | SHA-256 addressing keeps envelopes small. |
| Soft deletion and user-visible conflict handling | Retaining conflict information beats silent destruction. |
| Export keeps the importing device's identity | Correct; needs a consistent snapshot and staged import. |
| Relay resource limits and no payload logging | Sound operational goals; need executable enforcement. |
| Verification includes two writers, reloads, rotation, imports | A useful starting point, far below the required coverage. |

Round 1 also produced the **execution order** (steps 1–7) and **gates A–H** that the plan still
uses. Both were adopted.

---

## 4. Round 2 — the rewrite (976 lines)

**Verdict: not implementation-safe yet.** The rewrite was a genuine improvement — it replaced the
broken op identity, clock, reducer, cursor, rotation, and relay structure at the design level, and
its factual claims about the existing frontend were accurate. But 9 of the 14 audit areas were only
partially closed, and 10 blocking defects remained.

The difference mattered: the audit's *ideas* were present in the plan; the audit's *defects* were
not all fixed.

### The ten blocking defects

| ID | Defect | What remained |
|---|---|---|
| R-P0-1 | Re-pair after rotation is broken | QR carries `roomId/relayUrl/roomKey` only; `joinProfile` hardcodes `keyGen: 1`. After rotation to gen 2, a re-paired member sends gen-1 envelopes and the owner drops them. |
| R-P0-2 | No roster trust anchor | QR carries no owner pubKey or signed epoch. Any member holding the room key can mint a `roster-epoch` op claiming ownership. Re-opens A-P0-6 scenario 3. |
| R-P0-3 | Targeted catch-up cannot address a peer | Client `connectionId` is a UUID; the relay keys `room.conns` by its own `cid`. The client never learns a peer's cid and the relay never stamps `from`, so every reply falls back to broadcast. |
| R-P0-4 | The outbox never drains | `resumeOutbox` queries `where("state")` but the schema only indexes `[roomId+state]` — `SchemaError` (verified). Even if it ran, there is no `ack` kind and the reply carries no responder cursors. |
| R-P0-5 | The cursor can regress and stick | `advanceCursor` only guards `authorSeq > have + 1`; a below-prefix op moves the prefix backward. If the range is already in `db.ops`, dedup returns before `advanceCursor`, so catch-up re-requests forever. |
| R-P0-6 | `resolve(keep:"row")` materializes the wrong row | `{...op.payload, id, winner, deletedAt}` nests the item fields under `content`. The "restore my edit" path writes a corrupt row. |
| R-P0-7 | The table allowlist is a comment, not code | L191 says "never `db[op.table]` unchecked"; L336/L350/L353 do exactly that. `table: "meta"` reaches the meta store. |
| R-P0-8 | `hlcReceive` is never called | Defined and described; `applyRemoteOp` only dedups, reduces, and advances the cursor. A device that receives a far-ahead HLC can still mint a lower one. |
| R-P0-9 | Sequence allocation is not serialized | `requireRoomFor` runs outside the transaction; `nextAuthorSeq++` reads a value loaded before the tx. Two engines both read 5; the unique index aborts one; the aborted command is not retried. |
| R-P0-10 | Migration leaves the old rows in the live stores | Nothing moves the old `owlshelf-db` rows to staging or marks them, so a migrated install shows everything twice. Separately, `profile.id` is remapped away from `roomId`, so a migrated profile is not found. |

### Additional P1s and P2s

| ID | Defect |
|---|---|
| R-P1-1 | `addItem` changes from `(locationId, data)` to `(item)`; `InventoryPage` still calls the old shape |
| R-P1-2 | `LocationSelectPage` still reads `loc.itemCount` while the plan says counts are derived |
| R-P1-3 | `idb://<hash>` has no roomId, but `files` is keyed `[roomId+hash]` |
| R-P1-4 | `catchup-reply` puts `ops` outside the AEAD `body` |
| R-P1-5 | "FULL op log" in the export contradicts compaction |
| R-P1-6 | Relay heartbeat, frame cap, room cap, conn-per-IP, origin check, idle disconnect are prose only |
| R-P1-7 | `joinProfile` only rejects the same room, not a nonempty device |
| R-P2-1 | `deletedAt: op.hlc.ts` can be `0`, which `visible()` treats as live |
| R-P2-2 | `useItems` error type changes from `string \| null` to `Error \| null` |
| R-P2-3 | Tier table labels connections as "concurrent active users" |
| R-P2-4 | Prose says `hmac.compare_digest`; the code uses a dict lookup |
| R-P2-5 | `ROOMS.setdefault` creates a room for any hash; room-count DoS bounded only by reaping |

### What round 2 verified by execution

`files: "&[roomId+hash]"` and `pending` parse as compound primary keys; the `ops` unique index
rejects a duplicate with `ConstraintError`; a control op with no `table` is accepted; the author-range
`between()` returns row and control ops; `outbox.where("state")` **fails** with `SchemaError` and
passes once the index is added.

Round 2 also confirmed the plan's factual claims about the frontend were accurate: `useItems`'s
return shape, `itemCount` updated in separate transactions, `deleteLocation` not cascading,
`GlobalSearchPage`'s one-shot effect, `ProfileSelectPage` having no create/join/import action,
`openDB` having no `versionchange` handler, `devOptions.enabled: true`, the duplicated manifest,
the missing `favicon.svg`, `48x46`, the absent dependencies, the DOM-only tsconfig, `inventoryDB`
as a separate database, and the deterministic seed IDs.

---

## 5. Round 3 — after round 2's fixes (1095 lines)

**Verdict: materially better, still not implementation-safe.** Of round 2's 10 blocking defects:
**2 fully fixed, 4 fixed at the named defect with a residual, 4 only partially fixed.** The fixes
introduced new defects — two of which re-opened the exact P0s they claimed to close.

The provenance block's claim that "All were triaged as genuine and fixed in place (pass 3)" was
not accurate. The design was right in most places; the code did not yet implement it.

### Round 2's defects, re-adjudicated

| ID | Status | What the code actually did |
|---|---|---|
| R-P0-1 | Partial | QR includes `${room.keyGen}` and `joinProfile` reads it — but `room` is never bound in `createProfile` and `anchorPacked` is never defined, so the function throws `ReferenceError` before returning a QR. `joinProfile` reads `qr.key` while the QR carries `roomKey`. No re-pair QR function exists; `revokeDevice` is comments only. |
| R-P0-2 | Partial | QR carries `b64url(anchorPacked)` and `joinProfile` pins `qr.rosterAnchor` — but `anchorPacked` is undefined, there is no chain-verification code, and `applyControlOp` is prose. The pin is asserted, not implemented. |
| R-P0-3 | Fixed at design level | Client mints `connectionId` and sends it in the hello; relay keys `room.conns` by it; stamps `from`; broadcasts `presence`; a `to:` miss drops. The helpers it calls are undefined (N15). |
| R-P0-4 | Partial | The `state` index is added and `where("state")` works (verified). But the ack rule is prose, the outbox row has no `authorSeq` (verified), the reply carries no responder cursors, and the audit message has no envelope kind (N7). |
| R-P0-5 | Fixed | `if (op.authorSeq <= have) return;`. Verified: below-prefix leaves the cursor at 5; gap-then-fill drains to 4; a re-delivered dup stays frozen. |
| R-P0-6 | Fixed, residual | `const content = op.type === "resolve" ? op.payload!.content : op.payload;`. Verified flat. Residual: `content` is optional, and omitting it writes `{id, winner, deletedAt}` — the row is wiped (N11). |
| R-P0-7 | Fixed, residual | `ROW_TABLES` is a runtime check before any `db[...]` access. Residual: `op.type` is never validated — `rank("evil") === 0` and it materializes as a put (N14). |
| R-P0-8 | Fixed, residual | Called inside the adoption transaction. Verified: equal-ts counter 900 → 901; far-future rejected. Residual: it can emit `MAX_COUNTER + 1`, and `hlcNow` then throws for up to 24h (N5). |
| R-P0-9 | Fixed | `requireRoomFor` moved inside the tx, `nextAuthorSeq++`, `saveRoom` in the same tx, bounded `ConstraintError` retry. |
| R-P0-10 | Partial | Staging described and promote atomic, `profile.id = roomId` stated. But `migrateStaging` is **not in the v2 schema** (verified: 8 tables), baseline ops are staged then dropped (N2), and the room metadata has no `roomKey` (N3). |

### The 21 new defects

**P0-class (5):**

| ID | Defect | Evidence |
|---|---|---|
| N1 | `migrateStaging` is not in the v2 schema, so the "ONE transaction" promote cannot be atomic | Executed: the v2 schema opens with 8 stores, no staging. A cross-database transaction is impossible in IndexedDB. |
| N2 | Baseline ops are written to staging and dropped at promote — a fresh peer still gets nothing | L262 stages "the baseline ops"; L264 bulk-puts the staged rows and drops staging. The promote lists no `db.ops`/`db.outbox`. Re-opens A-P0-1. |
| N3 | Migrated room metadata has no `roomKey` | The minted object is `{roomId, relayUrl, keyGen, roster, cursorIn, nextAuthorSeq, migration}`. `createProfile` generates a key; migration does not. A migrated room can never pair. |
| N4 | `createProfile`'s QR throws | `room` never bound; `anchorPacked` never defined. Both single-occurrence identifiers. The pairing path cannot be exercised. |
| N5 | `hlcReceive` can emit `MAX_COUNTER + 1`, and `hlcNow` then throws for up to 24h | Executed: a remote `{ts: now + 23h, counter: MAX_COUNTER}` is accepted, sets `counter = MAX_COUNTER + 1`, and every local mint throws `CounterOverflow` for 23h. One member can brick every other member's writes for a day. |

**P1-class (10):** N6 `joinProfile` reads `qr.key` while the QR carries `roomKey`; N7 the
consistency-audit message has no envelope kind; N8 the outbox row has no `authorSeq`; N9 no index
enumerates a room's full op log (`where("roomId")` throws `DataError`); N10 nonempty-device join
rejection blocks multi-room; N11 `resolve(keep:"row")` without `content` wipes the row; N12 catch-up
names one peer with no fallback; N13 `items.profileId` never written, so the room check throws on the
second op; N14 `op.type` and `authorSeq` unvalidated; N15 the relay calls nine undefined helpers.

**P2-class (6):** N16 "old-generation hellos fail the gen check" is false; N17 `hlcNow`'s "wait for
wall" comment contradicts the throw; N18 `reduceRowOp` reads by `id` only, contrary to the plan's
claim; N19 the `presence` frame is not an `Envelope`; N20 `Cmd.putItem` is typed `item: Item` but
`addItem` passes a partial item; N21 Gate A does not test baseline restore although the plan says it
does.

### What round 3 verified by execution

Cursor no-regress and gap drain; `resolve(keep:"row")` materialization; `outbox.where("state")`
enumeration; the `&[roomId+deviceId+authorSeq]` unique index; `files` and `pending` compound keys;
`visible()` treating `deletedAt: 0` as a tombstone; `hlcReceive`'s max rule; `hlcNow` throwing
instead of wrapping; and that the v1 schema declaration matches the raw schema exactly, so the v2
upgrade is additive as claimed.

Round 3 also recorded that `node` on the default `PATH` in this environment is broken (a
`libstdc++` mismatch); its Dexie checks ran with `LD_LIBRARY_PATH` cleared and `/usr/bin/node`.

---

## 6. Themes across rounds 1–3

The 26 defects that survived round 3, grouped by theme. Each row shows how the finding moved.

### T1 — Migration and baseline (A-P0-1)

| Round | Finding |
|---|---|
| 1 | No `.upgrade()` callback, no backfill, no room metadata, no baseline ops. Two legacy DBs. Deterministic seed IDs collide across installs. |
| 2 | **Partial.** Migration task exists, but old v1 rows stay live after remap (duplicates); `profile.id` remapped away from `roomId`; `joinProfile` only rejects the same room; no rule that a half-migrated room is not exposed as joined. → R-P0-10 |
| 3 | **Partial.** `migrateStaging` is **not in the v2 schema** (N1, executed); baseline ops are staged then dropped at promote (N2); room metadata has no `roomKey` (N3); Gate A does not test baseline restore although L263 says it does (N21). |

**Open, P0.** Owning gate: **A** (step 2).

### T2 — Op identity and schema (A-P0-2)

| Round | Finding |
|---|---|
| 1 | Missing `rowId` index; catch-up index/bounds mismatch; uniqueness not declared; local `++seq` can leak onto the wire; dedup and application not one atomic decision. |
| 2 | **Partial.** UUID `opId`, `&[roomId+deviceId+authorSeq]`, `[roomId+table+rowId]` are real fixes. Remaining: `resumeOutbox` queries an unindexed `state`; `db[op.table]` unchecked; row lookup by `id` only, not room-scoped. |
| 3 | `state` index fixed (executed); allowlist fixed (read); room-scoped row check added. New: no `roomId` index for the full-log rebuild (N9, executed); `items.profileId` never written for new rows (N13); `reduceRowOp` does not use the row index the plan claims it queries (N18). |

**Mostly closed; 3 open (N9, N13, N18).** Owning gate: **B** (step 3).

### T3 — HLC (A-P0-3)

| Round | Finding |
|---|---|
| 1 | Tab-owned mutations call `hlcNow()`; `counter & 0x3ff` wraps; remote counter ignored; module state starts at zero; equal HLCs have no total order; malformed/future HLCs poison the clock. |
| 2 | **Partial.** Clock function correct and persisted. Remaining: `hlcReceive` never called; `nextAuthorSeq` read outside the mint transaction. |
| 3 | `hlcReceive` called inside the adoption tx (read); sequence allocation inside the tx (read). New: `hlcReceive` can emit `MAX_COUNTER + 1`, and `hlcNow` then throws for up to 24h (N5, executed); `hlcNow`'s "wait for wall" comment contradicts the throw (N17). |

**Open, P0 (N5).** Owning gate: **B** (step 3).

### T4 — Reducer and conflicts (A-P0-4)

| Round | Finding |
|---|---|
| 1 | `.last()` selects by insertion order; equal-HLC put/put and put/delete have no tiebreak; local writes bypass the winner; hard delete loses the tombstone; `recentPut` is 30 ms, not 30 s. |
| 2 | **Partial.** Total order, tombstones, and derived conflicts are real fixes. Remaining: `resolve(keep:"row")` writes the wrong row shape; the cursor can regress; put-vs-put local losses are silent. |
| 3 | `resolve` materializes `payload.content` flat (executed); cursor no-regress and gap drain (executed). New: `resolve(keep:"row")` with `content` omitted wipes the row (N11, executed). |

**Closed except N11.** Owning gate: **B** (step 3).

### T5 — Catch-up and outbox (A-P0-5)

| Round | Finding |
|---|---|
| 1 | Fresh cursor returns no history; max-HLC cursors skip gaps; pull-only replication strands offline ops; cursor updates non-atomic; replies have no request identity or completion; outbound messages can be dropped. |
| 2 | **Partial.** Contiguous `authorSeq`, symmetric cursors, and a durable outbox are real fixes. Remaining: targeted replies cannot address a peer; the outbox never drains; `catchup-reply` ops are plaintext. |
| 3 | One connection-ID space (read); `catchup-reply` ops sealed in `body` (read); `state` index fixed (executed). New: the consistency-audit message has no envelope kind (N7); the outbox row has no `authorSeq` (N8, executed); catch-up names one peer with no fallback (N12). |

**Open, P1.** Owning gate: **C** (step 5).

### T6 — Rotation and revocation (A-P0-6)

| Round | Finding |
|---|---|
| 1 | `rotateKey` broadcasts `newKey` to the room; 30-day old-key grace; roster roles are plain data; `deviceId` self-asserted; rotation object is not a valid op; offline leave purges its own evidence. |
| 2 | **Partial.** Re-pair with no grace and no key broadcast is the right design. Remaining: the QR lacks `keyGen`; `joinProfile` hardcodes 1; no roster trust anchor. |
| 3 | QR includes `keyGen` and the anchor; `joinProfile` reads both. New: `createProfile` throws on undefined `room` and `anchorPacked` (N4); `joinProfile` reads `qr.key` while the QR carries `roomKey` (N6); no chain-verification code; `revokeDevice` is comments only. |

**Open, P0.** Owning gate: **D** (step 6).

### T7 — Forgery and cross-room leaks (A-P0-7)

| Round | Finding |
|---|---|
| 1 | Relay forwards arbitrary JSON; membership-only check; cross-room catch-up and blob exfiltration; dynamic `db[op.table]`; client-hash/relay-hash mismatch. |
| 2 | **Partial.** AEAD envelopes, room binding, and signed control ops are real fixes. Remaining: the table allowlist is a comment; `catchup-reply` ops are plaintext; catch-up room binding is implicit; the reducer's row lookup is not room-scoped. |
| 3 | Allowlist is a runtime check (read); `catchup-reply` sealed (read); row room check added. New: `op.type` and `authorSeq` are unvalidated (N14, executed). |

**Mostly closed; N14 open.** Owning gate: **D** (steps 5–6).

### T8 — Relay (A-P0-8)

| Round | Finding |
|---|---|
| 1 | Aliases and expiry are dead code; restart loses security state; socket identity contradicts the multi-context design; heartbeat/frame/rate limits are prose; sequential sends block the room; multi-process fan-out has no shared state. |
| 2 | **Partial.** Aliases, socket identity, sequential sends, and multi-process enforcement are fixed. Remaining: heartbeat, frame cap, room cap, conn-per-IP, origin check, idle disconnect are prose only; `to` routing uses relay cids. |
| 3 | Connection-ID space fixed (read); `to` miss drops (read). New: nine undefined relay helpers (N15); no gen check at hello despite the claim (N16); `presence` is not an `Envelope` (N19). R-P1-6 still not fixed. |

**Open, P1.** Owning gate: **G** (step 5).

### T9 — Media (A-§4.1)

| Round | Finding |
|---|---|
| 1 | `idb://` is not an image source; no migration policy for data URLs/HTTPS; no hash or transfer validation; GC contradicts retained history; global content dedup makes room purge unsafe; save failures close the dialog. |
| 2 | **Mostly fixed.** `idb://` resolver, legacy media policy, hash verification, GC model, room-scoped files, async save are addressed. Remaining: `idb://<hash>` has no roomId while `files` is keyed `[roomId+hash]`. |
| 3 | `mediaUrl.resolve({ roomId, hash })` (read). |

**Closed.** Owning gate: **E** (step 4).

### T10 — UI contracts (A-§4.2)

| Round | Finding |
|---|---|
| 1 | Old tabs block the upgrade; hook contracts break; global search is stale; tombstones stay visible; new installs dead-end; `itemCount` is non-atomic; location delete/orphan/move undefined; the worker fallback is only a name. |
| 2 | **Partial.** Old tabs, global search, tombstones, first-run, counts, location semantics, and the worker fallback are addressed. Remaining: `addItem`'s signature changes; `LocationSelectPage` still reads `itemCount`. |
| 3 | `addItem` keeps the two-arg contract (read); `LocationSelectPage` fixed in prose. New: `Cmd.putItem` is typed `item: Item` but `addItem` passes a partial item (N20); nonempty-device join rejection blocks multi-room (N10). |

**Mostly closed; N10, N20 open.** Owning gate: **E** (step 4).

### T11 — Build and configuration (A-§4.3)

| Round | Finding |
|---|---|
| 1 | `dexie`, `dexie-react-hooks`, `nanoid` absent; duplicate `const room`; undefined `metaDB`; `DEVICE_ID` vs `deviceId`; dynamic `db[op.table]`; DOM-only tsconfig; two manifests; missing `favicon.svg`; `48x46`; dev SW enabled. |
| 2 | **Mostly fixed.** Deps, duplicate `const room`, `DEVICE_ID`, worker tsconfig, one manifest, the missing icon, and dev SW are addressed. Remaining: the `db[op.table]` allowlist. |
| 3 | Allowlist fixed. New: `createProfile`'s undefined identifiers are a build error (N4). |

**Mostly closed; N4 open.** Owning step: **1–2**.

### T12 — Durability, retention, export (A-§5.1)

| Round | Finding |
|---|---|
| 1 | Sync is not backup; "never delete" eventually fails on quota; export/import is not a safe backup format. |
| 2 | **Mostly fixed.** Not-backup honesty, compaction, and staged import are addressed. Remaining: "FULL op log" contradicts compaction; import cursor seeding can regress. |
| 3 | `logMode: "full" \| "snapshot+tail"` (read); import seeds `max(local, imported)` (read). |

**Closed.** Owning gate: **F** (step 7).

### T13 — Platform and operational claims (A-§5.2)

| Round | Finding |
|---|---|
| 1 | ITP deletes `meta` too; `persist()` is a request; `estimate()` is origin-wide; the item-count predicate is a Promise bug; the 10.4k arithmetic; Cloudflare numbers unverified; the abuse policy contradicts itself. |
| 2 | **Fixed.** ITP, `persist()`, `estimate()`, the Promise bug, the 10.4k arithmetic, Cloudflare caveats, and the abuse-policy contradiction are corrected. Minor: the tier table labels connections as "concurrent active users". |
| 3 | Tier label fixed (read). |

**Closed.** Owning gate: **G**.

### T14 — Deferred paid tier (A-§5.3)

| Round | Finding |
|---|---|
| 1 | TTL is not full history; "never blobs" leaves media unrestored; the server cannot re-encrypt; token issuance is missing infrastructure; paid recovery raises the durability bar; "zero client rewrite" is false. |
| 2 | **Fixed.** TTL, blobs, client-side re-encryption, token issuance, recovery, and the withdrawal of "zero client rewrite" are addressed. |
| 3 | No new findings. |

**Closed.** Owning gate: **H**.

---

## 7. Round 4 — the current plan (819 lines, pass 5)

**Verdict: the text is materially better; the behavior is largely unproven.**

Round 4 applied a stricter rule than the ledger's own method, which had accepted "the plan now says
X" as closure in several places. That is the right standard: the plan's own §13 says a behavior that
has not executed is "untrusted by default".

**5 of the 26 ledger defects are proven. 5 are settled by the text. 3 are eliminated. 12 are
unproven, and 6 of those have gaps an implementer must guess at. 1 is not fixed at all.**

| Status | Count | Which |
|---|---|---|
| PROVEN (exec) | 5 | N1, N9, N18, N5, R-P0-4 (enumeration only) |
| PROVEN (text) | 5 | N17, N7, N6, N19, N21 |
| ELIMINATED | 3 | N4, N20, N15 |
| UNPROVEN | 6 | N3, N10, N11, N8, R-P0-1, N16 |
| UNPROVEN + GAP | 6 | R-P0-10, N2, N13, N12, R-P0-2, N14 |
| OPEN | 1 | R-P1-6 |

### 7.1 The 26, re-adjudicated

#### Gate A — migration

| ID | Sev | What would prove it | Evidence | Status |
|---|---|---|---|---|
| R-P0-10 | P0 | A migration over a real v1 DB, with a write during migration, showing each row once and the new row preserved | None. And the promote's delete set has no predicate — see R4-P0-4 | **UNPROVEN + GAP** |
| N1 | P0 | Schema parses with the staging store | Executed: 9 stores, `migrateStaging` present | **PROVEN (exec)** |
| N2 | P0 | A fresh peer restores pre-migration state from the baseline ops | None. And seq allocation is undefined for import into an existing room — see R4-P2-12 | **UNPROVEN + GAP** |
| N3 | P0 | A migrated room pairs successfully | None | **UNPROVEN** |
| N10 | P1 | Join a second room on a device that already holds one | None | **UNPROVEN** |
| N21 | P2 | Gate A's text names the baseline-restore test | Read: it now does | **PROVEN (text)** |

#### Gate B — reducer and clock

| ID | Sev | What would prove it | Evidence | Status |
|---|---|---|---|---|
| N5 | P0 | A hostile `MAX_COUNTER` op does not block local mints | Executed: absorbed, mint recovers 1s later | **PROVEN (exec)** — but the fix creates R4-P0-2 |
| N9 | P1 | `where("roomId")` returns instead of throwing | Executed | **PROVEN (exec)** |
| N11 | P1 | A resolve without content leaves the row intact | None | **UNPROVEN** |
| N13 | P1 | A newly minted item carries `profileId` | None. And `Item` has no such field — see R4-P2-7 | **UNPROVEN + GAP** |
| N17 | P2 | The text no longer contradicts itself | Read: throwing is now stated as the mint-side policy | **PROVEN (text)** |
| N18 | P2 | Index behavior matches the claim | Executed: 2 of 3, control ops excluded, as now documented | **PROVEN (exec)** |

#### Gate C — catch-up and outbox

| ID | Sev | What would prove it | Evidence | Status |
|---|---|---|---|---|
| R-P0-4 | P0 | The outbox enumerates **and** drains | Enumeration executed. Drain unproven, and unbounded — see R4-P1-1 | **PROVEN (exec) / UNPROVEN (drain)** |
| N7 | P1 | `audit` is a legal envelope kind | Read: it is in the closed union | **PROVEN (text)** |
| N8 | P1 | An outbox row carries `deviceId` + `authorSeq` | None. IndexedDB enforces no field set; the schema cannot prove it | **UNPROVEN** |
| N12 | P1 | A stale responder cannot fake completeness | None. And the fix multiplies transfer by room size — see R4-P1-2 | **UNPROVEN + GAP** |

#### Gate D — forgery, roster, revocation

| ID | Sev | What would prove it | Evidence | Status |
|---|---|---|---|---|
| R-P0-1 | P0 | A re-pair QR mints from stored room metadata | None | **UNPROVEN** |
| R-P0-2 | P0 | A forged epoch fails the pin — including after compaction | None. And the chain is lost at compaction — see R4-P1-4 | **UNPROVEN + GAP** |
| N4 | P0 | `createProfile` produces a QR | The defect was undefined identifiers; no code exists | **ELIMINATED** |
| N6 | P1 | Join reads `roomKey`, not `key` | Read: it does | **PROVEN (text)** |
| N14 | P1 | Unknown `type` / fractional `authorSeq` rejected | None. And rejection freezes the author's cursor — see R4-P0-1 | **UNPROVEN + GAP** |

#### Gate E — media and UI

| ID | Sev | What would prove it | Evidence | Status |
|---|---|---|---|---|
| N20 | P2 | `putItem` accepts a draft without an id | The defect was a type annotation; no code exists | **ELIMINATED** |

#### Gate G — relay

| ID | Sev | What would prove it | Evidence | Status |
|---|---|---|---|---|
| R-P1-6 | P1 | The relay enforces the limits under load | None. The text changed from "prose" to "required behavior"; the limits are still unimplemented | **OPEN** |
| N15 | P1 | No undefined helper is referenced | Read: no code exists to reference one | **ELIMINATED** — the underlying gap is R-P1-6 |
| N16 | P2 | An old-generation hello is refused at room level | None | **UNPROVEN** |
| N19 | P2 | `presence` is not treated as an Envelope | Read: it is explicitly the one non-Envelope frame | **PROVEN (text)** |

**The single most important row is R-P1-6.** The ledger recorded it as "heartbeat, frame cap, room
cap, conn-per-IP, origin check, idle disconnect are still prose". Pass 5's fix was to relabel that
prose "REQUIRED BEHAVIOR with named constants". Nothing else changed. The defect was *that the limits
are prose*; the fix is *that the prose is now emphatic*. That is the failure mode this audit exists
to catch, and it is still present.

### 7.2 New defects this round

**23 new — 4 P0, 7 P1, 12 P2.** Seven confirmed by execution, one computed, the rest read-only. Two
of the P0s were invisible under the old method, because both are places where the plan *asserts* a
step that has no defined predicate.

#### P0

**R4-P0-1 — A quarantined op freezes its author's stream forever** *(executed)*

Where: §6.4 admission steps 2–3 ("quarantined pre-transaction with zero durable change") + cursor
rule 4 ("the prefix stays frozen until the gap fills").

Three rejection paths — unknown `type`, non-integer `authorSeq`, rejected stamp, cross-room `rowId` —
all reject *before* the transaction, so nothing is written. But the op still occupies a sequence
number in its author's contiguous range. The cursor cannot advance past it, every later op from that
author lands in `pending`, and re-delivery re-rejects. The author's stream stops propagating to every
peer, permanently, with no diagnostic.

Executed (`NEW-2a/b/c`): cursor at 5, seq 6 rejected, seqs 7 and 8 stranded in `pending`,
re-delivery of 6 leaves the cursor at 5.

It needs no attacker. One buggy mint — a `type` with a trailing space, a `profileId` written as a
number — permanently silences that device for the whole room. The repair ladder misdiagnoses it:
high-water marks differ, so rung 1 fires ("a device is behind"), catch-up re-sends seq 6, it is
rejected again, forever.

The plan already knows it needs this: §6.1 line 236 lists "quarantine reasons" among local-only
fields. No store is declared for them. Gate D asserts "`pending` never buffers an unfillable gap" —
the harness shows it does.

**Fix: D1.**

**R4-P0-2 — The clock's overflow absorb can push the room past `MAX_SKEW` and split it permanently** *(executed)*

Where: §6.2 line 272 ("far-future stamps are rejected, never absorbed") versus line 273 ("it absorbs
by setting ts+1, counter 0").

The skew check is `r.ts > wall + MAX_SKEW`, so a stamp at *exactly* `wall + MAX_SKEW` is accepted. If
it also carries `counter = MAX_COUNTER`, the absorb fires and writes `ts + 1` — one millisecond
**beyond** the horizon the receive rule just enforced. The absorb path does not re-check the bound.

Executed (`NEW-1a/b/c`): emitted `ts = wall + 86,400,001 ms`; a device that did not see the boundary
op rejects it; every subsequent mint from the absorbing device is rejected by that device.

Consequences, worst last:

1. A member offline at that moment never absorbs the push. When it returns it rejects every op from
   the absorbing device — permanently, one-way.
2. A **new** device joining after the push gets the key by QR, starts at `wall`, and rejects the
   first op it receives. The room becomes unjoinable.
3. The repair ladder cannot see it: op sets differ, rung 1 says "behind", catch-up re-sends, the
   stamps are rejected again.

**Fix: D1.** Once a rejected op can fill its slot, the absorb is unnecessary — treat
`counter === MAX_COUNTER` as malformed and reject it. No honest device mints 2³¹ ops in one
millisecond, and a rejected op does not advance the clock, so the "one peer op must never brick a
room's mints" concern is satisfied without the absorb.

**R4-P0-3 — A sequence collision with a different `opId` is silently treated as a duplicate, so a fork is hidden** *(executed)*

Where: §6.4 step 4 ("lookup by `[roomId+deviceId+authorSeq]`. A hit is a clean no-op") + §8.3
("import is idempotent by construction: ops dedup on `&[roomId+deviceId+authorSeq]`").

Dedup keys on the sequence number, not the op identity. Two different ops at the same seq are
indistinguishable from a re-delivery, so the second is dropped without a trace.

**The documented backup workflow creates the fork.** Device A exports at seq 100, keeps using the app
to seq 150, loses the phone, restores the export (seq 100), and mints 101′. Peers hold 101 and drop
101′ as a duplicate. A's edit is lost on every peer while A's UI shows success. The consistency audit
then sees different high-water marks, takes rung 1, serves 101–150, A drops all of them as
duplicates, and the loop never terminates.

Executed (`NEW-3a/b`): a different `opId` at the same seq returns `dup`; no store or field in the
schema can record the fork.

**Fix: D1, plus the restore rule.**

**R4-P0-4 — The promote's delete set has no predicate, and the app is writable during migration** *(new this pass)*

Where: §6.1 step 7: "ONE transaction — **delete the v1 legacy rows from the live stores**, bulk-put
the staged rows into them, …". Against step 5 ("the live stores stay untouched until the promote")
and step 8 ("quota abort → originals stay recoverable, **UI offers retry/export**").

Step 8 establishes that the UI is alive and interactive while migration runs. Step 5 establishes
that the live stores still hold the v1 rows during that time. Therefore a user can write a v2 row
into `items` while migration is in progress. The promote must then delete the v1 rows **and only**
the v1 rows.

The plan never says how it tells them apart. "Delete the v1 legacy rows" is a statement of intent,
not a membership test. The two plausible implementations diverge:

- `for (const oldId of meta.idmap.keys()) store.delete(oldId)` — correct. The idmap is exactly the
  v1 id set (step 3).
- `store.clear()` — destroys every row written during migration.

`meta.idmap` exists and is the obvious predicate. The plan never says to use it, and never says
whether writes are blocked during migration. An implementer reading step 7 has to guess, and one of
the two guesses silently deletes user data in the first sync-capable release.

Silent data loss, in step 2, on the upgrade path every existing user takes. And it is invisible to
Gate A as written: Gate A tests "post-migration live stores hold each row exactly once", which a
`clear()` implementation also satisfies — it holds each *migrated* row exactly once, and none of the
new ones.

**Fix: D6.**

#### P1

**R4-P1-1 — The outbox ack rule has no liveness bound** *(executed)*

Where: §6.6 line 383: "An entry flips to acked only when EVERY other roster member's cursor for OUR
device covers its `authorSeq`."

One permanently absent member — a spare phone in a drawer, a device removed from the roster but
still counted, a member who left — means nothing ever acks. The outbox grows at the op rate and the
resume path re-sends all of it on every start, online event, and tab-visible.

Executed (`NEW-4a/b/c`): 3-device room, one absent member, 12,000 entries → **0 acked**, **7.2 MB
re-sent per resume**, growing without bound. Removing the absent member from the roster unblocks all
12,000 — the plan never says to do that.

A second consequence the harness does not show: §8.2 compacts the log to snapshot-plus-tail. An entry
that never acks eventually outlives its own op: the op is compacted away, the entry remains, and the
resume path has nothing to send. The outbox becomes a growing list of unsendable rows.

**Fix: D2.**

**R4-P1-2 — Catch-up fan-out multiplies the transfer by the room size** *(computed)*

Where: §6.6 step 1: "the requester sends a catch-up-request to EVERY connectionId in the relay's
presence frame".

This is the right fix for N12 (a single stale responder must not masquerade as completeness), but
"overlapping replies are free" is true only for *correctness*. With the room cap at 10, a fresh
joiner gets up to 9 full-history replies.

Computed (`NEW-7`): 9 responders × 10 MB history = **90 MB** for a 10 MB history, on a phone, plus
9× the AEAD decrypt and dedup work. §8.4 puts a year-old room at ~10 MB, so this is the normal case.

**Fix: D2.**

**R4-P1-3 — "First end marker wins" and "a disagreeing digest does not mark complete" cannot both hold** *(executed)*

Where: §6.6 step 4 and line 398, both stating both rules.

Under "first wins", `complete` is set before any disagreement can be observed, so the disagreement
check is unreachable. Under "wait for all", the first-wins rule is void and a single silent responder
blocks completion forever.

Executed (`NEW-8`): after the first verified marker, `complete = true`; a later disagreement can only
un-set it, which the spec forbids.

Why it matters beyond tidiness: §8.2 gates media GC on "catch-up completes and its end digest
verifies". The wrong reading deletes blobs a peer still needs.

**Fix: D2.**

**R4-P1-4 — Compaction drops the roster epoch chain, so a post-compaction joiner cannot verify ownership**

Where: §8.2 line 532: "A snapshot = materialized rows + required tombstones/winner metadata +
**roster/keyGen** + per-author high-water marks + media references." Against §6.7 lines 429 and 432:
the joiner pins epoch 1 and "every later epoch must verify against the previous one"; an epoch "NOT
reachable from its pinned anchor" is ignored and the room flagged untrusted.

A joiner at epoch 5 needs epochs 2–5 to walk the chain from its anchor. The snapshot carries the
current roster, not the chain. So the joiner must either trust the current roster blindly — re-opening
R-P0-2, the exact defect round 2 fixed — or refuse to join. Compaction silently converts a verifiable
room into an unjoinable one.

**Fix: D3.**

**R4-P1-5 — Rotation orphans every member who was offline at rotation time, with no diagnostic**

Where: §6.7 step 3: the owner hands the new key to remaining members "ONLY via fresh QR or export —
the owner renders one per surviving member."

A surviving member in another city cannot scan a QR. It reconnects to the old hash, finds nobody, and
keeps minting into a room no one will ever read. Its post-rotation edits are stranded permanently, and
the UI has no way to say "this room was rotated". The plan's `moved` mechanism cannot help: §9
restricts it to operator-set config, never client messages.

**Fix: D4.**

**R4-P1-6 — "Durable from the moment the command acks" is not what the repo's write idiom does** *(executed)*

Where: §6.3: "an offline device's op is already durable from the moment the command acks". Against
`frontend/owlshelf/src/lib/database.ts:105-109`, the wrapper the plan replaces:

```ts
export async function dbPut<T>(storeName: string, record: T): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(storeName, "readwrite");
  await idbRequest(tx.objectStore(storeName).put(record));   // request success, not commit
}
```

`req.onsuccess` fires before the transaction commits. Executed (`NEW-6a/b`): the await resolves
before `tx.oncomplete`, and an aborted transaction still reported success to the caller while the row
was absent.

The plan's entire durability story — outbox, ack, "restart is a non-event" — rests on the ack being a
commit proof. An implementer following the existing idiom gets a write that can vanish after the user
was told it succeeded. The plan never states the requirement.

**Fix:** one sentence in §6.3 — the ack is gated on `tx.oncomplete`, never on request success;
`tx.onabort` rejects the command. Add it to Gate B.

**R4-P1-7 — The plan has no executable artifact, while its own gate rule says execution is the only evidence**

Where: §13: "Untrusted by default. A spec behavior that has not EXECUTED against real Dexie is treated
as unverified." Pass 5 removed all code.

The rule is right and the plan now violates it by construction. The single most error-prone artifact
is a markdown table: the v2 stores declaration has been wrong in **every round** (round 1: no `rowId`
index, uniqueness undeclared; round 2: no `state`; round 3: no `roomId`, no `migrateStaging`), and a
table cannot be executed. Every future round can only read it and guess — which is the method this
audit just demonstrated is insufficient.

**Fix: D5.**

#### P2

| ID | Defect | Where | Fix |
|---|---|---|---|
| R4-P2-1 | `visible()` with `deletedAt` absent hides live rows. `undefined === null` is false, and the spec never requires `put` to write the field. *Executed (`NEW-5`).* | §6.5 | State that the reducer always writes `deletedAt` (`null` for live); add a Gate B test for the absent case |
| R4-P2-2 | The clock check (step 3) runs before the dedup precheck (step 4), so a duplicate whose stamp is now beyond skew is rejected and never reaches the cursor — defeating "dup delivery is the repair path" | §6.4 | Dedup first (it needs no clock), then the clock rule for non-dups |
| R4-P2-3 | Two `ConstraintError` policies on the same index: §6.3 retries 3×, §6.4 aborts and treats as dedup. Both correct in context, indistinguishable in the text | §6.3 vs §6.4 | Name the contexts: mint-path collision → retry; adoption-path collision → dedup/abort |
| R4-P2-4 | The control path cannot apply "the same rules as row ops": admission step 1's table allowlist rejects anything without a `table`, and control ops have none | §6.4 last para | State that the allowlist is row-op-only; the control shape check replaces it |
| R4-P2-5 | The audit digest covers materialized rows only (`table, rowId, winner, deletedAt`). Two devices with the same rows but different `pending` depth produce the same digest, yet their derived conflict lists can differ — the conflict query reads the log | §6.6 | Include per-author op counts (or pending depth) in the digest, not just cursors |
| R4-P2-6 | `AddItemDialog` is fire-and-forget: `onSave: (itemData: Partial<Item>) => void`, then `onClose()` immediately. The plan's "dialogs await acks, stay open on rejection" needs a third contract delta that isn't listed | §6.5, §12.14 vs `AddItemDialog.tsx:130-143` | Add `onSave → Promise<void>` to the delta list; await before closing |
| R4-P2-7 | `Item.profileId` is a new required field. It breaks 13 literals in `mockItems.ts` and `addItem`'s construction, and it is not in the delta list (which names only `error` and `itemCount`) | §6.1, §6.4 | Add it to the delta list, or make it optional in the type and required in the reducer's invariant |
| R4-P2-8 | Duplicated normative text in five places: §6.2 L276 restates the bullets above; §6.5 L351–357 restates L343–349; §6.6 L379/L381 and L389/L391 are truncated-then-restated pairs; §9 L629–632 restate the bullets above; §7.4 L483 restates L481 | throughout | Delete the second copy of each. Two copies of a rule is how three rounds of regressions happened |
| R4-P2-9 | §8.4 arithmetic: "2,000 items ~5 writes each/year ≈ 12k ops". 2,000 × 5 = 10,000 | §8.4 | Use 10k, or state that profile/location writes are included |
| R4-P2-10 | "`persist()` … is not available in workers" is inaccurate: MDN documents `StorageManager` via `WorkerNavigator.storage`. The rule (call from a tab) is harmless; the justification is wrong | §8.1 | Reword to "call it from a tab so the permission prompt has a document context", or drop the parenthetical |
| R4-P2-11 | The "restoring your shelf…" state has no failure path. A QR join with no peer online never receives an end digest, so the UI is stuck in "restoring" forever | §6.7 Join 3 | After N seconds with no responder, show "waiting for a peer — open your other device" with a retry |
| R4-P2-12 | Baseline-op `authorSeq` allocation is undefined for `inventoryDB` import into an existing room. Step 6 mints "contiguous from 1"; an existing room already holds 1..N, so the promote aborts on `ConstraintError` | §6.1 steps 6 + 8 | Allocate from the destination room's `nextAuthorSeq`, not from 1; state it |

---

## 8. Current state

### Open defects, ordered by gate

#### Gate A — upgrade, migration, crash, quota, old tabs (step 2)

| ID | Severity | Defect |
|---|---|---|
| R-P0-10 | P0 | Migration leaves the old rows live; `profile.id` remapped away from `roomId` |
| N1 | P0 | `migrateStaging` is not in the v2 schema — **now proven fixed** |
| N2 | P0 | Baseline ops are staged and then dropped at promote — a fresh peer still gets nothing |
| N3 | P0 | Migrated room metadata has no `roomKey` — a migrated room can never pair |
| R4-P0-4 | P0 | The promote's delete set has no predicate; the app is writable during migration |
| N10 | P1 | Nonempty-device join rejection blocks joining a second room |
| N21 | P2 | Gate A does not test baseline restore — **now proven fixed in text** |

#### Gate B — reducer permutations and property tests (step 3)

| ID | Severity | Defect |
|---|---|---|
| N5 | P0 | `hlcReceive` can emit `MAX_COUNTER + 1` — **proven fixed**, but the fix creates R4-P0-2 |
| R4-P0-1 | P0 | A quarantined op freezes its author's stream forever |
| R4-P0-2 | P0 | The overflow absorb can push the room past `MAX_SKEW` and split it permanently |
| R4-P0-3 | P0 | A sequence collision with a different `opId` is silently treated as a duplicate |
| N9 | P1 | No index enumerates a room's full op log — **now proven fixed** |
| N11 | P1 | `resolve(keep:"row")` with `content` omitted wipes the row |
| N13 | P1 | `items.profileId` is never written for new rows; the room check throws on the second op |
| R4-P1-6 | P1 | The ack is not a commit proof under the repo's write idiom |
| N17 | P2 | `hlcNow`'s "wait for wall" comment contradicts the throw — **now proven fixed in text** |
| N18 | P2 | `reduceRowOp` does not use `[roomId+table+rowId]` — **now proven fixed** |
| R4-P2-1 | P2 | `visible()` with `deletedAt` absent hides live rows |
| R4-P2-2 | P2 | The clock check runs before the dedup precheck |
| R4-P2-3 | P2 | Two `ConstraintError` policies, indistinguishable in the text |

#### Gate C — fresh, gap, interrupted, symmetric catch-up (step 5)

| ID | Severity | Defect |
|---|---|---|
| R-P0-4 | P0 | The outbox enumerates but still never drains |
| R4-P1-1 | P1 | The outbox ack rule has no liveness bound |
| R4-P1-2 | P1 | Catch-up fan-out multiplies the transfer by the room size |
| R4-P1-3 | P1 | "First end marker wins" and "a disagreeing digest does not mark complete" cannot both hold |
| N7 | P1 | The consistency-audit message has no envelope kind — **now proven fixed in text** |
| N8 | P1 | The outbox row has no `authorSeq` for the derived-ack rule |
| N12 | P1 | Catch-up names one peer with no fallback; a stale responder yields a short "complete" reply |
| R4-P2-5 | P2 | The audit digest omits per-author op counts |

#### Gate D — forgery, replay, cross-room, revocation (steps 5–6)

| ID | Severity | Defect |
|---|---|---|
| R-P0-1 | P0 | Re-pair QR: `createProfile` throws on undefined `room`/`anchorPacked`; no re-pair QR function |
| R-P0-2 | P0 | Roster trust anchor: `anchorPacked` undefined; no chain verification; `applyControlOp` is prose |
| N4 | P0 | `createProfile`'s QR cannot be generated at all — **eliminated** |
| R4-P1-4 | P1 | Compaction drops the roster epoch chain |
| R4-P1-5 | P1 | Rotation orphans every member who was offline at rotation time |
| N6 | P1 | `joinProfile` reads `qr.key`; the QR carries `roomKey` — **now proven fixed in text** |
| N14 | P1 | `op.type` and `authorSeq` are unvalidated |
| R4-P2-4 | P2 | The control path cannot apply "the same rules as row ops" |

#### Gate E — media, UI, retention (step 4)

| ID | Severity | Defect |
|---|---|---|
| N20 | P2 | `Cmd.putItem` is typed `item: Item`; `addItem` passes a partial item — **eliminated** |
| R4-P2-6 | P2 | `AddItemDialog` is fire-and-forget; a third contract delta is missing |
| R4-P2-7 | P2 | `Item.profileId` is a new required field, not in the delta list |
| R4-P2-11 | P2 | The "restoring your shelf…" state has no failure path |

#### Gate F — export, import, compaction, recovery (step 7)

| ID | Severity | Defect |
|---|---|---|
| R4-P2-12 | P2 | Baseline-op `authorSeq` allocation is undefined for import into an existing room |

#### Gate G — real browsers, workers, relay load (step 5)

| ID | Severity | Defect |
|---|---|---|
| R-P1-6 | P1 | Heartbeat, frame cap, room cap, conn-per-IP, origin check, idle disconnect are still prose — **OPEN** |
| N15 | P1 | The relay calls nine undefined helpers — **eliminated**; the underlying gap is R-P1-6 |
| N16 | P2 | "Old-generation hellos fail the gen check" is false; the protection is the hash change |
| N19 | P2 | The `presence` frame is not an `Envelope` — **now proven fixed in text** |
| R4-P2-9 | P2 | §8.4 arithmetic: 2,000 × 5 = 10,000, not 12k |
| R4-P2-10 | P2 | The `persist()`-in-workers justification is wrong |

#### Gate H

No open defects. Gate H's paid-mailbox requirements were closed in round 2 and not reopened.

### What round 4 says the pattern is

The plan's text has genuinely improved — the field names are right, the contradictions are gone, the
schema parses. But "the text is right" and "the behavior is right" are different claims, and only 5
of 26 have evidence for the second.

Round 3's defects were in code that could be executed and found wrong. Round 4's are in prose that
can only be read — and reading is the method that failed in rounds 1 and 2.

Two of the four P0s are new and were invisible under the old method, because both are places where
the plan specifies a step by intent rather than by predicate: "delete the v1 legacy rows" (R4-P0-4)
and "authorSeq contiguous from 1" (R4-P2-12). Neither is a design error. Both are a missing sentence,
and both cost data.

---

## 9. The fix plan

The 23 round-4 findings are not 23 independent bugs. Six are consequences of ledger fixes, and the
four P0s are two missing concepts. Fix the concepts and most of the rest collapse.

### D1 — Give the sequence slot three states

*Fixes R4-P0-1, R4-P0-2, R4-P0-3, R4-P2-2.*

**The missing concept.** The plan assumes every sequence number in an author's range is either
adopted or will be adopted. Every rejection path and every fork path violates that assumption, and
the cursor — a contiguous prefix — has no way to express "this slot is spent but not adopted".

**The change.** One new store and one amended rule.

```
quarantine   PK [roomId+deviceId+authorSeq]
             { opId, reason, receivedAt, raw }
             reason ∈ { bad-type, bad-seq, bad-stamp, cross-room, fork }
```

- **Cursor rule.** A sequence number is *filled* if it is adopted **or** quarantined. The drain
  advances over both. A quarantined slot never blocks its successors.
- **Dedup rule.** A seq hit compares `opId`. Same `opId` → duplicate, clean no-op. Different `opId`
  → **fork**: quarantine both, set a room-level `forked` flag, surface it in sync status.
- **Clock rule.** With rejection now safe, `counter === MAX_COUNTER` is malformed and is rejected
  outright. The absorb path is deleted, which removes R4-P0-2 entirely. If the absorb is kept, bound
  it: `if (ts + 1 > wall + MAX_SKEW) reject`.
- **Restore rule.** A device restoring from an export must not mint until it has learned the room's
  high-water mark for its own `deviceId`, or it must adopt a fresh `deviceId`. This is what actually
  prevents R4-P0-3; fork detection is the safety net, not the fix.

**Why this shape.** One store, one predicate, one comparison. It makes every existing rejection path
safe without weakening any of them, and it turns the plan's three "zero durable change" rules into
"zero *materialized* change, one durable quarantine record" — which is what they always meant.

**Gate tests it adds.** A rejected op at seq N+1 does not freeze N+2. A fork at seq N is flagged, not
dropped. A hostile `{ts: wall+MAX_SKEW, counter: MAX}` is rejected and the room stays joinable. A
restored device's first mint does not collide.

### D2 — Separate the roster from the reachable set

*Fixes R4-P1-1, R4-P1-2, R4-P1-3.*

**The missing concept.** Three rules — ack, catch-up fan-out, completion — all assume every roster
member is reachable. None says what to do when one is not, and the answer cannot be "wait forever".

**The change.** Define `reachable(room) = roster ∩ presence`, with a last-seen timestamp per member.

- **Ack.** An entry acks when every *reachable* member covers its `authorSeq`, **or** the member has
  been unreachable longer than `ACK_GRACE` (default 7 days), **or** the member has left the roster.
  Prune on roster change. A single-device room acks immediately (`every()` on an empty set) —
  harmless, because the ops stay in `ops` and catch-up serves them, but worth stating.
- **Catch-up.** Fan out the *request* to every presence member, but elect one responder: the member
  with the lowest `connectionId` among those advertising a high-water mark that covers the request.
  Others suppress for `RESPONDER_SUPPRESS` (500 ms) and answer only if the elected one has not
  started. Keep the digest cross-check for replies that do arrive.
- **Completion.** `complete` = one verified end marker **and** no contradicting marker within
  `SETTLE` (2 s after the first). A late contradiction re-opens the room as incomplete and cancels
  any pending GC.

**Why.** Keeps N12's fix (a stale responder cannot fake completeness) while removing its cost (9× the
history) and its liveness hole (one absent member blocks the outbox forever). Three rules become one
rule applied three times.

### D3 — Put the roster chain in the snapshot

*Fixes R4-P1-4.*

The snapshot carries the full signed epoch chain from epoch 1, not just the current roster. It is one
signature per roster change — a few hundred bytes for a room that has ever removed a device. The QR
keeps carrying epoch 1 plus the owner's public key. A joiner walks the chain from its anchor to the
current epoch; a snapshot without a chain is rejected as untrusted.

Without this, compaction silently converts a verifiable room into an unjoinable one, and the only way
to join is to trust the current roster blindly — which is R-P0-2 again.

### D4 — Give rotation an in-band notice

*Fixes R4-P1-5.*

Before leaving the old hash, the owner posts a signed `rotate-key` control op to the **old** room. It
carries the generation only, never key material — that rule already exists. The old relay room stays
alive for a bounded window (30 days) and serves that op to anyone who connects.

A client that receives it renders a blocking "this room was rotated — re-pair with the owner" state
and stops minting into the old room. No key moves; the notice is a pointer, not a credential.

This is the only way an offline member learns it must re-pair. Without it, the member's post-rotation
edits are stranded and the UI says nothing.

### D5 — Keep two code artifacts

*Fixes R4-P1-7.*

Not a return to skeletons. Two files:

1. **`stores.ts`** — the v2 stores declaration as a constant. The plan *references* it; it never
   restates the table. This is the artifact that has been wrong in every round, and it is 12 lines.
2. **`harness/`** — the invariant tests, run in CI: the total order is strict and total; the cursor
   is monotonic; a quarantined slot fills; the absorb stays within skew; the ack rule terminates; the
   digest covers the log. The harness imports `stores.ts`, so a schema edit that breaks a query fails
   in CI rather than in round 5.

Everything else stays prose. The plan's argument for prose — a wrong design is expensive to unwind —
is correct and unaffected.

### D6 — Give the promote a delete predicate, and say whether writes are blocked

*Fixes R4-P0-4, R4-P2-12.*

**The missing concept.** "Delete the v1 legacy rows" names an intent, not a set. The plan has the set
— `meta.idmap`'s keys are exactly the v1 ids — and never says to use it.

**The change.** Three sentences in §6.1 step 7:

1. The delete set is `meta.idmap`'s keys, iterated explicitly. Never `store.clear()`.
2. State whether the app is writable during migration. If it is (step 8 implies it is), the promote
   must preserve rows written after staging began — the idmap-scoped delete does that, and nothing
   else does.
3. Baseline-op `authorSeq` starts at the destination room's `nextAuthorSeq`, not at 1. For a fresh
   migration those are the same number; for `inventoryDB` import into an existing room they are not,
   and starting at 1 aborts the promote.

**Gate A test it adds.** Write an item while migration is running, promote, assert the item survives
and the migrated rows appear exactly once. The current Gate A wording ("each row exactly once")
passes under a `clear()` implementation, so it cannot catch this.

### What not to change

The architecture is sound and should not be touched: stateless relay, room-per-profile, full local
log, contiguous per-author sequences, AEAD envelopes, re-pair rotation, derived conflicts,
snapshot-plus-tail compaction.

The failure mode is not the architecture — it is that the plan keeps adding mechanisms without a state
model for *an op that exists but was not adopted*, and keeps specifying steps by intent rather than by
predicate. **D1 is the state model. D6 is the predicate discipline.** D2–D5 are the three places where
the same assumption leaks out, plus the verifiability regression.

### Priority

| Order | Fix | Why |
|---|---|---|
| 1 | **D1** | One store and one predicate; closes three P0s |
| 2 | **D6** | Three sentences; closes the fourth P0 |
| 3 | **D2** | Makes the outbox and catch-up terminate when somebody's phone is off |
| 4 | **D5** | Stops round 5 from being able to say this again |
| 5 | D3, D4 | Close the two remaining P1s |
| 6 | R4-P1-6 | One sentence in §6.3, plus a Gate B test |
| 7 | The P2 table | Individually small; R4-P2-8 (duplicated text) is the one that prevents regressions |

---

## 10. Verification log

Harness: this folder (`tools/audit/`, see `README.md`). Dexie 4.4.7, `fake-indexeddb` 6.2.8,
Node 26.3.1 (`env -u LD_LIBRARY_PATH -u LD_PRELOAD /usr/bin/node`).

**Two harnesses, two purposes.** `run-all.mjs` (round 3) encodes the *previous* plan and reports 12
failures (7 + 5) — that is correct, it is the historical record. `pass5-audit.mjs` encodes the
*current* plan and is the one round 4 reports on: **27 checks, 0 failed.**

### Round 4 — `pass5-audit.mjs`

| Check | Result |
|---|---|
| v2 schema parses, 9 stores | Pass |
| N1: `migrateStaging` present | Pass |
| N9: `ops.where("roomId")` enumerates | Pass |
| R-P0-4: `outbox.where("state")` enumerates | Pass |
| N18: `[roomId+table+rowId]` excludes control ops (documented) | Pass — 2 of 3 |
| N5: hostile `MAX_COUNTER` op absorbed, not thrown | Pass |
| N5: local mint works 1s after | Pass |
| **R4-P0-2a:** absorb emits a stamp beyond `MAX_SKEW` | Pass — `wall + 86,400,001 ms` |
| **R4-P0-2b:** a fresh device rejects that stamp | Pass |
| **R4-P0-2c:** every later mint from the absorbing device is rejected | Pass |
| P0-5: below-prefix op does not regress | Pass |
| P0-5: gap then fill drains | Pass |
| **R4-P0-1a:** a rejected op leaves its slot unfilled | Pass — cursor stays 5 |
| **R4-P0-1b:** later ops stranded in `pending` | Pass — 2 stranded |
| **R4-P0-1c:** re-delivery cannot repair | Pass |
| **R4-P0-3a:** different `opId` at the same seq → `dup` | Pass |
| **R4-P0-3b:** no store can record the fork | Pass |
| **R4-P1-1a:** one absent member blocks every ack | Pass — 0 of 12,000 |
| **R4-P1-1b:** resume re-sends the whole log | Pass — 7.2 MB per resume |
| **R4-P1-1c:** roster removal unblocks it | Pass — 12,000 of 12,000 |
| P2-1: `visible({deletedAt: 0})` false | Pass |
| P2-1: `visible({deletedAt: null})` true | Pass |
| **R4-P2-1:** `visible({})` false — live row hidden | Pass |
| **R4-P1-6a:** request success precedes commit | Pass |
| **R4-P1-6b:** aborted tx still reported success | Pass |
| **R4-P1-2:** 9 responders × 10 MB = 90 MB | Pass |
| **R4-P1-3:** first-wins makes disagreement unreachable | Pass |

### Round 3 — `run-all.mjs` (historical)

| Check | Result |
|---|---|
| v2 schema parses | Pass — 8 tables |
| `migrateStaging` present | **Fail** — absent |
| `outbox.where("state")` | Pass |
| `ops` author-range `between()` | Pass — 4 of 4 |
| `&[roomId+deviceId+authorSeq]` duplicate | Pass — `ConstraintError` |
| `ops.where("roomId")` | **Fail** — `DataError` |
| `[roomId+table+rowId]` reaches control ops | **Fail** — 2 of 4 |
| `files` compound PK | Pass |
| `pending` compound PK | Pass |
| Outbox row carries `authorSeq` | **Fail** |
| `visible({deletedAt:0})` | Pass — false |
| `resolve(keep:"row")` flat | Pass |
| `resolve(keep:"row")` without `content` | **Fail** — row wiped |
| Cursor below-prefix | Pass |
| Cursor gap drain | Pass — 4 |
| Cursor dup re-delivery | Pass — frozen |
| Cursor fractional `authorSeq` | **Fail** — buffered in `pending` |
| `rank("evil")` | **Fail** — 0 (treated as put) |
| `hlcReceive` equal-ts 900 | Pass — 901 |
| `hlcReceive` far-future | Pass — reject |
| `hlcReceive` counter `MAX_COUNTER` | **Fail** — emits `MAX_COUNTER + 1` |
| Hostile op `{ts: now+23h, counter: MAX}` | **Fail** — local mint throws for 23h |

### Round 2 — schema checks

| Check | Result |
|---|---|
| `files: "&[roomId+hash]"` parses | Pass — compound PK, `unique: true` |
| `pending: "[roomId+deviceId+authorSeq]"` parses | Pass |
| `ops` unique index | Pass — `ConstraintError` |
| `ops` control op with no `table` | Pass |
| `ops` author range query | Pass |
| `outbox.where("state")` without the index | **Fail** — `SchemaError` |
| `outbox` with `state` added | Pass |

### Source claims spot-checked against the repo

All accurate as of round 4: `addItem(locationId, draft)` two-arg signature; `error: string | null`;
`LocationSelectPage.tsx:95` reads `loc.itemCount`; `deleteLocation` does not cascade;
`GlobalSearchPage` uses a one-shot `useEffect`; `openDB` has no `onversionchange`/`onblocked`;
`nanoid()` is 7 chars of `Math.random`; two manifest sources, both `48x46`, both referencing a
`favicon.svg` that does not exist; `devOptions.enabled: true`; `tsconfig.app.json` has no worker lib.

### External claims spot-checked

The ITP 7-day cap and the Home Screen exemption are accurate per WebKit's current ITP documentation.
The `persist()`-in-workers claim is not (R4-P2-10).

---

## 11. What remains unverified across all four rounds

- **Runtime behavior** of the worker, the relay, and browser storage. All four rounds defer these to
  Gates A–H.
- **Cloudflare numeric claims.** Round 1 flagged them; round 2 accepted the plan's caveats; rounds 3
  and 4 did not re-check them. They remain model-only.
- **The frontend build.** No round ran it. The frontend has no `test` script, and `node` on the
  default `PATH` in this environment is broken (a `libstdc++` mismatch); the Dexie checks ran with
  `LD_LIBRARY_PATH` cleared and `/usr/bin/node`.
- **The relay.** No implementation exists — `backend/` is a FastAPI items/users app, not a relay.
- **The migration itself**, and the roster chain.
- **The plan's factual claims about the frontend** were verified in round 2 and spot-checked in
  rounds 3 and 4. They were accurate at all three snapshots.

**That is exactly why 12 of the 26 remain unproven** — the plan's own gates are the only evidence
path, and the gates are checklists.

---

## 12. Bottom line

The plan has improved in every round, and the improvements are real: the op identity, the total
order, the cursor, the table allowlist, the `hlcReceive` call site, and the sequence serialization
are genuinely fixed. The rounds that could execute their checks verified them.

But the pattern across rounds is consistent: **each rewrite closes the named defect and leaves a
narrower one in its place.** Round 2 closed round 1's eight P0s at the design level and introduced
ten blocking defects. Round 3 closed six of those and introduced five P0-class defects — two of which
re-open the original P0s one layer down:

- The migration fix (R-P0-10) still drops the baseline ops, so A-P0-1 is not closed.
- The clock fix (R-P0-8) can brick writes for 24h, which is A-P0-3 scenario 6 in a new form.

Round 4 moved the pattern up a level: the defects are no longer in code that can be executed and
found wrong, but in prose that can only be read — and reading is the method that failed in rounds 1
and 2.

**The highest-leverage next step is D1**, because it is one store and one predicate and it closes
three P0s. **D6** is second, because it is three sentences and it closes the fourth. **D2** is what
makes the outbox and catch-up terminate in a room where somebody's phone is off. **D5** is what stops
round 5 from being able to say this again.

The companion document `owlshelf-dexie-migration-+-peer-sync-spec-gaps.md` covers the other half of
the problem: roughly 12 of the 23 round-4 findings are missing spec rather than wrong design, and the
missing document is an interface appendix — types, byte layouts, state machines, and constants —
not more prose about invariants.

**No source files were modified by any audit round.** The only artifacts are the harness in this
folder and this history.
