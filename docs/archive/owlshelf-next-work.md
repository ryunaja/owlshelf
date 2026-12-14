# owlshelf — the next two sittings: legacy migration, then step 7

**Status:** 2026-11-24, branch `feat/sync-core`. Written at the end of a long session, on
purpose **before** any code was changed: both items below rewrite paths that carry user
data, and a half-applied version of either is worse than none. Read this file first, then
`owlshelf-code-vs-plan.md` §5.7 / §5.10 / §5.12 and `owlshelf-dexie-migration-+-peer-sync-spec-gaps.md` W1.

**Evidence standard (plan §13):** a claim is proven by execution. Everything asserted below
about the deployed app was read from `main` and is cited; everything about the current tree
is cited by file.

---

## Status 2026-11-30 — this runbook is executed, and roster v2 with it

| Work | State | Evidence |
| --- | --- | --- |
| Part 1 — legacy notice + JSON dump | **done** | `src/lib/legacyNotice.ts`, `LegacyDataNotice.tsx`, `harness/suites/legacyNotice.test.mjs` (4 checks) |
| Part 1 — delete the staging engine | **done** | `migrate.ts` (628 lines), `migrateStaging`, `StagedRow`/`MigrationProgress`, `META_KEYS.idmap`/`migrate`/`seedRemoved`, the v2 upgrade's legacy detection, the demo-seed `populate`, `mockItems.ts`, `Room.migration` — all removed |
| Part 1 — Gate A re-read | **done** | `owlshelf-code-vs-plan.md` §5.-2 |
| 7a — exporter | **done** | `src/lib/backupExport.ts`; rows + referenced blobs + provenance, no op log / room key / device identity |
| 7a — importer `load` | **done** | `src/lib/backupImport.ts`; re-roots, one transaction, duplicate load refused |
| 7a — UI | **done** | share dialog → "Export a backup…" and "Restore into this shelf…"; profile list → "Load a backup" |
| 7a — importer `restore` | **done** (2026-11-30) | `restoreBackup` (`backupImport.ts`): archive rows re-materialised with fresh HLCs, live rows the archive lacks tombstoned, one transaction behind the fourth control kind `reset` (`mintReset`/`verifyOp`); owner **or** a `recovery` device may sign. `room.reset` keeps the signer's `sig`, so `sync.ts`'s `reset-request` re-serves it on presence and a device that was offline during the restore still learns who authorised it. Worker `backup-restore`, `RestoreBackupPanel` in the share dialog, `harness/suites/restore.test.mjs` (10 checks) |
| roster v2 (§5.10) | **done** (2026-11-30) | `pub` per member, four roles + `recovery` flag, owner/manager epochs, signed claim admission (`sync.ts`), `removeMember` without rotation; `harness/suites/rosterV2.test.mjs` (17 checks) |
| roster v2 — role edits, device names, manager invites | **done** (2026-11-30) | `setMemberRole`/`setMemberName` (`rooms.ts`), signed `RosterMember.name`, worker `pairing-role`/`pairing-rename`, manager-mintable invites gated by `canMintRoster`, two-line member rows in `ShareRoomDialog`; `rosterV2.test.mjs` (20) + `pairing.test.mjs` (22) |
| bug — an imported shelf never reaches a joined device | **fixed** (2026-11-30) | the importing device's own shelf holds the wire, so the imported room JOINS that connection; the engine compared presence against an id it minted itself, was never on the responder ladder, and served nobody. `SocketLike.connId` + `relayConnId` (`sync.ts`), `RoomAdapter.connId` (`socketHub.ts`); `harness/suites/importJoin.test.mjs` "the imported room is the SECOND room on the wire" (real relay) |
| 7b — snapshot + compaction + GC | **built 2026-12-14** | `src/lib/snapshot.ts` (record, stable-JSON digest, fold, `adoptSnapshot`, §15.7's trigger, `compactRoom` — now INCREMENTAL and pruning by default), `src/lib/catchup.ts` (snapshot chunks ahead of the op chunks, `lowWater` + the `max(cursor, cutoff)` boundary on both sides, frame-safe `CHUNK_BYTES`), `src/lib/blobGc.ts` (reachability = rows ∪ retained ops ∪ snapshot `mediaRefs` ∪ held, once per 24 h, behind the verified-end-marker gate), `roster.ts` → `verifyRosterChain` (gate F's post-compaction joiner). Suites: `snapshot` 8, `catchupSnapshot` 9, `blobGc` 5, plus `catchup` +3, `sync` +5, `syncErrors` +1, `audit` +1, `worker` +1. §5.13 / §5.14. |
| 7b — the baseline `putProfile` op at create | **open, deliberately** | A joiner cannot learn the owner's shelf name until the owner renames. Deferred with its cost measured: it breaks "a fresh room has no ops", touches 29 harness call sites, and interacts with `decideAck` for a peerless room. §5.13 point 2. |
| 7c-A — the mailbox, no money | **not started** — needs a staging relay | the store (ciphertext, TTL, dedupe), stateless token verification, client re-encryption on rotation, snapshot-or-refuse past the TTL, copy. Not gate H |
| 7c-B — money | **not started** — after `RW-H1` | issuance service, key custody, refunds/revocation, recovery, support, SLA. **This** is gate H |

