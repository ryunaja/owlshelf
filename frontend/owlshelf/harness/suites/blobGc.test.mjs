/**
 * blobGc.test.mjs — deleting media nothing points at (§8.2, §15.11; 7b).
 *
 * GC is the one operation here that cannot be undone by a later message, so the
 * tests are written against the FAILURE first: what must survive.
 *
 *  1. **A row's blob survives**, live or tombstoned-but-still-named.
 *  2. **A retained op's blob survives** — an op's payload is the row content at
 *     that moment, and a peer replaying from inside the tail will materialise it.
 *  3. **The snapshot's `mediaRefs` survive** — the only record of the covered
 *     prefix once its ops are pruned.
 *  4. **A held hash survives** (an export or transfer mid-flight).
 *  5. **Nothing runs twice in 24 h**, and the floor is written only after a
 *     successful sweep.
 */

import { executeCommand } from "../../src/lib/cmd.ts";
import { BLOB_GC_INTERVAL, blobGcKey, collectBlobs, reachableBlobHashes } from "../../src/lib/blobGc.ts";
import { referencedBlobHashes } from "../../src/lib/exportBlobs.ts";
import { readRoom } from "../../src/lib/roomMeta.ts";
import { createRoom } from "../../src/lib/rooms.ts";
import { compactRoom } from "../../src/lib/snapshot.ts";
import { assert, assertEqual } from "../lib/assert.mjs";
import { disposeDb, freshDb } from "../lib/db.mjs";
import { DEVICE_A, fixedUuid } from "../lib/fixtures.mjs";

const WALL = 1_700_000_000_000;

let counter = 0;
const nextCmd = () => `bg-${++counter}`;
const uuid = fixedUuid("bg");

function commandOptions() {
  return { deviceId: DEVICE_A, now: () => WALL, uuid };
}

/** A blob row, addressed by the hash of its (fake) bytes. */
async function putBlob(db, roomId, hash, bytes = 32) {
  const content = new Uint8Array(bytes).fill(hash.charCodeAt(0));
  await db.files.put({
    roomId,
    hash,
    bytes: content,
    contentType: "image/webp",
    size: content.byteLength,
    createdAt: WALL,
  });
}

