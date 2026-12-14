# Audit harness

Two executable checks:

1. **`pass5-audit.mjs` + the round-3 historicals** — reproduce the executed rows of
   the verification logs in `audit-history.md` (§7 round 4, §5 round 3).
2. **`migration-smoke.mjs`** — executes the REAL app migration modules
   (`frontend/owlshelf/src/lib/db.ts`, `migrate.ts`, bundled unchanged by the app's own
   rolldown) against real Dexie 4.4.7 + fake-indexeddb. This is Gate A's executable
   half (plan §13: a spec behavior that has not EXECUTED is unverified): fresh install,
   legacy v1 staged promote, crash-mid-staging resume, the D6.2
   write-during-migration survival test, and §6.7 profile creation.

They exist so a future audit can re-run the checks instead of rebuilding them.

## Run

```sh
cd tools/audit
npm install
npm run audit          # round-3/4 audit checks (the gate)
npm run migrate-smoke   # v1→v2 migration smoke (Gate A direction)
```

Pinned to Dexie 4.4.7 and fake-indexeddb 6.2.8, the versions the results were produced with.
Node 26.3.1 was used; nothing here needs a browser.

If `node` on your `PATH` is shadowed by a bundled runtime with a mismatched `libstdc++`, clear
the injected library path:

```sh
env -u LD_LIBRARY_PATH -u LD_PRELOAD /usr/bin/node run-all.mjs
```

## How to read the output

There are **two kinds of check**, and a `PASS` means opposite things depending on which one you
are looking at.

| Check name | Asserts | `PASS` means | `FAIL` means |
|---|---|---|---|
| `N*`, `R-*`, `P0-*`, `P2-*` | the plan's **claimed fix** | the fix holds | **a defect in the plan** |
| `NEW-*` | the **defect** the audit found | the defect reproduces | the defect is gone — update the audit |

So in `pass5-audit.mjs`, `0 failed / 27 checks` does **not** mean the plan is clean. It means every
assertion about the plan held: the fixes that were made are real, and the defects that were found
still reproduce. Read the check names, not just the count.

In the two historical files, every check asserts a claimed fix, so there a `FAIL` is always a
defect.

### Exit code

`npm run audit` exits non-zero only when a **current-plan** check fails. The two historical files
encode the previous plan and are expected to fail; they are kept as the record and do not gate.

The summary line reports both counts:

```
2 of 3 harness files reported failures — none in the current-plan harness
```

### Granularity

The harness is slightly more granular than the audit's log: the audit collapses the three
`local mint` failures into one row. Twelve `FAIL` lines in the historical pair correspond to the
nine `FAIL` rows there.

## What each file checks

### `pass5-audit.mjs` — the current plan (pass 5, 819 lines)

27 checks, 0 failed. This is the gate.

| Check | Kind | Audit ID |
|---|---|---|
| v2 schema parses, 9 stores | fix | — |
| `migrateStaging` is in the v2 schema | fix | N1 |
| `ops.where("roomId")` enumerates a room's full log | fix | N9 |
| `outbox.where("state")` enumerates | fix | R-P0-4 |
| `[roomId+table+rowId]` excludes control ops | fix | N18 |
| Hostile `MAX_COUNTER` op is absorbed, not thrown | fix | N5 |
| Local mint works 1s after the hostile op | fix | N5 |
| `NEW-1a` absorb emits a stamp beyond `MAX_SKEW` | defect | R4-P0-2 |
| `NEW-1b` a fresh device rejects the absorbing device's next stamp | defect | R4-P0-2 |
| `NEW-1c` every op the absorbing device mints is rejected by peers | defect | R4-P0-2 |
| Below-prefix op does not regress the cursor | fix | P0-5 |
| Gap then fill drains to 4 | fix | P0-5 |
| `NEW-2a` a rejected op leaves its slot unfilled | defect | R4-P0-1 |
| `NEW-2b` later ops are stranded in `pending` | defect | R4-P0-1 |
| `NEW-2c` re-delivery cannot repair the gap | defect | R4-P0-1 |
| `NEW-3a` a different `opId` at the same seq returns `dup` | defect | R4-P0-3 |
| `NEW-3b` no store can record the fork | defect | R4-P0-3 |
| `NEW-4a` one absent member blocks every ack | defect | R4-P1-1 |
| `NEW-4b` resume re-sends the whole log | defect | R4-P1-1 |
| `NEW-4c` roster removal unblocks it | defect | R4-P1-1 |
| `visible({deletedAt: 0})` is false | fix | P2-1 |
| `visible({deletedAt: null})` is true | fix | P2-1 |
| `NEW-5` `visible({})` is false — a live row that never wrote the field is hidden | defect | R4-P2-1 |
| `NEW-6a` awaiting the request resolves before the transaction commits | defect | R4-P1-6 |
| `NEW-6b` an aborted transaction still reported success | defect | R4-P1-6 |
| `NEW-7` fan-out to every presence member multiplies the transfer (9 × 10 MB = 90 MB) | defect | R4-P1-2 |
| `NEW-8` "first end marker wins" makes the disagreement check unreachable | defect | R4-P1-3 |

The harness uses `NEW-*` names internally; the audit log calls the same checks `R4-*`.

### `schema-and-reducer.mjs` — historical (round 3, 1095-line plan)

22 checks, 7 failed. Expected: this file encodes the previous plan.

