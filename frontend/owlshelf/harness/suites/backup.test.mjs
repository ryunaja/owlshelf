/**
 * backup.test.mjs — 7a's exporter and the `load` half of the importer.
 *
 * Two product claims are pinned here, and neither is provable by reading:
 *
 *  1. **A backup is a shelf, not a clone.** No op log, no room key, no device
 *     id, no device keypair — and the imported room's authority is signed by
 *     the IMPORTING device, so a lost owner key does not make the copy
 *     unmanageable.
 *  2. **Nothing is written unless the whole archive is understood.** A tampered
 *     blob, a row from another room, or a shelf that is already here leaves the
 *     destination database exactly as it was.
 */

import { createHash } from "node:crypto";
import { exportRoomBackup } from "../../src/lib/backupExport.ts";
import { importBackup } from "../../src/lib/backupImport.ts";
import { executeCommand } from "../../src/lib/cmd.ts";
import { readExportArchive } from "../../src/lib/exportFormat.ts";
import { getDeviceKeys } from "../../src/lib/keys.ts";
import { createRoom } from "../../src/lib/rooms.ts";
import { createWorkerHost } from "../../src/lib/worker/host.ts";
import { listRooms, readRoom, roomMetaKey } from "../../src/lib/roomMeta.ts";
import { verifyEpoch } from "../../src/lib/roster.ts";
import { assert, assertEqual, assertRejects } from "../lib/assert.mjs";
import { disposeDb, freshDb } from "../lib/db.mjs";

const DEVICE_A = "device-a-source";
const DEVICE_B = "device-b-restore";
const PASSWORD = "correct horse battery staple";
/** 600 000 would dominate the suite; the shipped number is asserted in
 *  `exportFormat.test.mjs`, so lowering it here cannot hide a drift. */
const FAST = { iterations: 1_000, now: 1_700_000_000_000 };

const hashOf = (bytes) => createHash("sha256").update(bytes).digest("hex");

let commandCounter = 0;
const nextCmd = () => `cmd-${++commandCounter}`;

async function putLocation(db, roomId, fields) {
  return executeCommand(db, {
    cmdId: nextCmd(),
    roomId,
    kind: "putLocation",
    location: { name: "Shelf A", icon: "📦", description: "", ...fields },
  });
}

async function putItem(db, roomId, locationId, fields) {
  return executeCommand(db, {
    cmdId: nextCmd(),
    roomId,
    kind: "putItem",
    locationId,
    item: { name: "Book", subtitle: "", description: "", stock: 1, tags: [], category: "Books", itemType: "book", condition: 3, ...fields },
  });
}

/** A source shelf with a live item, a tombstoned item, one referenced blob and
 *  one orphan blob. Returns everything a test needs to compare against. */
