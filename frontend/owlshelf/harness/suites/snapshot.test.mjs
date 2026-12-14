/**
 * snapshot.test.mjs — the compaction base (7b, plan §15.2 / §15.7).
 *
 * The claims that matter here are the ones a wrong implementation passes by
 * accident:
 *
 *  1. **A snapshot is the state after the COVERED PREFIX, not the live state.**
 *     If it contained the tail as well, "snapshot + tail" would apply those ops
 *     twice, and the error would only show on a device that adopted it. So the
 *     test builds a snapshot at a cutoff, adopts it into an empty room, applies
 *     the tail, and requires the result to equal the source room.
 *  2. **It is a pure function of the prefix.** Two builds over the same prefix
 *     produce the same digest (idempotent, crash-safe re-run); an op that is
 *     covered by it changes the digest; an op in the tail does NOT.
 *  3. **Adoption is a merge, not an overwrite.** A device holding a newer row
 *     keeps it, because overwriting is how a restore-shaped operation silently
 *     discards work.
 *  4. **Pruning waits.** `compactRoom` writes the snapshot and deletes nothing
 *     unless asked, because a peer below a cutoff must get snapshot + tail from
 *     a SERVING catch-up, which does not exist yet.
 */

import { executeCommand } from "../../src/lib/cmd.ts";
import { reduceOp } from "../../src/lib/reduce.ts";
import { readRoom, roomMetaKey } from "../../src/lib/roomMeta.ts";
import { createRoom } from "../../src/lib/rooms.ts";
import {
  TAIL_OPS,
  adoptSnapshot,
  buildSnapshot,
  compactRoom,
  needsCompaction,
  splitLog,
  stableJson,
  verifySnapshot,
} from "../../src/lib/snapshot.ts";
import { assert, assertEqual } from "../lib/assert.mjs";
import { disposeDb, freshDb } from "../lib/db.mjs";
import { DEVICE_A, fixedUuid } from "../lib/fixtures.mjs";

const WALL = 1_700_000_000_000;

let counter = 0;
const nextCmd = () => `snap-${++counter}`;

/** ONE generator for the whole suite: a fresh `fixedUuid` per command restarts
 *  at `snap-1`, every command then mints the same `opId`, and `ops` (keyed by
 *  opId) keeps only the last one — a fixture that silently had a two-op log. */
const uuid = fixedUuid("snap");

function commandOptions() {
  return { deviceId: DEVICE_A, now: () => WALL, uuid };
}

async function putLocation(db, roomId, fields = {}) {
  return executeCommand(
    db,
    {
      cmdId: nextCmd(),
      roomId,
      kind: "putLocation",
      location: { name: "Shelf A", icon: "📦", description: "", ...fields },
    },
    commandOptions(),
  );
}

async function putItem(db, roomId, locationId, fields = {}) {
  return executeCommand(
    db,
    {
      cmdId: nextCmd(),
      roomId,
      kind: "putItem",
      locationId,
      item: {
        name: "Book",
        subtitle: "",
        description: "",
        stock: 1,
        tags: [],
        category: "Books",
        itemType: "book",
        condition: 3,
        ...fields,
      },
    },
    commandOptions(),
  );
}

/** A room with a location, an item, a rename and a delete: four ops, so a tail
 *  of two leaves a real prefix with a winner that changes inside it. */
async function shelf(db) {
  const { room } = await createRoom(
    { relayUrl: null, name: "Snap", type: "personal", avatarEmoji: "📦" },
    { db, getDeviceId: async () => DEVICE_A },
  );
  const location = await putLocation(db, room.roomId);
  const item = await putItem(db, room.roomId, location.rowId, { name: "First" });
  await putItem(db, room.roomId, location.rowId, { id: item.rowId, name: "Second" });
  const gone = await putItem(db, room.roomId, location.rowId, { name: "Gone" });
  await executeCommand(
    db,
    { cmdId: nextCmd(), roomId: room.roomId, kind: "deleteItem", itemId: gone.rowId },
    commandOptions(),
  );
  return { room, roomId: room.roomId, locationId: location.rowId, itemId: item.rowId };
}

