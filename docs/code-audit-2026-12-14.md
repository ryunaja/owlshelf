# Code audit — 2026-12-14

Scope: static audit of `backend/app/relay/*`, `frontend/owlshelf/src/lib/*`, worker command/sync paths, and key UI/data-flow seams. I also ran the documented checks:

- `cd backend && .venv/bin/python -m pytest -q` → **285 passed**
- `cd frontend/owlshelf && env -u LD_LIBRARY_PATH npm run -s harness` → **0 failed / 579 checks**

The passing suites mean the covered behaviors hold. Findings below focus on gaps, unguarded edges, and bugs that are not obviously exercised by those checks.

## Severity key

- **High** — can corrupt/silently lose data, break sync invariants, or bypass an intended safety rule.
- **Medium** — real bug/gap with bounded impact or requiring a specific edge case.
- **Low** — inconsistency, maintainability risk, or defense-in-depth gap.

---

## Findings

### 1. Cross-room move can mint into a rotated destination room (High)

`executeCommand` blocks minting when the *source* room has `rotationPending` (`cmd.ts`, move path checks only `room.rotationPending`). In the cross-room branch it loads `destinationRoom` and mints destination ops into it, but never checks `destinationRoom.rotationPending`.

Effect: a device can continue producing ops for a room that has been rotated away (the "stop minting / re-pair" invariant is enforced for local edits and same-room moves, but not for cross-room move destinations). That can strand edits in the old generation / create confusing post-rotation state.

Evidence: `frontend/owlshelf/src/lib/cmd.ts` around the `moveItem` cross-room branch (`destinationRoom = await readRoom(...)` then `mintInto(destinationRoom)` with no `rotationPending` guard).

**Fix:** reject the command when `destinationRoom.rotationPending !== undefined`, with the same validation error used for rotated source rooms.

### 2. Cross-room move can strand image bytes for the destination room (High)

When moving an item with an `idb://<hash>` image, the command copies the blob row into the destination room only if the source blob exists locally (`cmd.ts`: `const sourceFile = await db.files.get([command.roomId, imageHash]); if (sourceFile) await db.files.put(...)`). If the bytes are not present locally (e.g. placeholder/not-yet-fetched media), the destination item is still written with the same `imageUrl` hash but the destination room has no `files` row for it.

`blobDemand`/blob storage is room-scoped (`files` PK is `[roomId+hash]`), and demand is issued by `(roomId, hash)`. There is no fallback copy from the source room. Result: after a cross-room move, the image can become permanently missing in the destination room even though the hash is known.

**Fix options:** block cross-room move when referenced blob bytes are absent (with a clear error), or fetch/ensure bytes before commit, or record a cross-room blob dependency that the blob-demand path can resolve. The safest minimal fix is to refuse the move when `imageHash` is set but `sourceFile` is missing.

### 3. No location/room ownership validation for item placement (Medium)

`normalizeItem` requires `locationId` to be a string but does not verify the location exists or belongs to the same room/profile. `putItem`, same-room `moveItem`, and cross-room `moveItem` all accept caller-provided `locationId` values and persist them.

Effect: malformed or buggy clients can create items whose `locationId` points to a location in a different profile/room, or to a nonexistent location. This creates orphaned/confusing rows and breaks UI assumptions (counts/filtering by location).

Evidence: `frontend/owlshelf/src/lib/payload.ts` (`optionalId(payload.locationId)` only checks string shape); `cmd.ts` move/put paths do not load/validate destination location.

**Fix:** on put/move, load the destination location and confirm it belongs to the destination room/profile (or reject). For cross-room moves, validate against the destination room.

### 4. `deleteLocation` does not handle contained items (Medium, product/data-integrity gap)

`deleteLocation` only tombstones the location row (`cmd.ts`). It does not move, tombstone, or block deletion of items whose `locationId` references that location.

Effect: items can become orphaned under a deleted location. Depending on UI queries this may hide items or show them as detached. There is also no `deleteProfile` command, so lifecycle rules are incomplete.

**Fix:** decide the invariant explicitly: either cascade-tombstone items, move them to a default location, or refuse deleting a non-empty location.

### 5. `joinRoom` can leave stale per-room sync state behind when reusing an empty room id (Medium)

`joinRoom` refuses to join over a room that already has ops/items/locations, but if an existing room record exists with no data it overwrites the room/profile rows. It does not purge existing `outbox`, `pending`, `quarantine`, `files`, `snapshots`, or old notice/meta records for that room id.

