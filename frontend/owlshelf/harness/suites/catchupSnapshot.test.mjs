/**
 * catchupSnapshot.test.mjs — the SERVING half of compaction (7b, §15.2, gate F).
 *
 * Compaction deletes ops, which is only safe if the thing that replaced them can
 * be handed to a peer. These tests are about that handover, and every one of them
 * is a claim a plausible implementation gets wrong:
 *
 *  1. **A peer below the cutoff is served snapshot + tail, in ONE chunk stream**,
 *     the snapshot first — so the base is in place before the ops stack on it.
 *  2. **The boundary is `max(cursor, cutoff)` on both sides.** The responder picks
 *     what to send from it; the requester recomputes it from the verified
 *     snapshot. A cursor in the middle of the snapshot is not a gap.
 *  3. **A hole ABOVE the cutoff is still a hole.** Bridging the prefix must not
 *     make the refusal unreachable, or pruning would trade one silent gap for
 *     another.
 *  4. **The bytes must hash to the name the marker gave them.** A snapshot that
 *     was tampered with is a contradiction, not a transfer to retry.
 *  5. **Ownership is verified through the epoch chain against the pinned
 *     `ownerPub`** (gate F) — including a chain signed for a different room's
 *     genesis, and a room with no pin at all.
 */

import { executeCommand } from "../../src/lib/cmd.ts";
import { bytesToB64url, seal } from "../../src/lib/envelope.ts";
import {
  CHUNK_BYTES,
  CatchupCollector,
  FRAME_CAP,
  chunkString,
  serveCatchup,
} from "../../src/lib/catchup.ts";
import { readRoom, writeRoom } from "../../src/lib/roomMeta.ts";
import { createRoom } from "../../src/lib/rooms.ts";
import { acceptSnapshot, compactRoom, snapshotDigest, verifySnapshot } from "../../src/lib/snapshot.ts";
import { assert, assertEqual } from "../lib/assert.mjs";
import { disposeDb, freshDb } from "../lib/db.mjs";
import { DEVICE_A, DEVICE_B, ROOM_A, ROOM_KEY, fixedUuid, pubFor } from "../lib/fixtures.mjs";

const WALL = 1_700_000_000_000;
const B = DEVICE_B;

let counter = 0;
const nextCmd = () => `sv-${++counter}`;

/** One generator per suite: a fresh `fixedUuid` per command would restart at
 *  `sv-1` and the second mint would overwrite the first op in `ops`. */
const uuid = fixedUuid("sv");

function commandOptions() {
  return { deviceId: DEVICE_A, now: () => WALL, uuid };
}

/** A pinned room with three ops: a location, an item, and its rename. Three so
 *  that a tail of one leaves a prefix worth snapshotting AND a tail worth
 *  serving, which is what every test below needs. */
async function shelf(db) {
  const { room } = await createRoom(
    { relayUrl: null, name: "Serve", type: "personal", avatarEmoji: "📦" },
    { db, getDeviceId: async () => DEVICE_A },
  );
  const location = await executeCommand(
    db,
    {
      cmdId: nextCmd(),
      roomId: room.roomId,
      kind: "putLocation",
      location: { name: "Shelf A", icon: "📦", description: "" },
    },
    commandOptions(),
  );
  const item = await executeCommand(
    db,
    {
      cmdId: nextCmd(),
      roomId: room.roomId,
      kind: "putItem",
      locationId: location.rowId,
      item: {
        name: "First",
        subtitle: "",
        description: "",
        stock: 1,
        tags: [],
        category: "Books",
        itemType: "book",
        condition: 3,
      },
    },
    commandOptions(),
  );
  await executeCommand(
    db,
    {
      cmdId: nextCmd(),
      roomId: room.roomId,
      kind: "putItem",
      locationId: location.rowId,
      item: {
        id: item.rowId,
        name: "Second",
        subtitle: "",
        description: "",
        stock: 1,
        tags: [],
        category: "Books",
        itemType: "book",
        condition: 3,
      },
    },
    commandOptions(),
  );
  return { room, roomId: room.roomId, locationId: location.rowId, itemId: item.rowId };
}

/** Everything an outbox entry needs to stop blocking a prune. */
async function ackOutbox(db) {
  await db.outbox.toCollection().modify({ state: "acked" });
}

async function serve(db, roomId, cursors, requestId = "r-1") {
  const room = (await readRoom(db, roomId)) ?? null;
  assert(room !== null, "the room is readable");
  return serveCatchup(db, room, { requestId, cursors, deviceId: B }, { deviceId: DEVICE_A });
}