Hand-off run, all five green: client `577 checks / 0 failed`, backend `285
passed`, `tsc -p tsconfig.app.json`, `eslint src harness`, `npm run build`.

The sections below are kept as the record of what was planned, including the
parts superseded on 2026-11-24. Do not read the PART 1 steps as a to-do list;
read the table above.

---

# Part 1 — the legacy migration is pointed at the wrong database

> **DECIDED 2026-11-24: the legacy migration is DROPPED** — keep a notice and a JSON
> dump instead. Owner: *"i think it is a good desition to drop the migraation it remove alot
> of test cases and part of the code which is redundent before"*. This supersedes §1.3 and
> §1.4 below, which are kept only as the record of what was planned and is not being built,
> and it supersedes the earlier "keep the migration" decision in code-vs-plan §5.12 — that
> decision was made believing the source was a user's shelf, when it is the demo app's
>  store. The owner's own observation is the argument: *"most data is just
> seeded data which was remove already and it was more like a demo version."* With that
> true, §1.3's rewrite buys nothing and costs a permanent `condition: number` → v2 mapping
> invented to carry demo rows. The minimal safe shape is three sentences of policy:
>
> 1. **Never read it as data and never delete it.** `inventoryDB` stays on disk, at its own
>    version, untouched — the new app uses a different database name (`owlshelf-db`), so
>    there is no collision to manage.
> 2. **Detect and disclose.** On first run, if `inventoryDB` has an `items` store with
>    rows, say so plainly: "This browser has data from an older version of the app. It
>    can't be carried over, but you can download it." One dialog, no wizard.
> 3. **Offer the bytes.** A JSON dump of `store.getAll()` behind a download button (~20
>    lines). That is what makes "we did not migrate" honest rather than lossy.
>
> **What this decides, concretely:**
>
> | Delete | Keep |
> | --- | --- |
> | the  source adapter and the  → v2 mapping | the detect-and-disclose dialog and the JSON dump (~20 lines each) |
> | §1.4's migration tests, and the fixture that hung | "no silent data loss" as a clause, now satisfied by disclosure |
> | most of Gate A — seed removal, … remapping, , resumability | first-run flows, and "a write made while the notice shows survives" |
> | `migrate.ts`'s staging engine, `migrateStaging` store, idmap — **once the notice path is green**, in a commit of its own | `inventoryDB` on disk, untouched, at its own version |
>
> Order: (1) notice + dump + tests green; (2) delete the staging engine in its own commit
> so the "remove 600 lines" diff is separable from the "add a dialog" diff; (3) Gate A
> re-read against what remains.