Effect: stale outbox/quarantine/snapshot/file rows from a previous incarnation of the same room id could leak into the new join (wrong cursors/blobs/conflict state). Probably rare, but the function's contract is "fresh join / full catch-up".

**Fix:** when reusing an empty existing room id, run the same purge set used by leave/reset for that room (or require an explicit reset path).

### 6. Duplicate `FileRow` interface in `stores.ts` (Medium)

`frontend/owlshelf/src/lib/stores.ts` declares `export interface FileRow` twice (lines ~45 and ~139) with different shapes (`createdAt` present in the first, absent in the second; field order differs). TypeScript interface merging masks this, but it is ambiguous and easy to drift.

**Fix:** keep a single `FileRow` definition (including `createdAt`, which matches the actual stored objects).

### 7. `admitRemoteOp` records quarantine timestamps with `Date.now()` instead of `now()` (Low)

`admitRemoteOp` accepts a deterministic `now` option and uses it for HLC receive, but `quarantineSlot` stores `receivedAt: Date.now()` (`reduce.ts`).

Effect: breaks deterministic tests/harness expectations for quarantined ops and makes time behavior inconsistent with the rest of the admission path.

**Fix:** pass `now()` into `quarantineSlot`/use the option consistently.

### 8. Admission ordering edge case for bad type + bad sequence (Low)

In `admitRemoteOp`, the bad-type branch runs before the bad-seq branch. For a bad-type op with a non-integer/non-positive sequence, it quarantines as `bad-type` and then calls `advanceCursor` (which refuses non-integer seq). The slot is recorded with a malformed seq key.

Effect: odd malformed input is classified inconsistently (`bad-type` vs `bad-seq`) and may leave an unhelpful quarantine record. Not a normal-path bug, but the validation order is muddy.

**Fix:** validate seq shape before type/quarantine decisions, or handle bad-seq first.

### 9. Relay egress byte accounting is inconsistent with inbound (Low)

Inbound frame size is measured as `len(raw.encode("utf-8"))` (`endpoint.handle_frame`). Outbound shed/accounting uses `len(raw)` on Python strings (`registry._deliver` / `charge_egress`). For ASCII JSON they match, but the contract/comments state "budgets are in BYTES".

**Fix:** use UTF-8 byte length consistently for both inbound and outbound accounting.

### 10. `importRoom` (dev-only) creates rooms without real pairing anchors (Low / known dev-tool gap)

`roomShare.importRoom` imports a room key/roster without `ownerPub`, `rosterAnchor`, `rosterEpoch`, or `rosterChain`. It is explicitly labeled dev-only, but imported rooms cannot participate in the signed pairing/control-plane flows the production path expects.

Effect: dev import can produce states that are impossible in production and confuse debugging (e.g. unshareable/unverifiable rooms). This is acceptable for a dev seam but should remain clearly fenced.

**Fix:** keep it dev-gated (already is) and document the limitation in UI/help text; alternatively mint a repairable anchor when the importing device has keys.

---

## Gaps / risks observed (not necessarily code bugs)

- **Signed row-op authorship is not enforced yet.** `ROSTER_ROLES` notes `reader` is advisory until row ops carry signatures (`stores.ts`). This is an important security/authorization gap by design, but it means role enforcement is currently social/UI-level for row writes.
- **No cross-room blob resolution.** Media transfer is room-scoped; cross-room moves rely on local blob copy. See finding #2.
- **No cascade/integrity constraints for location deletion or location ownership.** See findings #3/#4.
- **`evaluateAcks` reads room/entries before opening the write transaction** (`outbox.ts`). Because acking is monotonic this is mostly safe, but it can make decisions on a slightly stale snapshot.
- **`reaper`/bans/refusals maps are only lazily cleaned** (`backend/registry.py`). Bounded in practice but not actively pruned.
- **Dev-only unsigned room import path exists** (`roomShare.ts` / `dev-import-room`); guarded by `devTools`, but worth keeping fenced.

## Suggested next checks (targeted)

1. Add a harness case: cross-room move while destination room has `rotationPending` → must reject.
2. Add a harness case: cross-room move of an item whose `idb://` blob is missing locally → define/lock expected behavior.
3. Add a harness case: move/put item with a `locationId` from another room → must reject.
4. Add a reducer test asserting `quarantine.receivedAt` uses injected `now()`.
5. Add a backend test asserting egress accounting uses UTF-8 byte length (non-ASCII frame payload).

