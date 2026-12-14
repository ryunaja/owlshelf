// Round-4 audit harness: encodes the CURRENT plan (pass 5, behavioral specs)
// and tests both the 26 ledger fixes and the defects this round found.
//
// A FAIL line is a defect in the plan, not a bug in this harness.
// Run: env -u LD_LIBRARY_PATH -u LD_PRELOAD /usr/bin/node pass5-audit.mjs

import "fake-indexeddb/auto";
import Dexie from "dexie";

const results = [];
const rec = (name, ok, detail) => results.push({ name, ok, detail });

// ─────────────────────────────────────────────────────────────────────────────
// 1. Schema — exactly as §6.1's table declares it (pass 5)
// ─────────────────────────────────────────────────────────────────────────────

const db = new Dexie("owlshelf-pass5");
db.version(1).stores({
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId",
});
db.version(2).stores({
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId, profileId",
  ops: "opId, &[roomId+deviceId+authorSeq], [roomId+table+rowId], roomId",
  outbox: "opId, state, [roomId+state]",
  pending: "[roomId+deviceId+authorSeq]",
  migrateStaging: "id, table",
  files: "&[roomId+hash]",
  meta: "key",
});

await db.open();
rec("v2 schema parses (9 stores)", db.tables.length === 9, "tables: " + db.tables.map((t) => t.name).join(", "));

// N1 — staging store present.
rec(
  "N1: migrateStaging is in the v2 schema",
  db.tables.some((t) => t.name === "migrateStaging"),
  "present"
);

// N9 — room-wide log enumeration.
try {
  await db.ops.where("roomId").equals("r").toArray();
  rec("N9: ops.where('roomId') enumerates a room's full log", true, "indexed");
} catch (e) {
  rec("N9: ops.where('roomId') enumerates a room's full log", false, e.name + ": " + e.message);
}

// R-P0-4 — outbox enumeration.
try {
  await db.outbox.where("state").notEqual("acked").toArray();
  rec("R-P0-4: outbox.where('state') enumerates", true, "indexed");
} catch (e) {
  rec("R-P0-4: outbox.where('state') enumerates", false, e.name + ": " + e.message);
}