| Check | Plan claim | Audit ID |
|---|---|---|
| v2 schema parses | L222-241 | — |
| `migrateStaging` store exists | L262, L264 | N1 |
| `outbox.where("state")` runs | L234, L550 | R-P0-4 |
| `ops` author-range `between()` | L232, L573 | — |
| `&[roomId+deviceId+authorSeq]` rejects a duplicate | L232 | — |
| `ops.where("roomId")` for the rebuild path | L232, L592 | N9 |
| `[roomId+table+rowId]` reaches control ops | L232 | N9 |
| `files` compound primary key | L239 | — |
| `pending` compound primary key | L238 | — |
| Outbox row carries `authorSeq` | L330-331, L553-557 | N8 |
| `visible({deletedAt:0})` is false | L483 | P2-1 |
| `resolve(keep:"row")` materializes flat | L409 | P0-6 |
| `resolve(keep:"row")` without `content` preserves the row | L310, L409 | N11 |
| Cursor below-prefix does not regress | L432 | P0-5 |
| Cursor gap-then-fill drains | L428-447 | P0-5 |
| Cursor dup re-delivery stays frozen | L428-447 | P0-5 |
| Cursor rejects a malformed `authorSeq` | L428-447 | N14 |
| `rank("evil")` is not 0 | L353 | N14 |
| `winner` Ord array round-trips | L236 | — |
| `items.where("profileId")` room read | L232 | — |

### `clock.mjs` — historical (round 3, 1095-line plan)

14 checks, 5 failed. Expected: this file encodes the previous plan.

| Check | Plan claim | Audit ID |
|---|---|---|
| `hlcNow` throws instead of wrapping | L280 | P0-3 |
| `hlcReceive` equal-ts counter 900 → 901 | L284-295 | P0-3 |
| `hlcReceive` equal-ts, local counter higher | L284-295 | P0-3 |
| `hlcReceive` remote ts in past, local wall dominates | L284-295 | P0-3 |
| `hlcReceive` remote ts in future within skew | L284-295 | P0-3 |
| `hlcReceive` far-future rejected | L286 | P0-3 |
| `hlcReceive` fractional ts rejected | L285 | P0-3 |
| `hlcReceive` counter at MAX stays within `MAX_COUNTER` | L273, L294 | N5 |
| A hostile op does not block local mints for 24h | L274, L294 | N5 |
| Counter-only overflow is a 1 ms stall, not a lockout | L276-282 | — |

## Scope

The audit checks cover the schema, the reducer's materialization, the cursor, and the
HLC — the parts that can be executed without a browser or a relay. The migration
smoke additionally covers the v1→v2 migration task end to end: staged promote,
idempotent crash resume, baseline ops, the D6 delete predicate, and §6.7 profile
creation (room mint + profile row in one transaction).

Neither covers:

- Worker, relay, or browser runtime behaviour (Gates A–H).
- Cloudflare numeric claims.
- The frontend build. The frontend has no `test` script.

Those remain unverified, as recorded in §11 of `audit-history.md`.

## What the migration smoke checks

Every check executes the real application modules, re-bundled per scenario (the app
modules hold module-level singletons — `db`, the migration promise, the fault hooks
— so scenario isolation means a fresh module graph). 123 checks, 0 failed.

| Scenario | Asserts |
|---|---|
| fresh install | nothing to migrate; `meta.migrate` reaches `promoted`; stores empty; all 11 v2 stores exist; `deviceId` minted; `chunkSize` recorded honestly |
| legacy v1 migration | each row exactly once; no legacy id survives; 6 idmap rows (`idmap:<oldId>` → newId); `stagedCounts` complete; 2 rooms with `profile.id === roomId`, 43-char `roomKey`, per-room clock; location/item refs remapped; `Item.profileId` backfilled; data URL → `files` row + `idb://` reference; https kept; 6 baseline ops with contiguous `authorSeq` 1..3 per room; 6 outbox entries carrying `deviceId`+`authorSeq`; `nextAuthorSeq` advanced past the baseline; staging cleared; rows carry `winner` + explicit `deletedAt: null`; op payloads strip sync columns |
| crash + resume | injected fault interrupts staging; live stores pristine after the crash; a row written during staging survives promote (D6.2); resume is idempotent (3 idmap rows, 3 baseline ops, no double-mint, no loss); `authorSeq` contiguous across the interruption; staging cleared |
| create profile | §6.7 create mints a complete room in the same transaction as the profile row: `profile.id === roomId`, 8-char deviceId prefix, 43-char `roomKey`, `keyGen: 1`, owner-only roster, `nextAuthorSeq: 1`, per-room clock, `migration: "promoted"`; profile row carries `deletedAt: null`; two creates never collide |
| legacy record (promoted) | a v2 DB left by an earlier build of this branch (old store set, `status`/`cursor` record) opens; create works; the record is normalized to `phase: "promoted"` and the old `status` field is dropped; existing rows survive |
| legacy record (staging) | an interrupted earlier build resumes: the staged profile keeps its minted id, the legacy single-object `idmap` keeps the location/item ids, staging clears, 3 baseline ops are minted, the record reaches `promoted` |

## Note on the plan's line numbers

The `L###` references in the two historical tables are to the **1095-line** plan snapshot audited
in round 3. `pass5-audit.mjs` encodes the **819-line** pass-5 plan and does not cite line numbers.

If the plan is edited, the line numbers shift; the check names and audit IDs are the stable
references.
