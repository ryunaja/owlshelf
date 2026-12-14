// Migration smoke — executes the REAL app modules (lib/db.ts, lib/migrate.ts,
// bundled unchanged by the app's own rolldown) against real Dexie 4.4.7 under
// fake-indexeddb 6.2.8.
//
// This is Gate A's executable half (plan §13: a spec behavior that has not
// EXECUTED is unverified):
//   1. fresh install             → nothing to migrate, status clean
//   2. legacy v1 install         → staged promote: each row exactly once,
//                                   profile.id === roomId, ids remapped,
//                                   refs remapped, profileId backfilled,
//                                   data: URL → files + idb:// reference,
//                                   https kept, baseline ops contiguous
//                                   from nextAuthorSeq, outbox entries
//                                   carry deviceId+authorSeq
//   3. crash + resume            → re-run is idempotent; rows staged before
//                                   the crash keep their minted ids; a row
//                                   minted after staging began survives
//                                   promote (D6.1: the delete set is the
//                                   idmap's keys, never clear()); the
//                                   originals are byte-identical after the
//                                   abort and nothing was minted or queued
//                                   (the quota-abort clause — same path)
//   4. create profile            → §6.7 create mints a COMPLETE room
//                                   (profile.id === roomId, roomKey,
//                                   owner roster, authorSeq 1) in the same
//                                   transaction as the profile row
//   5. legacy meta.migrate       → an earlier build's `status`/`cursor`
//                                   record is normalized, not crashed on
//   6. legacy staging + idmap    → a resume keeps every id the earlier build
//                                   already minted
//   7. unmodified demo rows      → §6.1 rule 10: removed, not migrated. No
//                                   staged copy, NO baseline op, nothing
//                                   synced, no room minted; the idmap holds
//                                   the SEED_REMOVED sentinel per legacy id
//   8. a modified demo row       → flips into the kept class WITH its
//                                   location and profile, so the edit is
//                                   never orphaned; unmodified siblings are
//                                   still removed
//   9. identical legacy ids      → two installs remap the same v1 ids to
//                                   different, device-prefixed ids
//  10. fresh peer                → replays the baseline ops through the real
//                                   reducer and reconstructs the entire
//                                   pre-migration state row for row
//
// Each scenario gets its own esbuild bundle: the app modules hold
// module-level singletons (db, migrationReady, test hooks), so isolation
// means a fresh module graph, not a re-import.
//
// Run: npm run migrate-smoke   (from tools/audit)

import "fake-indexeddb/auto";
import Dexie from "dexie";
import { mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = "/tmp/owlshelf-migration-smoke";
const rolldownBin = resolve(here, "../../frontend/owlshelf/node_modules/.bin/rolldown");
const frontendRoot = resolve(here, "../../frontend/owlshelf");

function bundle(scenario) {
  const out = `${OUT_ROOT}/${scenario}`;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  execFileSync(rolldownBin, [
    "src/lib/db.ts",
    "src/lib/migrate.ts",
    "src/lib/reduce.ts",
    // §6.7's create lives here now: a room is only pairable once its signed
    // roster anchor exists, and that needs the control plane.
    "src/lib/rooms.ts",
    // The REAL seed, so "unmodified demo row" is decided against the same
    // data the app ships rather than a copy that can drift from it.
    "src/data/mockItems.ts",
    `--dir=${out}`,
    "--format=esm",
    "--platform=neutral",
    "--transform.define=import.meta.env.DEV:false",
  ], { stdio: "inherit", cwd: frontendRoot });
  return out;
}

async function loadApp(out) {
  const dbMod = await import(`${out}/db.js`);
  const migrateMod = await import(`${out}/migrate.js`);
  const reduceMod = await import(`${out}/reduce.js`);
  const roomsMod = await import(`${out}/rooms.js`);
  const mockMod = await import(`${out}/mockItems.js`);
  return {
    db: dbMod.db,
    ensureOpen: dbMod.ensureOpen,
    getDeviceId: dbMod.getDeviceId,
    createRoom: roomsMod.createRoom,
    runMigration: migrateMod.runMigration,
    hooks: migrateMod._migrationTestHooks,
    SEED_REMOVED: migrateMod.SEED_REMOVED,
    admitRemoteOp: reduceMod.admitRemoteOp,
    mockProfiles: mockMod.mockProfiles,
    mockLocations: mockMod.mockLocations,
    mockItems: mockMod.mockItems,
  };
}

// assertion helpers -----------------------------------------------------------

let failures = 0;
function ok(cond, label) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}`);
  }
}
function eq(a, b, label) {
  ok(Object.is(a, b), `${label} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}