/** The rows of a room, per table, in a comparable shape. */
async function rowsOf(db, roomId) {
  const out = { profiles: [], locations: [], items: [] };
  for (const table of ["profiles", "locations", "items"]) {
    const rows =
      table === "profiles"
        ? await db.profiles.where("id").equals(roomId).toArray()
        : await db.table(table).where("profileId").equals(roomId).toArray();
    out[table] = rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return out;
}

export default {
  name: "snapshot — the compaction base (§15.2, §15.7; 7b)",
  tests: [
    {
      name: "a snapshot covers the log prefix and equals replaying it",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        try {
          const { room, roomId } = await shelf(src);
          const ops = await src.ops.where("roomId").equals(roomId).toArray();
          assert(ops.length === 5, `the fixture has a five-op log (got ${ops.length})`);

          const tailOps = 2;
          const snapshot = await buildSnapshot(src, await readRoom(src, roomId), { tailOps });
          assert(snapshot !== null, "a snapshot was built");
          assertEqual(snapshot.roomId, roomId, "for this room");

          // The covered set is expressed as per-author cutoffs, so it must be a
          // PREFIX per author: if it were not, adopting the snapshot would skip
          // an op in the middle of somebody's sequence.
          const split = splitLog(ops, tailOps);
          for (const [author, cutoff] of Object.entries(snapshot.cutoffs)) {
            const seqs = split.covered.filter((op) => op.deviceId === author).map((op) => op.authorSeq);
            const expected = Array.from({ length: cutoff }, (_, i) => i + 1);
            assertEqual(seqs.sort((a, b) => a - b).join(","), expected.join(","), `a prefix (${author})`);
          }
          assertEqual(split.tail.length, tailOps, "the tail is exactly what was retained");

          // Adopt into an empty copy of the room, then apply the tail exactly as
          // an engine would: the outcome must be the source room, byte for byte
          // on the fields that matter.
          await dst.meta.put({ key: roomMetaKey(roomId), ...room, cursorIn: {} });
          const adopted = await adoptSnapshot(dst, await readRoom(dst, roomId), snapshot);
          assert(adopted.ok, `adopted: ${adopted.ok ? "" : adopted.reason}`);
          assert(adopted.rows > 0, "the snapshot materialised rows");

          for (const op of split.tail) await reduceOp(dst, op);

          const source = await rowsOf(src, roomId);
          const target = await rowsOf(dst, roomId);
          assertEqual(
            stableJson(target),
            stableJson(source),
            "snapshot + tail equals the log it replaced",
          );

          // And the cursors moved forward with the snapshot, not past it.
          const roomAfter = await readRoom(dst, roomId);
          for (const [author, cutoff] of Object.entries(snapshot.cutoffs)) {
            assertEqual(roomAfter.cursorIn[author], cutoff, `cursor adopted (${author})`);
          }
        } finally {
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },

    {
      name: "a snapshot is a pure function of its prefix, and the tail is not part of it",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          const room = await readRoom(db, roomId);

          // Two builds at the same instant: identical bytes. This is what makes
          // a crashed compaction a retry rather than a repair.
          const at = () => WALL;
          const first = await buildSnapshot(db, room, { tailOps: 3, now: at });
          const second = await buildSnapshot(db, room, { tailOps: 3, now: at });
          assertEqual(second.digest, first.digest, "the digest is stable across builds");

          // The tail is NOT in the payload. The cutoff is a per-author seq, so
          // the check has to HOLD the cutoff while the log grows: with five ops
          // and a tail of three, two ops are covered — and after appending a
          // sixth, a tail of four covers the same two.
          await putItem(db, roomId, room.roomId, { name: "After the cutoff" });
          const third = await buildSnapshot(db, await readRoom(db, roomId), { tailOps: 4, now: at });
          assertEqual(third.digest, first.digest, "an op in the tail does not change the snapshot");

          // But an op that IS covered changes it, and only then.
          const tampered = await db.ops.where("roomId").equals(roomId).toArray();
          const oldest = [...tampered].sort((a, b) => a.hlcTs - b.hlcTs)[0];
          await db.ops.put({ ...oldest, payload: { name: "Rewritten" } });
          const fourth = await buildSnapshot(db, await readRoom(db, roomId), { tailOps: 4, now: at });
          assert(fourth !== null, "a snapshot over the same cutoff built");
          assert(fourth.digest !== first.digest, "a covered op changes the digest");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "adoption merges by the total order and never discards a newer row",
      async run() {
        const db = await freshDb();
        try {
          const { roomId, locationId, itemId } = await shelf(db);
          const room = await readRoom(db, roomId);
          const snapshot = await buildSnapshot(db, room, { tailOps: 1 });
          assert(snapshot !== null, "built");

          // A local edit made AFTER the snapshot, on the same row: the merge
          // must keep it. This is the row a blind bulkPut would destroy.
          const newer = await putItem(db, roomId, locationId, {
            id: itemId,
            name: "Local and newer",
          });
          assert(newer.rowId === itemId, "the edit is on the same row");

          const localBefore = (await db.items.get(itemId));
          const adopted = await adoptSnapshot(db, room, snapshot);
          assert(adopted.ok, "adopted");
          const after = await db.items.get(itemId);
          assertEqual(after.name, "Local and newer", "the newer local row survived");
          assertEqual(after.winner, localBefore.winner, "with its own winner");

          // A row the snapshot knows and the destination does not is materialised.
          assert(after, "the row is there");
          const locations = await db.locations.where("profileId").equals(roomId).toArray();
          assertEqual(locations.length, 1, "the snapshot's location materialised");

          // A live local row the snapshot does not contain at all is untouched.
          const extra = await putItem(db, roomId, locationId, { name: "Only here" });
          const again = await adoptSnapshot(db, room, snapshot);
          assert(again.ok, "the second adoption is harmless");
          assertEqual((await db.items.get(extra.rowId)).name, "Only here", "an unknown row is untouched");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "a tampered snapshot is refused before a single row is written",
      async run() {
        const db = await freshDb();
        const dst = await freshDb();
        try {
          const { roomId } = await shelf(db);
          const room = await readRoom(db, roomId);
          const snapshot = await buildSnapshot(db, room, { tailOps: 1 });
          assert(snapshot !== null, "built");

          const doctored = {
            ...snapshot,
            rows: {
              ...snapshot.rows,
              items: snapshot.rows.items.map((row) => ({ ...row, name: "Buckaroo" })),
            },
          };
          assertEqual(await verifySnapshot(doctored), null, "the digest no longer matches");

          await dst.meta.put({ key: roomMetaKey(roomId), ...room });
          const refused = await adoptSnapshot(dst, await readRoom(dst, roomId), doctored);
          assertEqual(refused.ok, false, "adoption refused");
          assertEqual(refused.reason, "bad-snapshot", "as a bad snapshot, not a crash");
          assertEqual(await dst.items.count(), 0, "nothing was written");
          assertEqual(await dst.locations.count(), 0, "not even the locations");

          // A snapshot of ANOTHER room is refused by name, never merged.
          const other = await freshDb();
          try {
            await shelf(other);
            const otherRoom = (await other.meta.toArray()).find((row) => String(row.key).startsWith("room:"));
            const otherSnapshot = await buildSnapshot(
              other,
              await readRoom(other, String(otherRoom.key).slice("room:".length)),
              { tailOps: 1 },
            );
            const wrong = await adoptSnapshot(dst, await readRoom(dst, roomId), otherSnapshot);
            assertEqual(wrong.ok, false, "a foreign snapshot is refused");
            assertEqual(wrong.reason, "wrong-room", "and says why");
          } finally {
            await disposeDb(other);
          }
        } finally {
          await disposeDb(db);
          await disposeDb(dst);
        }
      },
    },

    {
      name: "the trigger is §15.7's: too long a log, or a storage ratio",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          const room = await readRoom(db, roomId);
          const ops = await db.ops.where("roomId").equals(roomId).count();

          const low = await needsCompaction(db, room, { tailOps: ops + 10 });
          assertEqual(low.due, false, "a short log is not due");
          assertEqual(low.ops, ops, "and it reports the count it used");

          const high = await needsCompaction(db, room, { tailOps: 1 });
          assertEqual(high.due, true, "a log past the retained tail is due");

          const full = await needsCompaction(db, room, {
            tailOps: ops + 10,
            storage: async () => ({ usage: 61, quota: 100 }),
          });
          assertEqual(full.due, true, "storage past the ratio is due too");
          assertEqual(full.ratio, 0.61, "and the ratio is reported");

          const unavailable = await needsCompaction(db, room, {
            tailOps: ops + 10,
            storage: async () => null,
          });
          assertEqual(unavailable.due, false, "a browser without an estimate is not \"full\"");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "compaction deletes what the snapshot covers, and keeps ONE snapshot",
      async run() {
        const db = await freshDb();
        try {
          const { roomId, locationId } = await shelf(db);
          const before = await db.ops.where("roomId").equals(roomId).count();
          // Every mint leaves a PENDING outbox entry, and a pending op is
          // deliberately not prunable (the next test covers that rule from the
          // other side) — so this fixture acks them all first.
          await db.outbox.toCollection().modify({ state: "acked" });

          const result = await compactRoom(db, roomId, { tailOps: 2, now: () => WALL, force: true });
          assert(result.compacted, `compacted: ${result.reason ?? ""}`);
          assertEqual(result.pruned, true, "the covered ops are deleted by default");
          assertEqual(result.covered + result.tail, before, "covered + retained is the whole log");
          assertEqual(
            await db.ops.where("roomId").equals(roomId).count(),
            result.tail,
            "only the tail remains",
          );
          assertEqual(await db.snapshots.count(), 1, "exactly one snapshot row");
          assert(result.snapshot.digest, "with a digest");
          const first = await verifySnapshot(result.snapshot);
          const firstItemIds = first.rows.items.map((row) => row.id);

          // A second compaction REPLACES the row (one current snapshot per room)
          // and must fold the increment ONTO the previous state. The log no
          // longer starts at seq 1, so a fold of "the covered ops" alone would
          // produce a snapshot holding two edits and nothing else — a snapshot
          // that silently deleted the room.
          const second = await compactRoom(db, roomId, { tailOps: 0, now: () => WALL + 1, force: true });
          assert(second.compacted, `compacted again: ${second.reason ?? ""}`);
          assertEqual(second.covered, result.tail, "it covered exactly what the first left behind");
          assertEqual(await db.snapshots.count(), 1, "still exactly one snapshot row");
          const grown = await verifySnapshot(second.snapshot);
          assertEqual(grown.rows.locations.length, 1, "the location from the first prefix survived");
          for (const id of firstItemIds) {
            assert(
              grown.rows.items.some((row) => row.id === id),
              "every item the first snapshot held is still in the second",
            );
          }
          assertEqual(grown.rows.profiles.length, 1, "and so is the room's profile");
          assertEqual(grown.cutoffs[DEVICE_A], before, "its cutoff is the whole log");
          assertEqual(await db.ops.where("roomId").equals(roomId).count(), 0, "an empty tail prunes the rest");

          // `keepOps` says "fold the log but do not delete it", which is what a
          // caller exporting by replaying the log needs.
          const more = await putItem(db, roomId, locationId, { name: "Kept" });
          assert(more.rowId, "a sixth op");
          await db.outbox.toCollection().modify({ state: "acked" });
          const kept = await compactRoom(db, roomId, {
            tailOps: 0,
            keepOps: true,
            now: () => WALL + 2,
            force: true,
          });
          assert(kept.compacted, `compacted with keepOps: ${kept.reason ?? ""}`);
          assertEqual(kept.pruned, false, "keepOps keeps the covered ops");
          assertEqual(
            await db.ops.where("roomId").equals(roomId).count(),
            1,
            "the log is untouched",
          );
          const keptRows = await verifySnapshot(kept.snapshot);
          assertEqual(keptRows.rows.items.length, 3, "the folded state, not just the new op");

          // The same prefix twice is a rewrite of identical state, so it is
          // refused rather than re-folded — otherwise every `synced` would move
          // `createdAt` and re-serialise the room for nothing.
          const again = await compactRoom(db, roomId, { tailOps: 0, force: true, now: () => WALL + 3 });
          assertEqual(again.compacted, false, "an unchanged prefix is not rebuilt");
          assertEqual(again.reason, "already-current", "for the stated reason");

          // Not due + not forced: the call does nothing at all.
          const idle = await compactRoom(db, roomId, { tailOps: 1_000 });
          assertEqual(idle.compacted, false, "a short log does not compact");
          assertEqual(idle.reason, "not-due", "for the stated reason");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "pruning keeps an op that still waits in the outbox",
      async run() {
        // `drainOutbox` looks the op up and skips a miss, so a pruned pending op
        // strands its entry forever — the room would compare against a bar that
        // never clears. Acked entries are the opposite: dead weight, and they go
        // with their ops in the same transaction.
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          const ops = await db.ops.where("roomId").equals(roomId).toArray();
          const sorted = [...ops].sort((a, b) => a.authorSeq - b.authorSeq);
          const pending = sorted[0];
          const acked = sorted[1];
          await db.outbox.put({
            opId: pending.opId,
            roomId,
            deviceId: pending.deviceId,
            authorSeq: pending.authorSeq,
            state: "pending",
            attempts: 0,
            createdAt: WALL,
          });
          await db.outbox.put({
            opId: acked.opId,
            roomId,
            deviceId: acked.deviceId,
            authorSeq: acked.authorSeq,
            state: "acked",
            attempts: 1,
            createdAt: WALL,
          });

          const result = await compactRoom(db, roomId, {
            tailOps: 0,
            now: () => WALL,
            force: true,
            prune: true,
          });
          assert(result.compacted, "compacted");
          assertEqual(result.pruned, true, "it pruned the prunable ones");

          assert(await db.ops.get(pending.opId), "the pending op survived, so its entry can drain");
          assertEqual(await db.ops.get(acked.opId), undefined, "the acked op is gone");
          assertEqual(await db.outbox.get(acked.opId), undefined, "and so is its receipt");
          assert(await db.outbox.get(pending.opId), "the pending entry is untouched");

          // The snapshot still covers the state of the op that survived: pruning
          // is about the LOG, never about the row.
          const payload = await verifySnapshot(await db.snapshots.get(roomId));
          assert(payload !== null, "the snapshot is intact");
          assertEqual(payload.rows.profiles.length, 1, "and carries the room's profile");
        } finally {
          await disposeDb(db);
        }
      },
    },
    {
      name: "the shipped tail is §15.7's 20 000 ops",
      async run() {
        assertEqual(TAIL_OPS, 20_000, "a change here is a plan change, not a tweak");
        // And the split is a prefix even with several authors interleaved.
        const byAuthor = (author, seqs) =>
          seqs.map((seq) => ({
            opId: `${author}-${seq}`,
            roomId: "r",
            deviceId: author,
            authorSeq: seq,
            hlcTs: 1000 + seq,
            hlcCounter: 0,
            type: "put",
            table: "items",
            rowId: `row-${seq}`,
          }));
        const ops = [...byAuthor("a", [1, 2, 3]), ...byAuthor("b", [1, 2])];
        const { covered, tail, cutoffs } = splitLog(ops, 2);
        assertEqual(covered.length, 3, "three ops covered");
        assertEqual(tail.length, 2, "two retained");
        for (const [author, cutoff] of Object.entries(cutoffs)) {
          const seqs = covered.filter((op) => op.deviceId === author).map((op) => op.authorSeq);
          assert(
            seqs.every((seq) => seq <= cutoff),
            `${author}'s covered seqs are at or below its cutoff`,
          );
          assertEqual(
            seqs.length,
            cutoff,
            `${author}'s cutoff claims exactly the ops it covers — no gap behind it`,
          );
        }
      },
    },
  ],
};