async function buildShelf(db, deviceId = DEVICE_A) {
  const { room } = await createRoom(
    { relayUrl: null, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
    { db, getDeviceId: async () => deviceId },
  );
  const shelf = await putLocation(db, room.roomId, { name: "Shelf A" });
  const blob = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const blobHash = hashOf(Buffer.from(blob));
  await db.files.put({
    roomId: room.roomId,
    hash: blobHash,
    bytes: blob,
    size: blob.length,
    contentType: "image/png",
    createdAt: 1,
  });
  // Orphan: stored, referenced by nothing. Compaction must leave it behind.
  const orphan = new Uint8Array([9, 9, 9]);
  await db.files.put({
    roomId: room.roomId,
    hash: hashOf(Buffer.from(orphan)),
    bytes: orphan,
    size: orphan.length,
    contentType: "application/octet-stream",
    createdAt: 1,
  });

  const live = await putItem(db, room.roomId, shelf.rowId, {
    name: "The Hobbit",
    imageUrl: `idb://${blobHash}`,
  });
  const gone = await putItem(db, room.roomId, shelf.rowId, { name: "Gone" });
  await executeCommand(db, {
    cmdId: nextCmd(),
    roomId: room.roomId,
    kind: "deleteItem",
    itemId: gone.rowId,
  });

  return {
    room,
    profileId: room.roomId,
    locationId: shelf.rowId,
    liveItemId: live.rowId,
    goneItemId: gone.rowId,
    blobHash,
  };
}

export default {
  name: "backup — export a shelf, load it as a NEW one (7a)",
  tests: [
    {
      name: "a backup carries rows and blobs, and no history or credentials",
      async run() {
        const src = await freshDb();
        try {
          const shelf = await buildShelf(src);
          const backup = await exportRoomBackup(src, shelf.profileId, PASSWORD, FAST);

          assertEqual(backup.rowCount, 4, "one profile, one location, two items");
          assertEqual(backup.fileCount, 1, "only the referenced blob is backed up");
          assertEqual(backup.orphanCount, 1, "the unreferenced blob is excluded and counted");

          // Decrypt with the password: this is what an importer sees.
          const { archive, manifest } = await readExportArchive(backup.bytes, PASSWORD);
          assertEqual(manifest.kind, "backup", "the archive declares what it is");
          assertEqual(archive.rooms.length, 1, "one shelf");
          const room = archive.rooms[0];
          assertEqual(room.roomId, shelf.profileId, "the source room id is provenance");
          assertEqual(room.opsJsonl, "", "a backup carries no op log");
          assertEqual(
            Object.keys(room.rows).sort().join(","),
            "items,locations,profiles",
            "only row tables travel",
          );

          const metaText = JSON.stringify(archive.meta);
          assert(!metaText.includes("deviceId"), "no device id in the archive meta");
          assert(!metaText.includes("deviceKeys"), "no device keypair in the archive meta");
          assert(!metaText.includes(shelf.room.roomKey), "no room key in the archive");
          assertEqual(
            archive.meta.shelves[shelf.profileId].ownerDeviceId,
            DEVICE_A,
            "provenance names the owner device",
          );
          assertEqual(
            archive.meta.shelves[shelf.profileId].ownerPub,
            shelf.room.ownerPub,
            "and the owner key",
          );
        } finally {
          await disposeDb(src);
        }
      },
    },

    {
      name: "loading a backup re-roots: new room, new key, locally signed anchor, baseline ops",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        try {
          const shelf = await buildShelf(src);
          const backup = await exportRoomBackup(src, shelf.profileId, PASSWORD, FAST);
          const result = await importBackup(
            { bytes: backup.bytes, password: PASSWORD, relayUrl: null },
            {
              db: dst,
              getDeviceId: async () => DEVICE_B,
              now: () => FAST.now + 1_000,
            },
          );

          assert(result.roomId !== shelf.profileId, "the room id is FRESH");
          const room = await readRoom(dst, result.roomId);
          assert(room, "the room exists");
          assertEqual(room.keyGen, 1, "a fresh generation");
          assert(room.roomKey !== shelf.room.roomKey, "and a fresh room key");
          assertEqual(room.ownerPub, (await getDeviceKeys(dst)).pub, "this device owns the copy");
          assertEqual(room.roster.length, 1, "and is the only member");
          assertEqual(room.roster[0].deviceId, DEVICE_B, "the roster names the restorer");
          assertEqual(room.importedFrom.sourceRoomId, shelf.profileId, "provenance is recorded");
          assertEqual(room.importedFrom.ownerDeviceId, DEVICE_A, "including whose shelf it was");

          // The anchor is verifiable against the NEW owner's pinned key: the
          // whole reason a restore is usable after the original owner is gone.
          const rejection = await verifyEpoch(
            result.roomId,
            room.ownerPub,
            room.roster[0].deviceId,
            room.rosterAnchor,
          );
          assertEqual(rejection, null, "the epoch-1 anchor verifies locally");

          const profile = await dst.profiles.get(result.roomId);
          assertEqual(profile.name, "Dana's shelf", "the shelf name came across");
          assertEqual(profile.avatarEmoji, "📚", "and its emoji");

          const locations = await dst.locations.where("profileId").equals(result.roomId).toArray();
          assertEqual(locations.length, 1, "the location came across");
          assertEqual(locations[0].id, shelf.locationId, "with its id");

          const items = await dst.items.where("profileId").equals(result.roomId).toArray();
          assertEqual(items.length, 2, "both items came across, tombstone included");
          const live = items.find((item) => item.id === shelf.liveItemId);
          assert(live, "the live item is there");
          assertEqual(live.name, "The Hobbit", "with its fields");
          assertEqual(live.locationId, shelf.locationId, "and its location reference");
          const gone = items.find((item) => item.id === shelf.goneItemId);
          assert(gone, "the tombstone is materialised too");
          assert(typeof gone.deletedAt === "number", "and it is still a tombstone");

          // Baseline ops: one per row, contiguous, pending in the outbox so a
          // peer that joins the NEW room can pull the whole shelf.
          const ops = await dst.ops.where("roomId").equals(result.roomId).toArray();
          assertEqual(ops.length, 4, "one baseline op per row");
          const seqs = ops.map((op) => op.authorSeq).sort((a, b) => a - b);
          assertEqual(seqs.join(","), "1,2,3,4", "contiguous authorSeq from 1");
          assert(
            ops.every((op) => op.deviceId === DEVICE_B),
            "the baseline is authored by the restoring device",
          );
          const outbox = await dst.outbox.where("roomId").equals(result.roomId).toArray();
          assertEqual(outbox.length, 4, "every baseline op waits in the outbox");
          assert(outbox.every((entry) => entry.state === "pending"), "as pending");

          const files = await dst.files.filter((file) => file.roomId === result.roomId).toArray();
          assertEqual(files.length, 1, "the referenced blob landed in the new room");
          assertEqual(files[0].hash, shelf.blobHash, "under its content address");
          assertEqual(Array.from(files[0].bytes).join(","), "137,80,78,71,13,10,26,10,1,2,3,4", "with its bytes");
          assertEqual(files[0].contentType, "image/png", "and a sniffed content type");
        } finally {
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },

    {
      name: "a blob missing at export is named in the backup and reported on import",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        try {
          const { room } = await createRoom(
            { relayUrl: null, name: "Gaps", type: "personal", avatarEmoji: "📚" },
            { db: src, getDeviceId: async () => DEVICE_A },
          );
          const shelf = await putLocation(src, room.roomId, { name: "Shelf A" });
          const missingHash = hashOf(Buffer.from("never stored"));
          await putItem(src, room.roomId, shelf.rowId, {
            name: "Photo without bytes",
            imageUrl: `idb://${missingHash}`,
          });

          const backup = await exportRoomBackup(src, room.roomId, PASSWORD, FAST);
          assertEqual(backup.missing.length, 1, "the gap is listed");
          assertEqual(backup.missing[0], missingHash, "by hash");
          assert(
            backup.warnings.some((warning) => warning.includes("not in this backup")),
            "and the backup says so in words",
          );

          const result = await importBackup(
            { bytes: backup.bytes, password: PASSWORD, relayUrl: null },
            { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now },
          );
          assertEqual(result.missingMedia.length, 1, "the importer reports the same gap");
          assertEqual(result.missingMedia[0], missingHash, "for the same hash");
        } finally {
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },

    {
      name: "a shelf already on this device is refused, and nothing is written",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        try {
          const shelf = await buildShelf(src);
          const backup = await exportRoomBackup(src, shelf.profileId, PASSWORD, FAST);
          const first = await importBackup(
            { bytes: backup.bytes, password: PASSWORD, relayUrl: null },
            { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now },
          );
          const roomsBefore = (await listRooms(dst)).map((room) => room.roomId).sort();

          let refusal = null;
          try {
            await importBackup(
              { bytes: backup.bytes, password: PASSWORD, relayUrl: null },
              { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now + 1 },
            );
          } catch (error) {
            refusal = error;
          }
          assert(refusal !== null, "a second load of the same backup is refused");
          assert(
            refusal.message.includes("already been loaded"),
            "and the refusal names the duplicate, not an internal collision",
          );

          const roomsAfter = (await listRooms(dst)).map((room) => room.roomId).sort();
          assertEqual(roomsAfter.join(","), roomsBefore.join(","), "no room was added");
          assertEqual(await dst.ops.where("roomId").equals(first.roomId).count(), 4, "the first load is intact");
        } finally {
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },

    {
      name: "a shelf whose room is already here is refused: the restore path is not built",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        try {
          const shelf = await buildShelf(src);
          const backup = await exportRoomBackup(src, shelf.profileId, PASSWORD, FAST);
          // Model "this device is a member of that room": the same room record
          // and its profile row, which is what a join writes.
          await dst.meta.put({ key: roomMetaKey(shelf.profileId), ...shelf.room });
          await dst.profiles.put({
            id: shelf.profileId,
            name: "Dana's shelf",
            type: "personal",
            avatarEmoji: "📚",
            deletedAt: null,
          });

          await assertRejects(
            () =>
              importBackup(
                { bytes: backup.bytes, password: PASSWORD, relayUrl: null },
                { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now },
              ),
            "loading a shelf that is already here is refused instead of forked",
          );
          assertEqual((await listRooms(dst)).length, 1, "no second room appeared");
          assertEqual(await dst.items.count(), 0, "and no rows were imported");
        } finally {
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },

    {
      // The LIBRARY round trip above proves the format; this proves the port
      // the app actually uses. It also pins the relay decision: the archive
      // carries no endpoint, so the import dials the app's default and never a
      // host chosen by whoever built the file.
      name: "the worker's backup-import path writes the shelf and dials the app's relay",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        const host = createWorkerHost({
          db: dst,
          getDeviceId: async () => DEVICE_B,
          ensureOpen: async () => {
            await dst.open();
          },
          defaultRelayUrl: "wss://relay.example",
        });
        try {
          const shelf = await buildShelf(src);
          const backup = await exportRoomBackup(src, shelf.profileId, PASSWORD, FAST);
          const reply = await host.handle({
            id: 1,
            kind: "backup-import",
            bytes: backup.bytes,
            password: PASSWORD,
          });
          assert(reply.ok, `the worker accepted the import: ${JSON.stringify(reply)}`);
          const value = reply.value;
          const room = await readRoom(dst, value.roomId);
          assert(room, "the room is on this device");
          assertEqual(room.relayUrl, "wss://relay.example", "the default relay, not the archive's");
          assertEqual(value.rowCount, 4, "and every row came across");
        } finally {
          host.stop();
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },

    {
      name: "a blob that does not hash to its name is refused before any write",
      async run() {
        // Build a doctored archive with the real writer: a wrong hash in the
        // manifest is exactly what a tampered file looks like after decryption.
        const { writeExportArchive } = await import("../../src/lib/exportFormat.ts");
        const dst = await freshDb();
        try {
          const password = PASSWORD;
          const bytes = new Uint8Array([1, 2, 3, 4]);
          const doctored = await writeExportArchive(
            {
              meta: { backup: 1, app: "owlshelf", exportedAt: 1, shelves: {} },
              rooms: [
                {
                  roomId: "source-room",
                  keyGen: 1,
                  rows: {
                    profiles: [{ id: "source-room", name: "S", type: "personal", avatarEmoji: "", deletedAt: null }],
                    locations: [],
                    items: [],
                  },
                  opsJsonl: "",
                  files: [{ hash: "0".repeat(64), bytes }],
                },
              ],
            },
            password,
            FAST,
          );
          await assertRejects(
            () =>
              importBackup(
                { bytes: doctored.bytes, password, relayUrl: null },
                { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now },
              ),
            "a content address that does not match its bytes is refused",
          );
          assertEqual((await listRooms(dst)).length, 0, "nothing was written");
          assertEqual(await dst.files.count(), 0, "and no blob was stored");
        } finally {
          await disposeDb(dst);
        }
      },
    },

    {
      name: "a row belonging to another room is refused as a shape error",
      async run() {
        const { writeExportArchive } = await import("../../src/lib/exportFormat.ts");
        const dst = await freshDb();
        try {
          const built = await writeExportArchive(
            {
              meta: { backup: 1, app: "owlshelf", exportedAt: 1, shelves: {} },
              rooms: [
                {
                  roomId: "room-x",
                  keyGen: 1,
                  rows: {
                    profiles: [{ id: "room-x", name: "X", type: "personal", avatarEmoji: "", deletedAt: null }],
                    locations: [{ id: "loc-1", profileId: "room-y", name: "L", icon: "", description: "" }],
                    items: [],
                  },
                  opsJsonl: "",
                  files: [],
                },
              ],
            },
            PASSWORD,
            FAST,
          );
          await assertRejects(
            () =>
              importBackup(
                { bytes: built.bytes, password: PASSWORD, relayUrl: null },
                { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now },
              ),
            "a location from another room is refused",
          );
          assertEqual((await listRooms(dst)).length, 0, "and nothing is written");
        } finally {
          await disposeDb(dst);
        }
      },
    },

    {
      name: "an empty room is refused at export: a backup of nothing is not a backup",
      async run() {
        const src = await freshDb();
        try {
          await assertRejects(
            () => exportRoomBackup(src, "not-a-room", PASSWORD, FAST),
            "an unknown room cannot be exported",
          );
        } finally {
          await disposeDb(src);
        }
      },
    },
  ],
};