function section(name) {
  console.log(`\n# ${name}`);
}

// raw v1 seeder — how the pre-Dexie bundle created the legacy db --------------

function seedLegacyV1({ profiles, locations, items }) {
  return new Promise((res, rej) => {
    const req = indexedDB.open("owlshelf-db", 1);
    req.onupgradeneeded = () => {
      const idb = req.result;
      idb.createObjectStore("profiles", { keyPath: "id" });
      const locStore = idb.createObjectStore("locations", { keyPath: "id" });
      locStore.createIndex("profileId", "profileId", { unique: false });
      const itemStore = idb.createObjectStore("items", { keyPath: "id" });
      itemStore.createIndex("locationId", "locationId", { unique: false });
    };
    req.onsuccess = () => {
      const idb = req.result;
      const tx = idb.transaction(["profiles", "locations", "items"], "readwrite");
      for (const p of profiles) tx.objectStore("profiles").put(p);
      for (const l of locations) tx.objectStore("locations").put(l);
      for (const i of items) tx.objectStore("items").put(i);
      tx.oncomplete = () => { idb.close(); res(); };
      tx.onerror = () => rej(tx.error);
    };
    req.onerror = () => rej(req.error);
  });
}

const DATA_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// The v2 store set as an EARLIER build of this branch declared it (no
// `snapshots`). Dexie extends a same-version schema in place, so a browser
// that ran that build still opens — but its `meta.migrate` record is the
// old `status`/`cursor` shape, which the current task must normalize.
const OLD_V2_STORES = {
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId, profileId",
  ops: "opId, &[roomId+deviceId+authorSeq], [roomId+table+rowId], roomId",
  outbox: "opId, state, [roomId+state]",
  pending: "[roomId+deviceId+authorSeq]",
  quarantine: "[roomId+deviceId+authorSeq]",
  migrateStaging: "id, table",
  files: "[roomId+hash]",
  meta: "key",
};

/** Recreate the database an earlier build of this branch left behind. */
async function seedOldV2Build(rows) {
  const old = new Dexie("owlshelf-db");
  old.version(1).stores({ profiles: "id", locations: "id, profileId", items: "id, locationId" });
  old.version(2).stores(OLD_V2_STORES);
  await old.open();
  for (const [table, values] of Object.entries(rows)) {
    for (const value of values) await old.table(table).put(value);
  }
  old.close();
}

// ─── 1. fresh install ───────────────────────────────────────────────────────

section("fresh install (no legacy data)");
let app = await loadApp(bundle("s1"));
{
  await app.ensureOpen();
  const progress = await app.db.meta.get("migrate");
  eq(progress.phase, "promoted", "progress phase promoted (fresh install)");
  eq((await app.db.profiles.count()) + (await app.db.locations.count()) + (await app.db.items.count()), 0, "stores empty");
  eq(await app.db.migrateStaging.count(), 0, "no staged rows");
  const deviceId = await app.getDeviceId();
  ok(typeof deviceId === "string" && deviceId.length > 10, "deviceId minted in meta");
  const stores = app.db.tables.map((t) => t.name);
  for (const s of ["ops", "outbox", "pending", "quarantine", "snapshots", "migrateStaging", "files", "meta"]) {
    ok(stores.includes(s), `v2 store ${s} exists`);
  }
  eq(progress.chunkSize, 1, "§15.6 chunkSize recorded honestly");
}

// ─── 2. legacy v1 migration ─────────────────────────────────────────────────