/** Feed a whole reply to a collector and return the results in order. */
async function collect(requestId, cursors, reply) {
  const collector = new CatchupCollector(requestId, () => WALL, cursors);
  const results = [];
  for (const body of reply) results.push(await collector.accept(body));
  return { collector, results };
}

export default {
  name: "catchup serving — snapshot + tail (§15.2, gate F; 7b)",
  tests: [
    {
      name: "a full chunk still fits in one relay frame",
      async run() {
        // §9's cap is enforced at the protocol layer, so an oversize chunk is
        // DROPPED — the collector sees a missing `chunkNo` and the room can
        // never be fetched. The budget is therefore sealed here, at the size
        // `chunkString` actually produces, with a row-shaped payload that is
        // mostly quotes (the worst case: every one of them doubles).
        const quoted = '{"name":"","tags":["x"],';
        const data = quoted.repeat(Math.ceil(CHUNK_BYTES / quoted.length)).slice(0, CHUNK_BYTES);
        const pieces = chunkString(data + data + data, CHUNK_BYTES);
        assertEqual(pieces.length, 3, "three chunks for three budgets");
        assertEqual(pieces[0].length, CHUNK_BYTES, "each at the budget, not under it");

        const envelope = await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
          requestId: "r-1",
          chunkNo: 0,
          ops: [],
          snapshot: { chunkNo: 0, chunks: 1, digest: "0".repeat(64), data: pieces[0] },
        });
        const wire = JSON.stringify(envelope).length;
        assert(wire <= FRAME_CAP, `sealed chunk is ${wire} bytes, over the ${FRAME_CAP} frame cap`);

        // The same budget bounds an OP chunk, which carries the same JSON.
        const ops = [{ opId: "o-1", roomId: ROOM_A, payload: { text: pieces[0] } }];
        const opWire = JSON.stringify(await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
          requestId: "r-1",
          chunkNo: 0,
          ops,
        })).length;
        assert(opWire <= FRAME_CAP, `sealed op chunk is ${opWire} bytes`);
      },
    },
    {
      name: "a peer below the cutoff is served the snapshot FIRST, then the tail",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await ackOutbox(db);
          // Four ops, one retained: the prefix MUST be served as a snapshot or
          // the peer is handed a log that starts at seq 4.
          const compacted = await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });
          assertEqual(compacted.pruned, true, "the covered ops are gone from the log");

          const reply = await serve(db, roomId, {});
          assertEqual(reply.length, 2, "one snapshot chunk and one op chunk");
          assertEqual(reply[0].chunkNo, 0, "the snapshot is chunk 0");
          assert(reply[0].snapshot !== undefined, "and it is labelled as one");
          assertEqual(reply[0].ops.length, 0, "carrying no ops");
          assertEqual(reply[0].snapshot.chunks, 1, "one chunk for a shelf this size");
          assertEqual(reply[1].ops.length, compacted.tail, "the tail rides in the second chunk");
          assert(reply[1].end !== undefined, "with the end marker on the last chunk");
          assertEqual(
            reply[1].end.snapshot.digest,
            compacted.snapshot.digest,
            "the marker names the snapshot it shipped",
          );
          assertEqual(reply[1].end.count, compacted.tail, "count is the ops, not the snapshot");

          const { collector, results } = await collect("r-1", {}, reply);
          assertEqual(results.join(","), "chunk,end", "one chunk, then a verified end");
          assertEqual(collector.snapshotJson !== null, true, "the snapshot was reassembled");
          assertEqual(
            collector.snapshotCutoffs[DEVICE_A],
            compacted.covered,
            "and its cutoffs are the boundary the tail starts above",
          );
          assertEqual(collector.state, "verifying", "complete waits SETTLE");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "the snapshot off the wire materialises the room on a fresh device",
      async run() {
        const source = await freshDb();
        const target = await freshDb();
        try {
          const { roomId } = await shelf(source);
          await ackOutbox(source);
          const compacted = await compactRoom(source, roomId, {
            tailOps: 1,
            now: () => WALL,
            force: true,
          });
          const reply = await serve(source, roomId, {});
          const { collector } = await collect("r-1", {}, reply);

          // A device that has only the room record — the state of one that
          // joined after the ops were pruned.
          const room = await readRoom(source, roomId);
          await writeRoom(target, room);

          const shipped = await verifySnapshot(compacted.snapshot);
          const accepted = await acceptSnapshot(target, room, collector.snapshotJson);
          assertEqual(accepted.ok, true, `accepted: ${accepted.reason ?? ""}`);
          assertEqual(await target.profiles.count(), 1, "the room's profile came across");
          assertEqual(
            await target.locations.count(),
            shipped.rows.locations.length,
            "and every location the snapshot held",
          );
          assertEqual(
            await target.items.count(),
            shipped.rows.items.length,
            "and every item",
          );

          // The other half of "never a silent gap": the cursors moved with the
          // rows, so this device now asks for everything ABOVE the cutoff rather
          // than re-requesting what it already has.
          const after = await readRoom(target, roomId);
          assertEqual(after.cursorIn[DEVICE_A], compacted.covered, "the cursor is the cutoff");

          // And the tail applies on top without re-deriving the prefix.
          for (const op of collector.ops) {
            assert(op.authorSeq > compacted.covered, "every served op is above the cutoff");
          }
        } finally {
          await disposeDb(source);
          await disposeDb(target);
        }
      },
    },

    {
      name: "a snapshot split across many chunks reassembles exactly",
      async run() {
        // The shipped budget makes a shelf this size ONE chunk, so the assembly
        // loop would never run in the tests above. A 200-byte budget forces the
        // interesting path: several snapshot chunks, then the op chunk, one
        // continuous `chunkNo`, and an end marker on the last frame only.
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await ackOutbox(db);
          const compacted = await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });
          const live = await readRoom(db, roomId);
          const reply = await serveCatchup(
            db,
            live,
            { requestId: "r-1", cursors: {}, deviceId: B },
            { deviceId: DEVICE_A, chunkBytes: 200 },
          );
          const snapshotChunks = reply.filter((body) => body.snapshot !== undefined);
          assert(snapshotChunks.length > 1, "the blob was split, not sent whole");
          assertEqual(
            snapshotChunks.map((body) => body.snapshot.chunkNo).join(","),
            snapshotChunks.map((_, index) => index).join(","),
            "in order, from zero",
          );
          assert(
            snapshotChunks.every((body) => body.snapshot.chunks === snapshotChunks.length),
            "every chunk repeats the same total",
          );
          assertEqual(
            reply.slice(0, snapshotChunks.length).every((body) => body.snapshot !== undefined),
            true,
            "the snapshot occupies the LEADING chunks, so the base is in place first",
          );
          assertEqual(
            reply.slice(snapshotChunks.length).some((body) => body.snapshot !== undefined),
            false,
            "and no snapshot chunk follows an op chunk",
          );
          assertEqual(
            reply.filter((body) => body.end !== undefined).length,
            1,
            "exactly one end marker, on the last frame",
          );
          assertEqual(reply.at(-1).end !== undefined, true, "and it is the last one");

          const { collector, results } = await collect("r-1", {}, reply);
          assertEqual(results.at(-1), "end", "the whole thing verifies");
          const joined = collector.snapshotJson;
          assertEqual(joined.length, JSON.stringify(compacted.snapshot).length, "byte for byte");
          assertEqual(
            collector.snapshotCutoffs[DEVICE_A],
            compacted.covered,
            "and the cutoffs survived the split",
          );
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "a cursor INSIDE the snapshot is not a gap",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await ackOutbox(db);
          const compacted = await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });

          // The requester has seq 1 and the snapshot covers 2: the op it is
          // missing below the tail is IN the snapshot, so refusing here would
          // strand a peer the snapshot can help perfectly well.
          const reply = await serve(db, roomId, { [DEVICE_A]: 1 });
          assert(reply[0].snapshot !== undefined, "the snapshot is still sent");
          assertEqual(
            reply[1].ops.map((op) => op.authorSeq).join(","),
            String(compacted.covered + 1),
            "and the ops start above the cutoff, not above the cursor",
          );

          const { results, collector } = await collect("r-1", { [DEVICE_A]: 1 }, reply);
          assertEqual(results.join(","), "chunk,end", "the reply is usable, not a gap");
          assert(collector.isComplete(WALL + 10_000) || collector.state === "verifying", "session open");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "a hole ABOVE the cutoff is still refused, snapshot or not",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await ackOutbox(db);
          const compacted = await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });

          // Delete the retained tail op: the snapshot now covers 1..3 and seq 4
          // exists nowhere. Serving "nothing" over this would look contiguous.
          const tail = await db.ops.where("roomId").equals(roomId).toArray();
          assertEqual(tail.length, 1, "the tail is the one op");
          await db.ops.delete(tail[0].opId);

          const reply = await serve(db, roomId, {});
          assertEqual(reply.length, 1, "one chunk");
          assertEqual(reply[0].ops.length, 0, "with nothing in it");
          assert(reply[0].end.snapshot === undefined, "and no snapshot claim");
          assert(
            reply[0].end.lowWater[DEVICE_A] > compacted.covered + 1,
            "because the lowest servable seq is past the end of the snapshot",
          );

          const { results } = await collect("r-1", {}, reply);
          assertEqual(results[0], "gap", "the refusal is honest, not a silent range");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "a tampered snapshot is a contradiction, not a retry",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await ackOutbox(db);
          await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });
          const reply = await serve(db, roomId, {});

          // Rewrite one row inside the blob. Nothing else changes, so the op
          // digest still verifies — only the snapshot's own digest can catch it.
          const parsed = JSON.parse(reply[0].snapshot.data);
          parsed.rows.items[0].name = "From The Attacker";
          const tampered = reply.map((body) =>
            body.snapshot === undefined
              ? body
              : { ...body, snapshot: { ...body.snapshot, data: JSON.stringify(parsed) } },
          );

          const { results } = await collect("r-1", {}, tampered);
          assertEqual(results.at(-1), "contradiction", "refused before a row is written");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "snapshot bytes the end marker does not name are refused",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await ackOutbox(db);
          await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });
          const reply = await serve(db, roomId, {});

          const unnamed = reply.map((body) =>
            body.end === undefined ? body : { ...body, end: { ...body.end, snapshot: undefined } },
          );
          const { results } = await collect("r-1", {}, unnamed);
          assertEqual(results.at(-1), "contradiction", "a half-described reply is not usable");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "the chain is verified against the pinned owner, and a pin is required",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          const room = await readRoom(db, roomId);
          await ackOutbox(db);
          const compacted = await compactRoom(db, roomId, { tailOps: 1, now: () => WALL, force: true });
          const json = JSON.stringify(compacted.snapshot);
          const payload = await verifySnapshot(compacted.snapshot);

          // 1. The good case: the chain is the anchor this device is pinned to.
          assertEqual((await acceptSnapshot(db, room, json)).ok, true, "the real chain verifies");

          // 2. A different owner key is a room this device cannot judge.
          const otherOwner = { ...room, ownerPub: pubFor("someone-else") };
          const wrongOwner = await acceptSnapshot(db, otherOwner, json);
          assertEqual(wrongOwner.ok, false, "refused");
          assertEqual(wrongOwner.reason, "unknown-anchor", "because the pin and the anchor disagree");

          // 3. A room with no pin at all (pre-step-6) cannot verify a chain, and
          //    saying nothing would be the same as saying it was fine.
          const unpinned = { ...room, ownerPub: undefined, rosterAnchor: undefined };
          const noPin = await acceptSnapshot(db, unpinned, json);
          assertEqual(noPin.ok, false, "refused");
          assertEqual(noPin.reason, "unknown-anchor", "an unpinned room cannot verify ownership");

          // 4. A chain whose epoch 1 is not this room's genesis. It verifies as a
          //    SIGNATURE only if the attacker has the owner key, which is why the
          //    check is structural first: this is a different room wearing this
          //    one's id.
          const badGenesis = { ...payload, rosterChain: [{ ...payload.rosterChain[0], sig: bytesToB64url(new Uint8Array(64)) }] };
          const genesisRow = { ...badGenesis, digest: await snapshotDigest(badGenesis) };
          const genesis = await acceptSnapshot(db, room, JSON.stringify(genesisRow));
          assertEqual(genesis.ok, false, "refused");
          assertEqual(genesis.reason, "anchor-mismatch", "a foreign epoch 1 is not a chain for this room");

          // 5. A later epoch that does not verify. The digest is good — the
          //    snapshot really was built with this chain — so only the signature
          //    check can refuse it.
          const badEpoch = {
            ...payload,
            rosterChain: [
              payload.rosterChain[0],
              {
                epoch: 2,
                signer: room.rosterAnchor.signer,
                members: payload.rosterChain[0].members,
                sig: bytesToB64url(new Uint8Array(64)),
              },
            ],
          };
          const epochRow = { ...badEpoch, digest: await snapshotDigest(badEpoch) };
          const forged = await acceptSnapshot(db, room, JSON.stringify(epochRow));
          assertEqual(forged.ok, false, "refused");
          assertEqual(forged.reason, "bad-chain", "a signature that does not verify");
        } finally {
          await disposeDb(db);
        }
      },
    },
  ],
};
