// Reproduces the schema, reducer, and cursor rows of the round-3 verification log
// in audit-history.md (§5, this folder).
//
// A FAIL line is a defect in the plan, not a bug in this harness. When the plan is
// fixed, the corresponding line should pass. See README.md.

import "fake-indexeddb/auto";
import Dexie from "dexie";

const results = [];
const rec = (name, ok, detail) => results.push({ name, ok, detail });

// ---- v1 exactly as the plan declares it (plan L216-220) ----
const db = new Dexie("owlshelf-audit-schema");
db.version(1).stores({
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId",
});

// ---- v2 exactly as the plan declares it (plan L222-241) ----
db.version(2).stores({
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId, profileId",
  ops: "opId, &[roomId+deviceId+authorSeq], [roomId+table+rowId]",
  outbox: "opId, state, [roomId+state]",
  pending: "[roomId+deviceId+authorSeq]",
  files: "&[roomId+hash]",
  meta: "key",
});

await db.open();
rec("v2 schema parses", true, "opened at version " + db.verno);

// N1 — the staging store the migration depends on.
rec(
  "migrateStaging store exists (N1)",
  db.tables.some((t) => t.name === "migrateStaging"),
  "tables: " + db.tables.map((t) => t.name).join(", ")
);

// R-P0-4 — outbox enumeration.
try {
  const rows = await db.outbox.where("state").notEqual("acked").toArray();
  rec("outbox.where('state').notEqual('acked') (R-P0-4)", true, "returned " + rows.length);
} catch (e) {
  rec("outbox.where('state').notEqual('acked') (R-P0-4)", false, e.name + ": " + e.message);
}

const roomId = "p-device01-abc";
const op = (over) => ({
  opId: crypto.randomUUID(),
  roomId,
  deviceId: "devA",
  authorSeq: 1,
  hlc: { ts: 1000, counter: 0 },
  table: "items",
  rowId: "r1",
  type: "put",
  payload: { name: "x" },
  ...over,
});
await db.ops.add(op({ authorSeq: 1 }));
await db.ops.add(op({ authorSeq: 2 }));
// Control ops: no table, no rowId.
await db.ops.add({
  opId: crypto.randomUUID(),
  roomId,
  deviceId: "devA",
  authorSeq: 3,
  hlc: { ts: 1001, counter: 0 },
  kind: "rotate-key",
  payload: { keyGen: 2 },
});
await db.ops.add({
  opId: crypto.randomUUID(),
  roomId,
  deviceId: "devA",
  authorSeq: 4,
  hlc: { ts: 1002, counter: 0 },
  kind: "roster-epoch",
  payload: { epoch: 2 },
});

// Catch-up author range.
try {
  const r = await db.ops
    .where("[roomId+deviceId+authorSeq]")
    .between([roomId, "devA", 1], [roomId, "devA", 10])
    .toArray();
  rec("ops author-range between()", r.length === 4, "returned " + r.length + " (expect 4 incl. control op)");
} catch (e) {
  rec("ops author-range between()", false, e.name + ": " + e.message);
}

// Unique index as the dedup authority.
try {
  await db.ops.add(op({ authorSeq: 1 }));
  rec("&[roomId+deviceId+authorSeq] rejects duplicate seq", false, "duplicate accepted");
} catch (e) {
  rec("&[roomId+deviceId+authorSeq] rejects duplicate seq", e.name === "ConstraintError", e.name);
}

// N9 — the plan's "rebuild" path needs a room's full op log.
try {
  await db.ops.where("roomId").equals(roomId).toArray();
  rec("ops.where('roomId') for full-log rebuild (N9)", true, "indexed");
} catch (e) {
  rec("ops.where('roomId') for full-log rebuild (N9)", false, e.name + ": " + e.message);
}

// N9 — control ops are absent from the row-history index.
const viaRowIndex = await db.ops
  .where("[roomId+table+rowId]")
  .between([roomId, "", ""], [roomId, "\uffff", "\uffff"])
  .toArray();
rec(
  "[roomId+table+rowId] reaches control ops (N9)",
  viaRowIndex.length === 4,
  "returned " + viaRowIndex.length + " of 4"
);

// files compound primary key.
try {
  await db.files.put({ roomId, hash: "h1", blob: new Blob(["x"]) });
  const got = await db.files.get([roomId, "h1"]);
  rec("files &[roomId+hash] put/get", !!got, "primaryKeyPath=" + JSON.stringify(db.files.schema.primKey.keyPath));
} catch (e) {
  rec("files &[roomId+hash] put/get", false, e.name + ": " + e.message);
}

// pending compound primary key.
try {
  await db.pending.put({ roomId, deviceId: "devA", authorSeq: 9, opId: "z" });
  const got = await db.pending.get([roomId, "devA", 9]);
  await db.pending.delete([roomId, "devA", 9]);
  rec("pending [roomId+deviceId+authorSeq] put/get/delete", !!got, "ok");
} catch (e) {
  rec("pending [roomId+deviceId+authorSeq] put/get/delete", false, e.name + ": " + e.message);
}

// N8 — the derived-ack rule needs an authorSeq on the outbox row.
await db.outbox.put({ opId: "o1", roomId, state: "pending", attempts: 0, updatedAt: Date.now() });
const ob = await db.outbox.get("o1");
rec(
  "outbox row carries authorSeq (N8)",
  Object.prototype.hasOwnProperty.call(ob, "authorSeq"),
  "fields: " + Object.keys(ob).join(", ")
);