section("legacy v1 migration");
await app.db.delete(); // wipe the scenario-1 install (raw shell recreated below)
app = await loadApp(bundle("s2"));
{
  await seedLegacyV1({
    profiles: [
      { id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" },
      { id: "p2", name: "Business", type: "business", avatarEmoji: "📦" },
    ],
    locations: [
      { id: "loc-shelf", profileId: "p1", name: "Shelf", icon: "📚", description: "", itemCount: 1 },
      { id: "loc-storage", profileId: "p2", name: "Storage", icon: "📦", description: "", itemCount: 1 },
    ],
    items: [
      {
        id: "item-book",
        locationId: "loc-shelf",
        name: "Field Notes",
        subtitle: "",
        description: "a data-url cover",
        stock: 1,
        tags: [],
        category: "books",
        itemType: "book",
        condition: 4,
        imageUrl: DATA_PNG,
      },
      {
        id: "item-cable",
        locationId: "loc-storage",
        name: "USB cable",
        subtitle: "",
        description: "an https cover",
        stock: 2,
        tags: [],
        category: "electronics",
        itemType: "electronics",
        condition: 3,
        imageUrl: "https://example.com/cable.jpg",
      },
    ],
  });

  await app.ensureOpen();

  eq(await app.db.profiles.count(), 2, "2 profiles live");
  eq(await app.db.locations.count(), 2, "2 locations live");
  eq(await app.db.items.count(), 2, "2 items live — each row exactly once");
  const progress = await app.db.meta.get("migrate");
  eq(progress.phase, "promoted", "progress promoted");

  const profiles = await app.db.profiles.toArray();
  const locations = await app.db.locations.toArray();
  const items = await app.db.items.toArray();
  const newIds = new Set([...profiles, ...locations, ...items].map((r) => r.id));
  const legacyIds = ["p1", "p2", "loc-shelf", "loc-storage", "item-book", "item-cable"];
  ok(legacyIds.every((id) => !newIds.has(id)), "no legacy id survived");
  eq(newIds.size, 6, "all new ids distinct (collision-safe remap)");

  // §15.6/§15.8: idmap is ONE meta row per mapping, `idmap:<oldId>` → newId
  const idmapRows = await app.db.meta.where("key").startsWith("idmap:").toArray();
  eq(idmapRows.length, 6, "6 idmap rows (one per mapping)");
  for (const row of idmapRows) {
    ok(newIds.has(row.value), `idmap:${row.key.slice(6)} resolves to a live new id`);
  }
  ok(idmapRows.every((r) => legacyIds.includes(r.key.slice("idmap:".length))), "idmap rows keyed by legacy ids");
  eq(progress.stagedCounts.profiles + progress.stagedCounts.locations + progress.stagedCounts.items, 6, "§15.6 stagedCounts complete");

  const rooms = await app.db.meta.where("key").startsWith("room:").toArray();
  eq(rooms.length, 2, "2 rooms minted");
  const seqsByRoom = new Map();
  for (const room of rooms) {
    const profile = profiles.find((p) => p.id === room.roomId);
    ok(!!profile, `room ${room.roomId.slice(0, 8)} keys a live profile (profile.id === roomId)`);
    eq(room.migration, "promoted", "room marked promoted");
    eq(typeof room.roomKey, "string", "room carries a key");
    eq(room.roomKey.length, 43, "roomKey is 43-char base64url (32 bytes / 256-bit)");
    ok(typeof room.clock.ts === "number", "room carries a per-room clock (§15.8)");
  }

  for (const loc of locations) {
    ok(profiles.some((p) => p.id === loc.profileId), `location "${loc.name}".profileId is its room`);
  }
  for (const it of items) {
    ok(locations.some((l) => l.id === it.locationId), `item "${it.name}".locationId remapped`);
    ok(typeof it.profileId === "string" && it.profileId.length > 10, `item "${it.name}".profileId backfilled`);
  }

  const book = items.find((i) => i.name === "Field Notes");
  const cable = items.find((i) => i.name === "USB cable");
  ok(book.imageUrl.startsWith("idb://"), "data-URL item now references idb://");
  const hash = book.imageUrl.slice("idb://".length);
  const fileRow = await app.db.files.get([book.profileId, hash]);
  ok(!!fileRow, "files row keyed [roomId+hash] exists");
  eq(fileRow.contentType, "image/png", "file contentType preserved");
  eq(cable.imageUrl, "https://example.com/cable.jpg", "https URL kept (explicit keep policy)");

  const ops = await app.db.ops.toArray();
  eq(ops.length, 6, "6 baseline ops (one per migrated row)");
  const deviceId = await app.getDeviceId();
  const opSeqsByRoom = new Map();
  for (const op of ops) {
    ok(op.deviceId === deviceId, "op authored by this device");
    ok(op.type === "put" && ["profiles", "locations", "items"].includes(op.table), "op is a row put");
    eq(op.hlcCounter, 0, "op counter 0");
    const arr = opSeqsByRoom.get(op.roomId) ?? [];
    arr.push(op.authorSeq);
    opSeqsByRoom.set(op.roomId, arr);
  }
  // NOTE: ops.toArray() is in opId (random UUID) order — allocation order is
  // the staged order, so contiguity is asserted on the sorted set, not the
  // iteration order.
  for (const [roomId, seqs] of opSeqsByRoom) {
    eq(seqs.slice().sort((a, b) => a - b).join(","), "1,2,3", `room ${roomId.slice(0, 8)} authorSeq contiguous 1..3`);
  }

  const outbox = await app.db.outbox.toArray();
  eq(outbox.length, 6, "6 outbox entries");
  ok(outbox.every((e) => typeof e.authorSeq === "number" && e.authorSeq >= 1), "outbox carries deviceId+authorSeq (N8)");
  eq(new Set(outbox.map((e) => e.opId)).size, 6, "outbox opIds distinct");

  for (const room of rooms) {
    eq(room.nextAuthorSeq, (opSeqsByRoom.get(room.roomId)?.length ?? 0) + 1, `room nextAuthorSeq advanced past baseline (D6.3)`);
  }

  eq(await app.db.migrateStaging.count(), 0, "staging cleared after promote");
  ok(profiles.every((p) => p.deletedAt === null && typeof p.winner === "string"), "rows carry winner + explicit deletedAt: null");
  ok(ops.every((op) => op.payload.winner === undefined && op.payload.deletedAt === undefined), "op payloads strip sync columns");
  ok(book.winner.startsWith(book ? String(ops.find((o) => o.rowId === book.id).hlcTs) : "x"), "row winner carries its op's hlc stamp");
}

// ─── 3. crash + resume, with a write during migration ────────────────────────

section("crash mid-staging + resume (idempotent) + D6.2 write surviveance");
await app.db.delete();
app = await loadApp(bundle("s3"));
{
  await seedLegacyV1({
    profiles: [{ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }],
    locations: [{ id: "loc-shelf", profileId: "p1", name: "Shelf", icon: "📚", description: "", itemCount: 1 }],
    items: [{ id: "item-book", locationId: "loc-shelf", name: "Field Notes", subtitle: "", description: "", stock: 1, tags: [], category: "books", itemType: "book", condition: 4 }],
  });

  app.hooks.failAfterStagedRows = 1;
  let crashed = false;
  try {
    await app.ensureOpen();
  } catch (e) {
    crashed = String(e).includes("fault injection");
  }
  ok(crashed, "injected fault interrupted stageAll");
  app.hooks.failAfterStagedRows = 0;

  // "Quota aborts keep originals recoverable" is the same code path: a throw
  // inside the staging transaction. Assert the original is BYTE-identical, not
  // merely present — a partial rewrite that left the row there would pass a
  // presence check and lose the user's data.
  const pristine = await app.db.profiles.toArray();
  eq(pristine.length, 1, "one original profile after the abort");
  eq(
    JSON.stringify(pristine[0]),
    JSON.stringify({ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }),
    "the original profile is unchanged, not partially rewritten",
  );
  eq(await app.db.ops.count(), 0, "no baseline op minted by an aborted run");
  eq(await app.db.outbox.count(), 0, "nothing queued by an aborted run");

  // A row minted AFTER staging began: not in the idmap, must survive promote.
  await app.db.items.put({
    id: "item-written-during-migration",
    locationId: "loc-written",
    name: "During",
    subtitle: "",
    description: "",
    stock: 1,
    tags: [],
    category: "x",
    itemType: "other",
    condition: 3,
  });

  await app.ensureOpen(); // same app instance: failed promise reset, resume path

  eq(await app.db.profiles.count(), 1, "1 profile live post-resume");
  const items = await app.db.items.toArray();
  eq(items.length, 2, "2 items live post-resume (remapped legacy + during-migration)");
  ok(items.some((i) => i.id === "item-written-during-migration"), "D6.2: row written during staging SURVIVED promote");
  ok(items.some((i) => i.name === "Field Notes" && i.id !== "item-book"), "legacy item restored under its remapped id");
  const profiles = await app.db.profiles.toArray();
  ok(profiles[0].id !== "p1", "legacy profile remapped");
  const roomId = profiles[0].id;
  const progress = await app.db.meta.get("migrate");
  eq(progress.phase, "promoted", "progress promoted after resume");
  // Exactly one idmap row per remapped row — the pre-crash profile mapping
  // was neither re-minted (no duplicate row) nor lost.
  const idmapRows = await app.db.meta.where("key").startsWith("idmap:").toArray();
  eq(idmapRows.length, 3, "3 idmap rows after resume (no double-mint, no loss)");

  // Rows staged BEFORE the crash keep their minted ids — the profile staged
  // in the crashed run is the room owner here; total baseline ops = 3
  // (profile + location + item, across both runs).
  const ops = await app.db.ops.toArray();
  eq(ops.length, 3, "baseline ops for all 3 remapped rows (no double-mint, no loss)");
  const seqs = ops.filter((o) => o.roomId === roomId).map((o) => o.authorSeq).sort((a, b) => a - b);
  eq(seqs.join(","), "1,2,3", "authorSeq contiguous 1..3 across the interruption");
  eq(await app.db.migrateStaging.count(), 0, "staging cleared after promote");
}

// ─── 4. create profile mints a complete room (§6.7 create) ──────────────────

section("create profile mints a complete room (§6.7 create)");
await app.db.delete();
app = await loadApp(bundle("s4"));
{
  await app.ensureOpen();
  const deviceId = await app.getDeviceId();
  const deviceId8 = deviceId.replace(/-/g, "").slice(0, 8);

  const created = await app.createRoom(
    { relayUrl: null, name: "Workshop", type: "business", avatarEmoji: "🔧" },
    { db: app.db, getDeviceId: app.getDeviceId },
  );
  const profile = created.profile;
  ok(profile.id.startsWith(`${deviceId8}-`), "roomId carries the 8-char deviceId prefix");
  ok(profile.id.length > deviceId8.length + 1, "roomId carries a nanoid suffix");

  const room = await app.db.meta.get(`room:${profile.id}`);
  ok(!!room, "room meta written with the profile");
  eq(room.roomId, profile.id, "profile.id === roomId");
  eq(room.profileId, profile.id, "room.profileId === roomId");
  eq(room.roomKey.length, 43, "roomKey is 43-char base64url (256-bit)");
  eq(room.keyGen, 1, "keyGen starts at 1");
  eq(room.nextAuthorSeq, 1, "authorSeq starts at 1");
  eq(room.migration, "promoted", "a created room is not a migration");
  eq(room.roster.length, 1, "owner-only roster");
  eq(room.roster[0].deviceId, deviceId, "owner is this device");
  eq(room.roster[0].role, "owner", "owner role");
  ok(typeof room.clock.ts === "number" && typeof room.clock.counter === "number", "per-room clock present (§15.8)");

  // The trust anchor: a room without one cannot be shared at all, which is
  // exactly what the old `db.createProfile` produced (code-vs-plan §5.6).
  ok(typeof room.ownerPub === "string" && room.ownerPub.length === 43, "the owner key is pinned (43-char base64url)");
  eq(room.rosterAnchor?.epoch, 1, "the epoch-1 anchor is signed and stored");
  eq(room.rosterAnchor?.members.length, 1, "the anchor names the owner only");
  eq(room.rosterEpoch, 1, "rosterEpoch starts at 1");
  eq(room.rosterChain?.length, 1, "the chain starts with the anchor");
  ok(!!(await app.db.meta.get("deviceKeys")), "the device keypair exists to sign epochs with");

  const row = await app.db.profiles.get(profile.id);
  eq(row.deletedAt, null, "profile row carries explicit deletedAt: null");
  eq(row.name, "Workshop", "profile row carries the input");
  eq(await app.db.profiles.count(), 1, "exactly one profile row");

  const second = await app.createRoom(
    { relayUrl: null, name: "Second", type: "personal", avatarEmoji: "🦉" },
    { db: app.db, getDeviceId: app.getDeviceId },
  );
  ok(second.profile.id !== profile.id, "a second create mints a distinct roomId");
  eq(await app.db.meta.where("key").startsWith("room:").count(), 2, "two rooms, one per profile");
  eq(await app.db.profiles.count(), 2, "two profile rows");
}

// ─── 5. legacy meta.migrate record (promoted) ───────────────────────────────

section("legacy meta.migrate record (promoted) is normalized, not crashed on");
await app.db.delete();
app = await loadApp(bundle("s5"));
{
  await seedOldV2Build({
    profiles: [{ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }],
    meta: [
      {
        key: "migrate",
        status: "promoted",
        cursor: {},
        legacyCounts: { profiles: 1, locations: 1, items: 1 },
        inventoryDB: null,
        orphans: 0,
        startedAt: 1,
        promotedAt: 2,
      },
    ],
  });

  // The worker's `create-profile` does `ensureOpen()` first, and that open is
  // what normalizes a legacy `migrate` record. Calling `createRoom` directly
  // here skips it, so the open is explicit — the same order the worker uses.
  await app.ensureOpen();
  const created = await app.createRoom(
    { relayUrl: null, name: "After upgrade", type: "personal", avatarEmoji: "🦉" },
    { db: app.db, getDeviceId: app.getDeviceId },
  );
  ok(!!created.profile.id, "create works on a DB carrying the old record");
  const progress = await app.db.meta.get("migrate");
  eq(progress.phase, "promoted", "legacy record normalized to phase");
  eq(progress.status, undefined, "legacy status field dropped");
  eq(await app.db.profiles.count(), 2, "existing profile preserved");
}

// ─── 6. legacy meta.migrate record (staging) + legacy idmap ─────────────────

section("legacy meta.migrate record (staging) resumes with the legacy idmap");
await app.db.delete();
app = await loadApp(bundle("s6"));
{
  await seedOldV2Build({
    profiles: [{ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }],
    locations: [{ id: "loc-shelf", profileId: "p1", name: "Shelf", icon: "📚", description: "", itemCount: 1 }],
    items: [{ id: "item-book", locationId: "loc-shelf", name: "Field Notes", subtitle: "", description: "", stock: 1, tags: [], category: "books", itemType: "book", condition: 4 }],
    meta: [
      {
        key: "migrate",
        status: "staging",
        cursor: {},
        legacyCounts: { profiles: 1, locations: 1, items: 1 },
        inventoryDB: null,
        orphans: 0,
        startedAt: 1,
      },
      // the earlier build's single-object idmap
      { key: "idmap", p1: "room-legacy", "loc-shelf": "loc-legacy", "item-book": "item-legacy" },
      {
        key: "room:room-legacy",
        roomId: "room-legacy",
        profileId: "room-legacy",
        relayUrl: null,
        keyGen: 1,
        roomKey: "x".repeat(43),
        roster: [],
        cursorIn: {},
        nextAuthorSeq: 1,
        clock: { ts: 0, counter: 0 },
        migration: "running",
        createdAt: 1,
      },
    ],
    migrateStaging: [
      {
        id: "room-legacy",
        table: "profiles",
        legacyId: "p1",
        roomId: "room-legacy",
        content: { id: "room-legacy", name: "Personal", type: "personal", avatarEmoji: "🦉" },
      },
    ],
  });

  await app.ensureOpen();

  const profiles = await app.db.profiles.toArray();
  eq(profiles.length, 1, "one profile after resume");
  eq(profiles[0].id, "room-legacy", "staged profile kept its minted id");
  const locations = await app.db.locations.toArray();
  eq(locations.length, 1, "one location after resume");
  eq(locations[0].id, "loc-legacy", "legacy idmap kept the location's minted id");
  const items = await app.db.items.toArray();
  eq(items.length, 1, "one item after resume");
  eq(items[0].id, "item-legacy", "legacy idmap kept the item's minted id");
  eq(await app.db.migrateStaging.count(), 0, "staging cleared");
  eq((await app.db.ops.toArray()).length, 3, "3 baseline ops");
  const progress = await app.db.meta.get("migrate");
  eq(progress.phase, "promoted", "legacy record normalized and promoted");
}

// ─── 7. unmodified demo rows are REMOVED, not migrated (§6.1 rule 10) ───────

section("unmodified demo rows are removed, not migrated (§6.1 rule 10)");
await app.db.delete();
app = await loadApp(bundle("s7"));
{
  // The real seed, exactly as a dev build writes it.
  await seedLegacyV1({
    profiles: app.mockProfiles,
    locations: app.mockLocations,
    items: app.mockItems,
  });
  const seedIds = [
    ...app.mockProfiles.map((p) => p.id),
    ...app.mockLocations.map((l) => l.id),
    ...app.mockItems.map((i) => i.id),
  ];

  await app.ensureOpen();

  eq(await app.db.profiles.count(), 0, "no seed profile promoted");
  eq(await app.db.locations.count(), 0, "no seed location promoted");
  eq(await app.db.items.count(), 0, "no seed item promoted");
  eq(await app.db.meta.where("key").startsWith("room:").count(), 0, "no room minted for a removed profile");
  eq((await app.db.ops.toArray()).length, 0, "NO baseline op for a removed row");
  eq(await app.db.outbox.count(), 0, "nothing queued for sync");
  eq(await app.db.migrateStaging.count(), 0, "nothing staged");

  const idmapRows = await app.db.meta.where("key").startsWith("idmap:").toArray();
  eq(idmapRows.length, seedIds.length, "one idmap row per seed row");
  ok(
    idmapRows.every((r) => r.value === app.SEED_REMOVED),
    "every seed idmap value is the SEED_REMOVED sentinel",
  );
  ok(
    seedIds.every((id) => idmapRows.some((r) => r.key === `idmap:${id}`)),
    "the sentinel is keyed by the legacy seed id",
  );
  eq(await app.db.meta.get("seedRemoved"), undefined, "the removal record is cleaned up after promote");
  eq((await app.db.meta.get("migrate")).phase, "promoted", "progress promoted");
}

// ─── 8. a modified demo row flips into the kept class, with its context ─────

section("a modified demo row survives with its location and profile");
await app.db.delete();
app = await loadApp(bundle("s8"));
{
  // One edit: p1's name. Everything else is untouched seed data.
  const edited = app.mockItems.map((i) => (i.id === "p1" ? { ...i, name: "Dune (annotated)" } : i));
  await seedLegacyV1({
    profiles: app.mockProfiles,
    locations: app.mockLocations,
    items: edited,
  });

  await app.ensureOpen();

  const profiles = await app.db.profiles.toArray();
  const locations = await app.db.locations.toArray();
  const items = await app.db.items.toArray();

  eq(profiles.length, 1, "only the edited item's profile survives");
  eq(locations.length, 1, "only the edited item's location survives");
  eq(items.length, 1, "only the edited item survives");
  eq(items[0].name, "Dune (annotated)", "the edit is preserved");
  ok(items[0].id !== "p1", "the kept row is remapped, not left on its legacy id");
  eq(locations[0].id, items[0].locationId, "the kept item still points at its kept location");
  eq(profiles[0].id, locations[0].profileId, "the kept location still points at its kept profile");
  eq(profiles[0].id, items[0].profileId, "the kept item's profileId is its room");

  eq((await app.db.ops.toArray()).length, 3, "3 baseline ops: profile + location + item");
  eq(await app.db.outbox.count(), 3, "3 outbox entries — the kept rows sync, the removed ones do not");

  const idmapRows = await app.db.meta.where("key").startsWith("idmap:").toArray();
  const removed = idmapRows.filter((r) => r.value === app.SEED_REMOVED).map((r) => r.key.slice(6));
  ok(removed.includes("p2"), "an unmodified sibling item is removed");
  ok(removed.includes("loc-ebook"), "a location whose items are all removed is removed");
  ok(removed.includes("profile-business"), "a profile whose locations are all removed is removed");
  ok(!removed.includes("p1"), "the edited item is not removed");
  ok(!removed.includes("loc-home-shelf"), "its location is not removed");
  ok(!removed.includes("profile-personal"), "its profile is not removed");
}

// ─── 9. identical legacy ids on two devices do not collide ─────────────────

section("identical legacy ids on two devices do not collide");
let firstDeviceIds;
{
  await app.db.delete();
  app = await loadApp(bundle("s9a"));
  await seedLegacyV1({
    profiles: [{ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }],
    locations: [{ id: "loc-shelf", profileId: "p1", name: "Shelf", icon: "📚", description: "" }],
    items: [{ id: "item-book", locationId: "loc-shelf", name: "Field Notes", subtitle: "", description: "", stock: 1, tags: [], category: "books", itemType: "book", condition: 4 }],
  });
  await app.ensureOpen();
  firstDeviceIds = {
    deviceId: await app.getDeviceId(),
    profile: (await app.db.profiles.toArray())[0].id,
    location: (await app.db.locations.toArray())[0].id,
    item: (await app.db.items.toArray())[0].id,
  };
}
{
  await app.db.delete();
  app = await loadApp(bundle("s9b"));
  await seedLegacyV1({
    profiles: [{ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }],
    locations: [{ id: "loc-shelf", profileId: "p1", name: "Shelf", icon: "📚", description: "" }],
    items: [{ id: "item-book", locationId: "loc-shelf", name: "Field Notes", subtitle: "", description: "", stock: 1, tags: [], category: "books", itemType: "book", condition: 4 }],
  });
  await app.ensureOpen();
  const second = {
    deviceId: await app.getDeviceId(),
    profile: (await app.db.profiles.toArray())[0].id,
    location: (await app.db.locations.toArray())[0].id,
    item: (await app.db.items.toArray())[0].id,
  };

  ok(second.deviceId !== firstDeviceIds.deviceId, "the two installs have different deviceIds");
  ok(second.profile !== firstDeviceIds.profile, "the same legacy profile id remaps differently per device");
  ok(second.location !== firstDeviceIds.location, "the same legacy location id remaps differently per device");
  ok(second.item !== firstDeviceIds.item, "the same legacy item id remaps differently per device");
  ok(second.location.startsWith(second.deviceId.replace(/-/g, "").slice(0, 8)), "the remapped id carries the device prefix");
}

// ─── 10. a fresh peer restores the pre-migration state from the baseline ops ─

section("a fresh peer restores the pre-migration state from the baseline ops");
await app.db.delete();
app = await loadApp(bundle("s10"));
{
  await seedLegacyV1({
    profiles: [{ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" }],
    locations: [{ id: "loc-shelf", profileId: "p1", name: "Shelf", icon: "📚", description: "" }],
    items: [
      { id: "item-book", locationId: "loc-shelf", name: "Field Notes", subtitle: "", description: "", stock: 1, tags: [], category: "books", itemType: "book", condition: 4 },
      { id: "item-cable", locationId: "loc-shelf", name: "USB cable", subtitle: "", description: "", stock: 2, tags: [], category: "electronics", itemType: "electronics", condition: 3 },
    ],
  });
  await app.ensureOpen();

  const source = {
    profiles: await app.db.profiles.toArray(),
    locations: await app.db.locations.toArray(),
    items: await app.db.items.toArray(),
    ops: await app.db.ops.toArray(),
    rooms: await app.db.meta.where("key").startsWith("room:").toArray(),
  };
  eq(source.ops.length, 4, "4 baseline ops (1 profile + 1 location + 2 items)");

  // A FRESH peer: same room (pairing would have given it the key), no rows.
  const peer = await loadApp(bundle("s10peer"));
  await peer.db.delete();
  await peer.db.open();
  for (const room of source.rooms) await peer.db.meta.put(room);
  eq(await peer.db.items.count(), 0, "the peer starts empty");

  for (const op of source.ops) {
    const outcome = await peer.admitRemoteOp(peer.db, op);
    eq(outcome.status, "adopted", `peer adopted op ${op.table}/${op.authorSeq}`);
  }

  const peerProfiles = await peer.db.profiles.toArray();
  const peerLocations = await peer.db.locations.toArray();
  const peerItems = await peer.db.items.toArray();
  eq(peerProfiles.length, 1, "peer restored the profile");
  eq(peerLocations.length, 1, "peer restored the location");
  eq(peerItems.length, 2, "peer restored both items");

  // Key order is not part of the data: the reducer writes payload fields flat
  // in payload order, the source row keeps its original order. Compare
  // canonically, or this asserts on object construction rather than content.
  const canonical = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  };
  const strip = (rows) =>
    rows
      .map((r) => {
        const { winner, deletedAt, ...rest } = r;
        return canonical(rest);
      })
      .sort();
  eq(strip(peerProfiles).join("|"), strip(source.profiles).join("|"), "profile rows match the source exactly");
  eq(strip(peerLocations).join("|"), strip(source.locations).join("|"), "location rows match the source exactly");
  eq(strip(peerItems).join("|"), strip(source.items).join("|"), "item rows match the source exactly");
  await peer.db.delete();
}

// ─── summary ───────────────────────────────────────────────────────────────

console.log("");
if (failures === 0) {
  console.log("migration smoke: all checks passed");
  process.exit(0);
} else {
  console.log(`migration smoke: ${failures} FAILED`);
  process.exit(1);
}