## 1.1 The facts

The deployed branch (`main`) stores the user's shelf in **raw IndexedDB**, not Dexie:

| Fact | Where |
| --- | --- |
| `DB_NAME = "inventoryDB"` | `main:frontend/owlshelf/src/data/database.ts:20` |
| `indexedDB.open(DB_NAME, 1)` | `:31` |
| one store: `createObjectStore("items", { keyPath: "id" })` | `:47` |
| row shape: `{ id, name, condition: number, description }` (+ whatever the page adds) | `:10-17` |
| no other stores, no other database | whole file |

`src/lib/migrate.ts` on this branch reads a **Dexie v1 `owlshelf-db`** (`profiles` /
`locations` / `items`, seeded ids `p1` / `loc-home-shelf`). Since `feat/sync-core` has never
been deployed, **no browser has that schema** — it exists only because this branch created
it. So the migration currently carries data from a source that has no users, and none from
the one that has every user. `owlshelf-dexie-migration-+-peer-sync-spec-gaps.md` W1 (which
claimed `inventoryDB` never existed) is retracted in place.

## 1.2 What "keep the migration" means now

The owner decided to keep migrating (code-vs-plan §5.12). That decision is about **the
deployed user's data**, and it does not require keeping a Dexie-v1 code path nobody has:

- **Keep**: the promote engine — stage, one commit, baseline ops, resumable progress, "a
  write made while migration runs survives". That shape is right for any source.
- **Replace**: the source adapter (Dexie v1 tables → raw `inventoryDB`).
- **Drop**: the demo-seed manifest and the `SEED_REMOVED` idmap sentinel. There is no seed
  in the deployed app; every row in `inventoryDB` is the user's data, so the
  "unmodified seed rows are deleted" rule has no subject. Do not delete the code until the
  new path is green — then remove it in a commit of its own.

## 1.3 Order of work — **SUPERSEDED, do not build**

> Retained as a record: this is the migration that *would* have been written, and the
> mapping it would have needed. Nothing below is to be implemented.

1. **Fixture first.** `harness/lib/inventoryDb.mjs`: build a *real* `inventoryDB` with
   `fake-indexeddb` — version 1, store `items` keyPath `id`, rows written through raw IDB
   with the deployed shape, including `condition` as a number and a row with a missing
   `description`. If the fixture cannot reproduce the deployed schema, nothing downstream
   is trustworthy and the rest of this plan must not start.

   **First attempt failed — read this before writing it again.** A draft suite (three
   tests: build+read, the open-creates-it trap, delete+rebuild) was written and
   **hung** under `fake-indexeddb` rather than failing, so it was removed instead of left
   red or hanging. Nothing about it was proven, including the trap test. Two things to get
   right next time:

   - **Every handle must be closed on every path**, and `deleteDatabase` must be awaited
     with a hard timeout — a delete blocked by a live connection evidently does not settle
     under this fake, and an unsettled promise inside a suite hangs the whole run.
   - **A versionless `open()` cannot be used to probe existence.** `indexedDB.open(name)`
     with no version still runs `onupgradeneeded` for a missing database, so a handler that
     creates the store will create it — the "no store means absent" check must run *after*
     an open that deliberately creates nothing (no `onupgradeneeded` handler at all), and
     the probe must close immediately without writing.

   Keep the fixture small and serialise open → write → close before any delete.
2. **Reader** (`src/lib/legacyInventory.ts`): `readLegacyInventoryDb()` →
   `{ items: LegacyItem[] } | null`, where `null` means "no legacy database on this
   browser". Two traps, both real:
   - `indexedDB.open("inventoryDB")` **creates an empty database** if none exists. Check
     `indexedDB.databases()` when available; otherwise open, and treat "no `items` store"
     as *absent*, close, and write nothing.
   - Open **without a version** and **never** upgrade, never write, never delete. A
     version bump here would rewrite a user's only copy.