// P2-1 — visible() must treat deletedAt: 0 as a tombstone.
const visible = (r) => r.deletedAt == null;
rec("visible({deletedAt:0}) is false (P2-1)", visible({ deletedAt: 0 }) === false, "== null treats 0 as tombstone");
rec("visible({deletedAt:null}) is true", visible({ deletedAt: null }) === true, "ok");
rec("visible({}) is true", visible({}) === true, "ok");

// P0-6 — resolve(keep:"row") materialization.
const resolveOp = { type: "resolve", payload: { keep: "row", content: { name: "restored", qty: 3 } } };
const content = resolveOp.type === "resolve" ? resolveOp.payload.content : resolveOp.payload;
const materialized = { ...content, id: "r1", winner: [1, 0, 2, "devA", "op"], deletedAt: null };
rec(
  "resolve(keep:'row') materializes flat row (P0-6)",
  materialized.name === "restored" && materialized.qty === 3 && !("content" in materialized),
  JSON.stringify(materialized)
);

// N11 — content is optional in the Cmd type, so this path is reachable.
const resolveNoContent = { type: "resolve", payload: { keep: "row" } };
const c2 = resolveNoContent.type === "resolve" ? resolveNoContent.payload.content : resolveNoContent.payload;
const m2 = { ...c2, id: "r1", winner: [1, 0, 2, "devA", "op"], deletedAt: null };
rec(
  "resolve(keep:'row') without content preserves row (N11)",
  m2.name !== undefined,
  "materialized: " + JSON.stringify(m2)
);

// P0-5 — advanceCursor as written (plan L428-447).
function makeRoom() {
  return { cursorIn: {}, nextAuthorSeq: 1 };
}
async function advanceCursor(room, o, pendingStore) {
  if (o.deviceId === "ME") return;
  const have = room.cursorIn[o.deviceId] ?? 0;
  if (o.authorSeq <= have) return;
  if (o.authorSeq > have + 1) {
    pendingStore.set(`${o.roomId}|${o.deviceId}|${o.authorSeq}`, o);
    return;
  }
  room.cursorIn[o.deviceId] = o.authorSeq;
  let next = pendingStore.get(`${o.roomId}|${o.deviceId}|${o.authorSeq + 1}`);
  while (next) {
    room.cursorIn[o.deviceId] = next.authorSeq;
    pendingStore.delete(`${o.roomId}|${o.deviceId}|${next.authorSeq}`);
    next = pendingStore.get(`${o.roomId}|${o.deviceId}|${next.authorSeq + 1}`);
  }
}

{
  const room = makeRoom();
  const p = new Map();
  room.cursorIn.devA = 5;
  await advanceCursor(room, { roomId, deviceId: "devA", authorSeq: 3 }, p);
  rec("cursor: below-prefix op does not regress (P0-5)", room.cursorIn.devA === 5, "cursor=" + room.cursorIn.devA);
}
{
  const room = makeRoom();
  const p = new Map();
  for (const s of [1, 3, 2, 4]) await advanceCursor(room, { roomId, deviceId: "devA", authorSeq: s }, p);
  rec("cursor: gap then fill drains to 4 (P0-5)", room.cursorIn.devA === 4, "cursor=" + room.cursorIn.devA);
}
{
  const room = makeRoom();
  const p = new Map();
  await advanceCursor(room, { roomId, deviceId: "devA", authorSeq: 2 }, p);
  await advanceCursor(room, { roomId, deviceId: "devA", authorSeq: 2 }, p);
  rec("cursor: dup re-delivery of a gapped op stays frozen (P0-5)", room.cursorIn.devA === undefined, "cursor=" + room.cursorIn.devA);
}
{
  const room = makeRoom();
  const p = new Map();
  await advanceCursor(room, { roomId, deviceId: "devA", authorSeq: -5 }, p);
  await advanceCursor(room, { roomId, deviceId: "devA", authorSeq: 1.5 }, p);
  rec(
    "cursor: malformed authorSeq is rejected (N14)",
    room.cursorIn.devA === undefined && p.size === 0,
    "cursor=" + room.cursorIn.devA + " pending=" + p.size
  );
}

// N14 — an unknown op.type ranks as a put.
const rank = (o) => (o.type === "resolve" ? 2 : o.type === "delete" ? 1 : 0);
rec(
  "unknown op.type is rejected, not ranked as put (N14)",
  rank({ type: "evil" }) !== 0,
  "rank=" + rank({ type: "evil" })
);

// The winner column is an Ord array; IndexedDB must round-trip it.
await db.items.put({ id: "r1", winner: [10, 0, 0, "a", "1"], deletedAt: null });
const row = await db.items.get("r1");
rec("winner Ord array round-trips", Array.isArray(row.winner) && row.winner.length === 5, JSON.stringify(row.winner));

// Room reads by profileId.
await db.items.put({ id: "r2", profileId: roomId, locationId: "l1" });
const byProfile = await db.items.where("profileId").equals(roomId).toArray();
rec("items.where('profileId') room read", byProfile.length === 1, "returned " + byProfile.length);

// ---- report ----
const failed = results.filter((r) => !r.ok);
console.log("\nschema-and-reducer.mjs");
for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
console.log(`\n${failed.length} failed / ${results.length} checks`);
process.exitCode = failed.length ? 1 : 0;