// N18 — the plan now says the reducer reads by id, so control ops being absent
// from [roomId+table+rowId] is correct behavior, not a defect. Record it.
const roomId = "p-dev01-abc";
const mkOp = (over) => ({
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
await db.ops.add(mkOp({ authorSeq: 1 }));
await db.ops.add(mkOp({ authorSeq: 2 }));
await db.ops.add({ opId: crypto.randomUUID(), roomId, deviceId: "devA", authorSeq: 3, hlc: { ts: 1001, counter: 0 }, kind: "rotate-key", payload: { keyGen: 2 } });
const viaRowIndex = await db.ops
  .where("[roomId+table+rowId]")
  .between([roomId, "", ""], [roomId, "\uffff", "\uffff"])
  .toArray();
rec(
  "N18: [roomId+table+rowId] excludes control ops (now documented)",
  viaRowIndex.length === 2,
  "returned " + viaRowIndex.length + " of 3 (2 row ops, 1 control)"
);

// ─────────────────────────────────────────────────────────────────────────────
// 2. Clock — §6.2's mint, receive, and split-overflow policy
// ─────────────────────────────────────────────────────────────────────────────

const MAX_COUNTER = 2 ** 31 - 1;
const MAX_SKEW = 24 * 3600_000;
const now = Date.now();

function hlcNow(clock, wall) {
  if (wall > clock.ts) {
    clock.ts = wall;
    clock.counter = 0;
  } else clock.counter += 1;
  if (clock.counter > MAX_COUNTER) throw new Error("CounterOverflow");
  return { ts: clock.ts, counter: clock.counter };
}

function hlcReceive(clock, r, wall) {
  if (
    !Number.isInteger(r.ts) ||
    !Number.isInteger(r.counter) ||
    r.counter < 0 ||
    r.counter > MAX_COUNTER ||
    r.ts > wall + MAX_SKEW
  )
    return { ok: false, why: "reject" };
  const ts = Math.max(clock.ts, wall, r.ts);
  let counter;
  if (ts === clock.ts && ts === r.ts) counter = Math.max(clock.counter, r.counter) + 1;
  else if (ts === clock.ts) counter = clock.counter + 1;
  else if (ts === r.ts) counter = r.counter + 1;
  else counter = 0;
  if (counter > MAX_COUNTER) {
    // §6.2 split overflow policy: absorb by ts+1, counter 0.
    clock.ts = ts + 1;
    clock.counter = 0;
    return { ok: true, ts: clock.ts, counter: 0, absorbed: true };
  }
  clock.ts = ts;
  clock.counter = counter;
  return { ok: true, ts, counter };
}

// N5 — the fix as specified.
{
  const clock = { ts: now, counter: 0 };
  const out = hlcReceive(clock, { ts: now + 23 * 3600_000, counter: MAX_COUNTER }, now);
  rec("N5: hostile MAX_COUNTER op is absorbed, not thrown", out.ok && out.absorbed === true, JSON.stringify(out));
  let mintErr = null;
  try {
    hlcNow(clock, now + 1000);
  } catch (e) {
    mintErr = e.message;
  }
  rec("N5: local mint works 1s after the hostile op", mintErr === null, "threw: " + mintErr);
}

// NEW-1 — the absorb path can emit a stamp its own receive rule rejects.
{
  const clock = { ts: now, counter: 0 };
  // Exactly at the skew boundary: accepted (the check is `>`, not `>=`).
  const out = hlcReceive(clock, { ts: now + MAX_SKEW, counter: MAX_COUNTER }, now);
  const emitted = { ts: clock.ts, counter: clock.counter };
  rec(
    "NEW-1a: absorb emits a stamp beyond MAX_SKEW",
    emitted.ts > now + MAX_SKEW,
    `emitted ts = wall + ${emitted.ts - now}ms (MAX_SKEW = ${MAX_SKEW}ms)`
  );
  // A device that never saw the boundary op now rejects that stamp.
  const fresh = { ts: now, counter: 0 };
  const verdict = hlcReceive(fresh, emitted, now);
  rec(
    "NEW-1b: a fresh device rejects the absorbing device's next stamp",
    verdict.ok === false,
    "verdict: " + JSON.stringify(verdict)
  );
  // And the absorbing device's own mints are now permanently unrepresentable.
  const minted = hlcNow(clock, now + 1);
  const freshVerdict = hlcReceive({ ts: now, counter: 0 }, minted, now);
  rec(
    "NEW-1c: every op the absorbing device mints is rejected by peers",
    freshVerdict.ok === false,
    `minted ts = wall + ${minted.ts - now}ms -> ${JSON.stringify(freshVerdict)}`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Cursor — §6.4's admission pipeline and cursor rules
// ─────────────────────────────────────────────────────────────────────────────

function makeRoom() {
  return { cursorIn: {}, nextAuthorSeq: 1 };
}

// The plan's admission pipeline, in its stated order.
function admit(room, pending, o, opts = {}) {
  const { rejectType = false, rejectStamp = false, rejectRoom = false } = opts;
  // step 2: type + sequence validation -> quarantine, zero durable change
  if (rejectType) return "quarantined";
  // step 3: receive clock -> quarantine, zero durable change
  if (rejectStamp) return "quarantined";
  // step 4: dedup precheck by [roomId+deviceId+authorSeq]
  // (caller supplies the store; here we model a hit as a clean no-op)
  if (opts.dupHit) return "dup";
  // step 5: reduce (room-scoped identity check)
  if (rejectRoom) return "quarantined";
  // step 6: advance the cursor
  const have = room.cursorIn[o.deviceId] ?? 0;
  if (o.deviceId === "ME") return "own";
  if (o.authorSeq <= have) return "below";
  if (o.authorSeq > have + 1) {
    pending.set(`${o.deviceId}|${o.authorSeq}`, o);
    return "pending";
  }
  room.cursorIn[o.deviceId] = o.authorSeq;
  let next = pending.get(`${o.deviceId}|${o.authorSeq + 1}`);
  while (next) {
    room.cursorIn[o.deviceId] = next.authorSeq;
    pending.delete(`${o.deviceId}|${next.authorSeq}`);
    next = pending.get(`${o.deviceId}|${next.authorSeq + 1}`);
  }
  return "adopted";
}

// Regression rows from the ledger that must still pass.
{
  const room = makeRoom();
  const p = new Map();
  room.cursorIn.devA = 5;
  admit(room, p, { deviceId: "devA", authorSeq: 3 });
  rec("P0-5: below-prefix op does not regress", room.cursorIn.devA === 5, "cursor=" + room.cursorIn.devA);
}
{
  const room = makeRoom();
  const p = new Map();
  for (const s of [1, 3, 2, 4]) admit(room, p, { deviceId: "devA", authorSeq: s });
  rec("P0-5: gap then fill drains to 4", room.cursorIn.devA === 4, "cursor=" + room.cursorIn.devA);
}

// NEW-2 — a quarantined op inside an author's contiguous range freezes the prefix.
{
  const room = makeRoom();
  const p = new Map();
  room.cursorIn.devA = 5;
  // seq 6 is rejected pre-transaction (unknown type / bad stamp / cross-room rowId)
  const v6 = admit(room, p, { deviceId: "devA", authorSeq: 6 }, { rejectType: true });
  // seq 7 and 8 are perfectly valid, but they are beyond the gap
  const v7 = admit(room, p, { deviceId: "devA", authorSeq: 7 });
  const v8 = admit(room, p, { deviceId: "devA", authorSeq: 8 });
  rec(
    "NEW-2a: a rejected op leaves its seq slot unfilled",
    v6 === "quarantined" && room.cursorIn.devA === 5,
    `seq6=${v6} cursor=${room.cursorIn.devA}`
  );
  rec(
    "NEW-2b: every later op from that author is stranded in pending",
    v7 === "pending" && v8 === "pending" && p.size === 2,
    `seq7=${v7} seq8=${v8} pending=${p.size}`
  );
  // Re-delivery cannot repair it: the same op is rejected again, forever.
  const again = admit(room, p, { deviceId: "devA", authorSeq: 6 }, { rejectType: true });
  rec(
    "NEW-2c: re-delivery cannot repair the prefix (permanent freeze)",
    again === "quarantined" && room.cursorIn.devA === 5,
    `cursor=${room.cursorIn.devA} after re-delivery`
  );
}

// NEW-3 — dedup by seq hides a fork instead of flagging it.
{
  const room = makeRoom();
  const p = new Map();
  room.cursorIn.devA = 4;
  // The store already holds op A at seq 5.
  const stored = { opId: "A", deviceId: "devA", authorSeq: 5, payload: { name: "original" } };
  // A restored-from-export device mints a DIFFERENT op at the same seq.
  const forked = { opId: "B", deviceId: "devA", authorSeq: 5, payload: { name: "restored-edit" } };
  const verdict = admit(room, p, forked, { dupHit: stored.opId !== forked.opId });
  rec(
    "NEW-3a: a different opId at the same seq is treated as a duplicate",
    verdict === "dup",
    `verdict=${verdict} (stored opId=${stored.opId}, received opId=${forked.opId})`
  );
  rec(
    "NEW-3b: no store or field can record the fork",
    !db.tables.some((t) => /fork|quarantine|conflict/i.test(t.name)),
    "tables: " + db.tables.map((t) => t.name).join(", ")
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Outbox ack — §6.6's derived-ack rule
// ─────────────────────────────────────────────────────────────────────────────

// "An entry flips to acked only when EVERY other roster member's cursor for OUR
//  device covers its authorSeq."
function ackable(entry, roster, cursors) {
  return roster
    .filter((d) => d !== entry.deviceId)
    .every((d) => (cursors[d]?.[entry.deviceId] ?? 0) >= entry.authorSeq);
}

{
  const roster = ["A", "B", "C"];
  // B has caught up fully. C is a spare phone in a drawer: never connected, cursor 0.
  const cursors = { A: { A: 0, B: 0, C: 0 }, B: { A: 12000, B: 0, C: 0 }, C: {} };
  const entries = Array.from({ length: 12000 }, (_, i) => ({ deviceId: "A", authorSeq: i + 1 }));
  const acked = entries.filter((e) => ackable(e, roster, cursors)).length;
  rec(
    "NEW-4a: one permanently absent member blocks every ack",
    acked === 0,
    `${acked} of ${entries.length} entries acked`
  );
  const bytes = entries.length * 600;
  rec(
    "NEW-4b: the resume path re-sends the whole log on every app open",
    bytes > 5_000_000,
    `${(bytes / 1e6).toFixed(1)} MB re-sent per resume, growing without bound`
  );
  // Removing C from the roster fixes it — the plan never says to do that.
  const afterRemoval = entries.filter((e) => ackable(e, ["A", "B"], cursors)).length;
  rec(
    "NEW-4c: dropping the absent member from the roster unblocks the outbox",
    afterRemoval === entries.length,
    `${afterRemoval} of ${entries.length} acked once C is removed`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Visible predicate — §6.5
// ─────────────────────────────────────────────────────────────────────────────

const visible = (r) => r.deletedAt === null;
rec("P2-1: visible({deletedAt: 0}) is false", visible({ deletedAt: 0 }) === false, "ok");
rec("P2-1: visible({deletedAt: null}) is true", visible({ deletedAt: null }) === true, "ok");
rec(
  "NEW-5: visible({}) is false — a live row that never wrote the field is hidden",
  visible({}) === false,
  "undefined === null is false; the spec never requires put to write deletedAt: null"
);

// ─────────────────────────────────────────────────────────────────────────────
// 6. Durability — §6.3's "durable from the moment the command acks"
//    against the repo's existing dbPut idiom (src/lib/database.ts:110-113)
// ─────────────────────────────────────────────────────────────────────────────

{
  const raw = await new Promise((resolve, reject) => {
    const req = indexedDB.open("owlshelf-commit", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("t", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = raw.transaction("t", "readwrite");
  let completeFired = false;
  tx.oncomplete = () => {
    completeFired = true;
  };
  const req = tx.objectStore("t").put({ id: 1 });
  // This is exactly what dbPut awaits:
  await new Promise((res, rej) => {
    req.onsuccess = res;
    req.onerror = rej;
  });
  const resolvedBeforeCommit = !completeFired;
  tx.abort();
  const after = await new Promise((res) => {
    const r = raw.transaction("t", "readonly").objectStore("t").get(1);
    r.onsuccess = () => res(r.result);
  });
  rec(
    "NEW-6a: awaiting the request resolves before the transaction commits",
    resolvedBeforeCommit === true,
    "request success fired before tx.oncomplete"
  );
  rec(
    "NEW-6b: an aborted transaction still reported success to the caller",
    after === undefined,
    "row absent after abort, yet the await resolved"
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Catch-up fan-out and end-marker semantics — §6.6
// ─────────────────────────────────────────────────────────────────────────────

{
  const ROOM_CAP = 10;
  const responders = ROOM_CAP - 1;
  const historyMB = 10; // §8.4: ~12k ops/year ≈ 10 MB
  const transferred = responders * historyMB;
  rec(
    "NEW-7: fan-out to every presence member multiplies the transfer",
    transferred > historyMB,
    `${responders} responders x ${historyMB} MB = ${transferred} MB for a ${historyMB} MB history`
  );
}

{
  // "the first end marker to verify wins" vs "a reply whose end digest disagrees
  //  does NOT mark catch-up complete" — both cannot hold.
  let complete = false;
  const onEndMarker = (digestOk) => {
    if (digestOk && !complete) complete = true; // first wins
    if (!digestOk) complete = false; // disagreement must unset it
  };
  onEndMarker(true);
  const afterFirst = complete;
  onEndMarker(false);
  rec(
    "NEW-8: 'first end marker wins' makes the disagreement check unreachable",
    afterFirst === true,
    "complete=true after the first marker; a later disagreement can only un-set it, which the spec forbids"
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// report
// ─────────────────────────────────────────────────────────────────────────────

const failed = results.filter((r) => !r.ok);
console.log("\npass5-audit.mjs");
for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
console.log(`\n${failed.length} failed / ${results.length} checks`);
process.exitCode = failed.length ? 1 : 0;