3. **Mapping** (`legacyInventory.ts`, pure, testable without a DB):
   | legacy | v2 |
   | --- | --- |
   | one whole database | one profile (name: ask the user, default "My shelf") + one room |
   | `name` | item `name` |
   | `description` | item `notes` |
   | `condition: number` | the app's condition vocabulary — **needs one decision from the owner**: 1..5 → which labels, and what an out-of-range value becomes (recommend: clamp, keep the number in `notes` as "condition N" so nothing is silently lost) |
   | item `id` | keep as the row id; the room is new, so no collision with any other device |
4. **Promote** through the existing staging path: rooms + rows + baseline ops in one
   transaction, `meta.legacyImported = { source: "inventoryDB", at, count }`. Do **not**
   delete `inventoryDB` on success in the first version — record it and leave it; a later
   GC decision can remove it once this path has been exercised in the field.
5. **Gate A re-read.** Its clause list was written for the Dexie-v1 story. Re-read it
   against this source and delete the clauses that describe a schema no user has
   (seed removal, `p1`…`b6` remapping, `SEED_REMOVED`); keep "a write during migration
   survives the promote", "resumable after interruption", and "no silent data loss".

## 1.4 Tests this owed — **SUPERSEDED, not owed**

| Test | Pin |
| --- | --- |
| fixture round-trip | the reader sees the deployed shape, including a missing `description` |
| no `inventoryDB` at all | `null`, and **no empty database is created** |
| `inventoryDB` present but no `items` store | treated as absent, nothing written |
| `condition` out of range / non-numeric | mapped per the decided rule, value not silently dropped |
| promote interrupted, then re-run | resumes; no duplicate rooms, no duplicate rows |
| promote fails | `inventoryDB` untouched, nothing deleted |
| a profile created while migration runs | survives the promote (existing clause, keep it) |

---

# Part 2 — step 7, from where it actually stands

Step 7 is three products in one plan row (`owlshelf-sync-plan.md:140`). Only the first is
locally decidable, so the split is deliberate.

## 2.1 7a — backup/restore (partially built)

| Piece | State |
| --- | --- |
| container (§15.9): header/manifest/meta/rows/ops/files, PBKDF2-600k, AES-256-GCM, per-path AAD, deflate-or-raw per section, 14 tests | **done** (`src/lib/exportFormat.ts`) |
| blob selection/compaction: `idb://` scan, dedupe, `missing`, `orphanCount`, 1 test | **done** (`src/lib/exportBlobs.ts`) |
| exporter: walk one room at a time → rows (profiles/locations/items incl. tombstones), room record as provenance (`ownerPub`, `ownerDeviceId`) and **never** `deviceId`/`deviceKeys`/`roomKey`; blobs via `collectExportBlobs` | **done** (`src/lib/backupExport.ts`) |
| importer `load` path (no room with that id): re-root — fresh `roomId`, fresh room key, epoch-1 anchor signed **locally**, rows re-materialised as baseline ops | **done** (`src/lib/backupImport.ts`) |
| importer `restore` path (room present): owner-signed reset + re-baseline; recovery-device authoring **unblocked by roster v2** (code-vs-plan §5.10) — the reset control op is the missing piece | next |
| "not backed up" sentence from `missing[]`; >200 MB warning (wired) | with the exporter |
| UI: export from the share dialog, import from the profile list | with the exporter |