async function shelf(db) {
  const { room } = await createRoom(
    { relayUrl: null, name: "GC", type: "personal", avatarEmoji: "📦" },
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
  return { room, roomId: room.roomId, locationId: location.rowId };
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

export default {
  name: "blob GC — reachability, the gate, and the 24 h floor (§15.11; 7b)",
  tests: [
    {
      name: "an orphan is collected and everything named survives",
      async run() {
        const db = await freshDb();
        try {
          const { roomId, locationId } = await shelf(db);
          const item = await putItem(db, roomId, locationId, {
            name: "Covered",
            imageUrl: "idb://kept-live",
          });
          await putBlob(db, roomId, "kept-live");
          await putBlob(db, roomId, "orphan");

          const reachable = await reachableBlobHashes(db, roomId);
          assert(reachable.has("kept-live"), "the live row's blob is reachable");
          assert(!reachable.has("orphan"), "and the orphan is not");
          assert(item.rowId, "the item minted");

          const result = await collectBlobs(db, roomId, { now: () => WALL, force: true });
          assertEqual(result.ran, true, "it ran");
          assertEqual(result.deleted, 1, "one orphan");
          assertEqual(result.kept, 1, "one kept");
          assertEqual(result.bytes, 32, "and the reclaimed bytes are counted");
          assertEqual(await db.files.get([roomId, "kept-live"]) !== undefined, true, "kept-live stays");
          assertEqual(await db.files.get([roomId, "orphan"]), undefined, "orphan is gone");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "a retained op's blob survives the row that named it being overwritten",
      async run() {
        const db = await freshDb();
        try {
          const { roomId, locationId } = await shelf(db);
          const item = await putItem(db, roomId, locationId, {
            name: "Old cover",
            imageUrl: "idb://old-cover",
          });
          await putBlob(db, roomId, "old-cover");
          // The winner no longer names it, so only the LOG remembers it — and a
          // peer replaying that op will ask for it.
          await putItem(db, roomId, locationId, { id: item.rowId, name: "New cover", imageUrl: "idb://new-cover" });
          await putBlob(db, roomId, "new-cover");

          const row = await db.items.get(item.rowId);
          assertEqual(row.imageUrl, "idb://new-cover", "the row names only the new cover");

          const result = await collectBlobs(db, roomId, { now: () => WALL, force: true });
          assertEqual(result.deleted, 0, "nothing is collectable while the op is retained");
          assertEqual(await db.files.get([roomId, "old-cover"]) !== undefined, true, "the op's blob stays");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "the snapshot keeps the covered prefix's media alive after a prune",
      async run() {
        const db = await freshDb();
        try {
          const { roomId, locationId } = await shelf(db);
          await putItem(db, roomId, locationId, { name: "Covered", imageUrl: "idb://prefix" });
          await putBlob(db, roomId, "prefix");
          await db.outbox.toCollection().modify({ state: "acked" });

          const compacted = await compactRoom(db, roomId, { tailOps: 0, now: () => WALL, force: true });
          assertEqual(compacted.pruned, true, "the ops are pruned");
          assertEqual(await db.ops.count(), 0, "so the log is empty");

          const reachable = await reachableBlobHashes(db, roomId);
          assert(reachable.has("prefix"), "and only the snapshot remembers the hash");

          const result = await collectBlobs(db, roomId, { now: () => WALL, force: true });
          assertEqual(result.deleted, 0, "the snapshot pins it, so nothing goes");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "a held hash is never collectable",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await putBlob(db, roomId, "in-flight");
          await putBlob(db, roomId, "orphan");

          // A list for the harness: the reachability function is what a caller
          // with an export in progress would pass.
          const held = new Set(["in-flight"]);
          const reachable = await reachableBlobHashes(db, roomId, held);
          assertEqual(reachable.has("in-flight"), true, "held counts as reachable");
          assertEqual(
            referencedBlobHashes([]).size,
            0,
            "and an empty row set references nothing, so `held` is the only reason it survives",
          );

          const result = await collectBlobs(db, roomId, { now: () => WALL, force: true, held });
          assertEqual(result.deleted, 1, "only the true orphan goes");
          assert(await db.files.get([roomId, "in-flight"]), "the held blob stays");
          assertEqual(await db.files.get([roomId, "orphan"]), undefined, "the orphan does not");
        } finally {
          await disposeDb(db);
        }
      },
    },

    {
      name: "the sweep runs at most once per 24 h, and the floor is written after it",
      async run() {
        const db = await freshDb();
        try {
          const { roomId } = await shelf(db);
          await putBlob(db, roomId, "orphan");

          const first = await collectBlobs(db, roomId, { now: () => WALL });
          assertEqual(first.ran, true, "the first sweep runs");
          assertEqual(first.deleted, 1, "and collects");
          const floor = await db.meta.get(blobGcKey(roomId));
          assertEqual(floor.at, WALL, "the floor is written");

          await putBlob(db, roomId, "another-orphan");
          const tooSoon = await collectBlobs(db, roomId, { now: () => WALL + BLOB_GC_INTERVAL - 1 });
          assertEqual(tooSoon.ran, false, "a second sweep inside the window does not run");
          assertEqual(tooSoon.reason, "not-due", "for the stated reason");
          assert(await db.files.get([roomId, "another-orphan"]), "so the orphan is still there");

          const later = await collectBlobs(db, roomId, { now: () => WALL + BLOB_GC_INTERVAL });
          assertEqual(later.ran, true, "a day later it runs");
          assertEqual(later.deleted, 1, "and collects the new orphan");
        } finally {
          await disposeDb(db);
        }
      },
    },
  ],
};