Rules already decided, do not re-derive: a backup carries **no op log** (§5.7: the restore
re-baselines; replaying another room's history invites corruption), **no device identity**,
and a restore **re-roots** because the case it exists for is the owner being gone.

Order: exporter → importer `load` → UI → `restore`. **All four are done** as of
2026-11-30: the in-room restore is the `reset` control op (the fourth kind, widening
§6.4's union of three) plus the re-baseline behind it — see `owlshelf-code-vs-plan.md`
§5.7 and §5.10.1. A `recovery` device may sign it, not only the owner: restricting it
to the owner would have made the flag decorative, since the case it exists for is the
owner being gone.

## 2.2 7b — snapshot + compaction + GC (§15.2, §8.2)

**BUILT 2026-12-14, both halves** — `owlshelf-code-vs-plan.md` §5.13 (the compaction base,
the low-water rule) and §5.14 (serving, pruning, GC). Complete as a step: a peer below a
cutoff is served snapshot + tail on `catchup-reply`, ownership is verified through the epoch
chain against the pinned `ownerPub` before adoption (gate F's clause), `compactRoom` prunes
by default, and `blobGc.ts` reclaims media behind §15.11's verified-end-marker gate. Two
notes that were carried in and held up:

- **Media is already compressed** (`capture.ts` → WebP q0.8). No "compress the blobs" step
  was added; compression pays on rows/ops JSON only.
- **`compression` is per-section and recorded** in the export (`codec`), and a snapshot does
  the same rather than assuming — here the record is JSON and the transport is the sealed
  frame, so there is no codec field to carry.

Two findings from finishing it, both worth knowing before touching this code again:

- **The fold had to become incremental.** After pruning, the log no longer starts at seq 1,
  so a second compaction that folded "the covered ops" would have produced a snapshot of the
  last few edits and deleted the room. It folds onto the previous snapshot's rows instead.
- **The audit digest counted stored ops, which pruning invalidates.** One compacted device and
  one unpruned device then disagree while both are converged — rung 2 (`rebuild`) on every
  audit, `attention` forever. Its log-shaped input is now the per-author ADOPTED depth, the
  same map the audit already advertises.
- **`catchup.ts`'s `CHUNK_BYTES` was the frame cap itself.** A sealed body is base64'd once
  and a row payload's `"` double before that, so a "512 KB" chunk was a ~900 KB frame that
  the relay drops at the protocol layer. Latent while chunks were small, fatal the moment a
  snapshot shipped. It is now `FRAME_CAP * 0.4` and a test seals a worst-case chunk.

**Not built, deliberately:** the baseline `putProfile` op at create (§5.13 point 2 — a
joiner still cannot learn the owner's shelf name until the owner renames; it changes the op
log of every new room and 29 harness sites, so it is its own sitting).

## 2.3 7c-A — the mailbox, without money

**Decided 2026-12-14: 7c is two slices, and only the second half needs a till.** "Paid
mailbox" was one row because the store and the till were one idea. They are not: the store, the
client work and token **verification** need no payment provider, no price, and no answer to
"may we charge?" — the plan itself draws the line (`§3.2`: *"Only verification is stateless;
issuance is a service"*).

This is a scheduling split, **not a cheaper gate**. Gate H still has to pass in full before
anything is sold, and a failure in the first half blocks charging exactly as one in the second
would. What changes is that the storage clauses are provable years before the commercial ones
are even answerable, so they get their own run.

| Piece | What it is |
| --- | --- |
| the store | ciphertext per room, keyed by the room's public hash, `&[roomId+deviceId+authorSeq]`-deduplicated, TTL-swept. It holds the SAME AEAD envelopes a peer sends (§3.1), so it is a peer that cannot read them |
| the entitlement check | `{roomId, validUntil, tier}`, Ed25519-signed, verified statelessly against `LICENSE_VERIFY_PUBKEY`; `REVOKED_TOKENS_FILE` reloaded on SIGHUP (§15.18's one bounded exception to statelessness). Exercised with an **operator-held test keypair** — there is still no way to BUY a token |
| client — catch-up | a mailbox answers `catchup-request` exactly as a peer does, so `serveCatchup`/`CatchupCollector` are reused with no wire change |
| client — snapshot + tail | a device whose required ops predate the TTL must still restore. **A decision for implementation, not a settled fact:** (a) the client uploads its snapshot as one more ciphertext object per room (same store, room-hash keyed, TTL ≥ the ops'), and a mailbox reply is snapshot + tail exactly as a peer's reply is; or (b) the mailbox refuses and the copy says "restore from a backup, or ask for an invite". §3.3 permits both; (a) is cheap now that 7b's serving half exists |
| client — rotation | the server cannot re-encrypt, so an authorized client re-encrypts and re-uploads the backlog under the new `keyGen` (§3.3), and a rotation with a pending mailbox entry plus an offline member must end with that member able to read the new generation |
| copy | "never blobs", "not a backup", "the TTL is not full history" (§3.3) — written before any of it is sold, not after |
| the notice store (optional, same substrate) | §6.7's rotation notice is served by the OWNER'S DEVICE for 30 days, which is why `RW-D5` is open: an owner who is offline cannot warn anyone. A TTL'd signed notice on the old room hash is the same store, and 7c-A is the first slice where it is cheap. Build it here or record why not |

**Not in 7c-A:** a price, a purchase flow, token issuance as a service, key custody,
refunds/chargebacks, a support runbook, an SLA, a privacy policy. All of that is 7c-B.

**What blocks it:** a staging relay. Nothing else — relay G1–G5 are closed and green, roster
v2 landed 2026-11-30, and 7b landed 2026-12-14 (which removed the only hard client
dependency). The client half is testable in the harness through the same fake-socket seam
`sync.test.mjs` uses; the store half is `RW-H1` (`owlshelf-gate-backlog.md` §3.8).

## 2.4 7c-B — money

**Gate H proper; not locally decidable, and not startable until 7c-A passes `RW-H1`.** This
is the slice where the project starts charging for something, and it is mostly work that is
not code:

- **Issuance as a service:** payment (Stripe Payment Link / app store) → roomId binding →
  signed token. Someone must hold the Ed25519 signing key offline and back it up, bind a
  completed-payment webhook to a roomId that cannot be spoofed, and handle replay.
- **The commercial surface:** price, tier packaging (the Business profile marks the tier; any
  profile may upgrade à la carte afterwards), refunds, chargebacks, revocation without
  renewal, a lost-token recovery path, support, ToS, and the stated storage/retention/
  privacy/SLA limits.
- **Expiry is degradation, never a lock** (§3.1, settled): a lapsed room keeps reading and
  writing over peer sync; what the mailbox already accepted is still delivered to a valid
  token; nothing is destroyed.
- **`RW-H2`** is the gate run, and its last pass criterion is a written paragraph naming the
  key custody, the refund path, and the support contact. No charging before that exists.

**The line between the halves, in one sentence:** 7c-A is what makes a mailbox exist and be
verifiable; 7c-B is who is allowed to sell one.

---

## 3. Suggested sequence across sittings

| # | Work | Why this order |
| --- | --- | --- |
| 1 | Part 1, steps 1–2 (fixture + reader) | turns a wrong premise into an executed one; no data written yet |
| 2 | Part 1, steps 3–4 (mapping + promote) | carries the deployed user's data; the only migration that matters |
| 3 | Part 1, step 5 (Gate A re-read) | stops the plan describing a schema nobody has |
| 4 | 7a exporter + importer `load` — **done** | independent of roster work; makes "backup" real |
| 5 | roster v2 (§5.10) — **done 2026-11-30** | unblocks recovery devices, roles and succession |
| 6 | 7a `restore` (in-room) — **done 2026-11-30** | needed a verifiable author, i.e. step 5 |
| 7 | 7b snapshot/compaction — **done 2026-12-14** | needs the container semantics already built |
| 8 | 7c-A mailbox (store + client + verification) | needs a staging relay and 7b's snapshot serving; no payment decision required |
| 9 | 7c-B money (issuance, custody, support) | product gate, last: it sells what 7c-A proved works |

**Nothing in this file is a substitute for a run.** The suites at hand-off: client `577
checks / 0 failed`, backend `285 passed`, `tsc -p tsconfig.app.json`, `eslint src harness`,
`npm run build`. Re-run all five before and after each sitting.
