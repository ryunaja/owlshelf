/**
 * restore.test.mjs — 7a's in-room restore: the signed `reset` and the rows it
 * authorises (§5.7).
 *
 * Three claims, none of them provable by reading:
 *
 *  1. **A restore is authority, not a local write.** The device that discards
 *     other people's work signs a `reset` naming the archive's exact rows, and a
 *     peer accepts it only if the signer is the owner or a device the owner
 *     nominated as `recovery`. A writer that tries is refused BEFORE anything is
 *     written — no rows, no reset record, no ops.
 *  2. **The result is a high-water mark, not a time machine.** Archived rows are
 *     re-materialised with FRESH clocks and live rows the archive lacks are
 *     tombstoned, so a change made after the backup was taken loses to the
 *     baseline on every peer. That is the deliberate semantic (§5.7) and the
 *     last test runs it over the wire.
 *  3. **The restore does not fork the room.** `nextAuthorSeq` continues from
 *     where the room was, the roster and the epoch-1 anchor are untouched, and
 *     the op log stays the source of truth — a restore that minted a new
 *     sequence would make every later op ambiguous.
 */

import { exportRoomBackup } from "../../src/lib/backupExport.ts";
import { restoreBackup } from "../../src/lib/backupImport.ts";
import { controlSignatureInput } from "../../src/lib/canonical.ts";
import { executeCommand } from "../../src/lib/cmd.ts";
import {
  applyControlOp,
  mintReset,
  mintRosterEpoch,
  resetRecordOp,
  verifyControlOp,
} from "../../src/lib/control.ts";
import { getDeviceKeys, sign } from "../../src/lib/keys.ts";
import { readRoom, roomMetaKey } from "../../src/lib/roomMeta.ts";
import { createRoom, joinRoom } from "../../src/lib/rooms.ts";
import { mintJoinFragment } from "../../src/lib/pairing.ts";
import { assertConsistent, mayAuthorizeReset } from "../../src/lib/roster.ts";
import { SyncEngine } from "../../src/lib/sync.ts";
import { createWorkerHost } from "../../src/lib/worker/host.ts";
import { assert, assertEqual, assertRejects } from "../lib/assert.mjs";
import { disposeDb, freshDb } from "../lib/db.mjs";
import { makeRelay } from "../lib/relay.mjs";

const RELAY = "ws://relay.test/ws";
const DEVICE_A = "rest-owner";
const DEVICE_B = "rest-writer";
const PASSWORD = "correct horse battery staple";
const FAST = { iterations: 1_000, now: 1_700_000_000_000 };
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

/** A digest-shaped string: the canonical check only requires 64 lowercase hex. */
const DIGEST = "ab".repeat(32);

let counter = 0;
const nextCmd = () => `rest-${++counter}`;

async function putLocation(db, roomId, fields = {}) {
  return executeCommand(
    db,
    {
      cmdId: nextCmd(),
      roomId,
      kind: "putLocation",
      location: { name: "Shelf A", icon: "📦", description: "", ...fields },
    },
    { deviceId: DEVICE_A, now: () => FAST.now },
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
    { deviceId: DEVICE_A, now: () => FAST.now },
  );
}

/** An owner room with one location and one item, plus a backup of it. */
async function shelfWithBackup(db, deviceId = DEVICE_A) {
  const { room } = await createRoom(
    { relayUrl: null, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
    { db, getDeviceId: async () => deviceId },
  );
  const location = await putLocation(db, room.roomId);
  const item = await putItem(db, room.roomId, location.rowId, { name: "The Hobbit" });
  const backup = await exportRoomBackup(db, room.roomId, PASSWORD, FAST);
  return {
    room: await readRoom(db, room.roomId),
    roomId: room.roomId,
    locationId: location.rowId,
    itemId: item.rowId,
    backup,
  };
}

/**
 * The owner's room with B on the roster as a plain writer, and B holding the
 * room itself (the state a real join leaves: the key, the roster, no key of its
 * own in A's database). B's database holds B's real keypair, so a test can ask
 * "may B restore?" and get an answer about a device that could actually sign.
 */
async function sharedRoom(dbA, dbB) {
  const keysB = await getDeviceKeys(dbB);
  const { room } = await createRoom(
    { relayUrl: RELAY, name: "Shared", type: "personal", avatarEmoji: "🦉" },
    { db: dbA, getDeviceId: async () => DEVICE_A },
  );
  const keysA = await getDeviceKeys(dbA);
  const epoch = await mintRosterEpoch(room, keysA, DEVICE_A, [
    ...room.roster,
    { deviceId: DEVICE_B, pub: keysB.pub, role: "writer", addedAt: FAST.now },
  ]);
  const applied = await applyControlOp(dbA, room.roomId, epoch);
  assert(applied.ok, `the roster must apply: ${applied.reason ?? ""}`);

  // B's copy: the same room record. This is what a join leaves behind, and it
  // is enough for B to hold the key and be named on the roster.
  const shared = await readRoom(dbA, room.roomId);
  await dbB.meta.put({ key: roomMetaKey(shared.roomId), ...shared });
  await dbB.profiles.put({
    id: shared.roomId,
    name: "Shared",
    type: "personal",
    avatarEmoji: "🦉",
    deletedAt: null,
  });
  return { room: shared, keysA, keysB };
}

/** Mark B as the owner's nominated recovery device (the one flag that matters). */
async function nominateRecovery(dbA, roomId) {
  const keysA = await getDeviceKeys(dbA);
  const room = await readRoom(dbA, roomId);
  const members = room.roster.map((member) =>
    member.deviceId === DEVICE_B ? { ...member, recovery: true } : member,
  );
  const epoch = await mintRosterEpoch(room, keysA, DEVICE_A, members);
  const applied = await applyControlOp(dbA, roomId, epoch);
  assert(applied.ok, `the recovery flag must apply: ${applied.reason ?? ""}`);
  return readRoom(dbA, roomId);
}

export default {
  name: "restore — the signed reset and the rows it authorises (7a)",
  tests: [
    // ── the signed body ────────────────────────────────────────────────────
    {
      name: "a reset's signature covers the epoch, the source shelf, the date and the digest",
      async run() {
        const good = { epoch: 1, sourceRoomId: "room-a", baselineAt: 1_700, digest: DIGEST };
        const sign = (body) => controlSignatureInput("reset", "room-a", "dev-a", body);
        const base = sign(good);
        assert(base.length > 0, "the good body encodes");

        // Each field is load-bearing: change one and the bytes move, which is
        // what stops a signer's authority being reused for another archive.
        const variants = [
          { ...good, epoch: 2 },
          { ...good, sourceRoomId: "room-b" },
          { ...good, baselineAt: 1_701 },
          { ...good, digest: "cd".repeat(32) },
        ];
        for (const variant of variants) {
          const bytes = sign(variant);
          assert(
            Buffer.compare(Buffer.from(bytes), Buffer.from(base)) !== 0,
            `changing ${JSON.stringify(variant)} must change the signed bytes`,
          );
        }

        // And the shape is checked before anything is signed: a reset that
        // names no digest authorises "throw the room away", which no peer could
        // check.
        const refused = [
          { ...good, epoch: 0 },
          { ...good, epoch: 1.5 },
          { ...good, sourceRoomId: "" },
          { ...good, sourceRoomId: 7 },
          { ...good, baselineAt: -1 },
          { ...good, baselineAt: 1.5 },
          { ...good, digest: "AB".repeat(32) },
          { ...good, digest: "ab".repeat(31) },
          { ...good, digest: "" },
          { ...good, digest: undefined },
        ];
        for (const body of refused) {
          let threw = false;
          try {
            sign(body);
          } catch {
            threw = true;
          }
          assert(threw, `refused ${JSON.stringify(body)}`);
        }
      },
    },

    // ── who may sign ───────────────────────────────────────────────────────
    {
      name: "a writer cannot mint a reset, and the refusal writes nothing",
      async run() {
        const dbA = await freshDb();
        const dbB = await freshDb();
        try {
          const { room, keysB } = await sharedRoom(dbA, dbB);
          const keysA = await getDeviceKeys(dbA);

          assertEqual(mayAuthorizeReset(room, DEVICE_B), false, "a writer may not authorise");

          // The minter refuses (an unauthorised reset is a bug, not a refusal),
          // and A's honest key cannot be used to sign as B either.
          await assertRejects(
            () =>
              mintReset(room, keysB, DEVICE_B, {
                sourceRoomId: room.roomId,
                baselineAt: FAST.now,
                digest: DIGEST,
              }),
            "mintReset refuses a device that may not authorise",
          );

          // A forged op — B's body, A's signature — is what a hostile member
          // would send. The verifier finds B's key on the roster and the
          // signature does not match it.
          const forged = {
            kind: "reset",
            roomId: room.roomId,
            signer: DEVICE_B,
            epoch: room.rosterEpoch ?? 1,
            sourceRoomId: room.roomId,
            baselineAt: FAST.now,
            digest: DIGEST,
            sig: await sign(
              keysA.priv,
              controlSignatureInput("reset", room.roomId, DEVICE_B, {
                epoch: room.rosterEpoch ?? 1,
                sourceRoomId: room.roomId,
                baselineAt: FAST.now,
                digest: DIGEST,
              }),
            ),
          };
          const denial = await verifyControlOp(dbA, room.roomId, forged);
          assert(denial !== null, "a signature from the wrong key is refused");
          const outcome = await applyControlOp(dbA, room.roomId, forged);
          assertEqual(outcome.ok, false, "and it is not applied");
          assertEqual((await readRoom(dbA, room.roomId)).reset, undefined, "no reset recorded");
        } finally {
          await disposeDb(dbA);
          await disposeDb(dbB);
        }
      },
    },
    {
      name: "the owner's reset applies once, and a re-delivery is stale",
      async run() {
        const db = await freshDb();
        try {
          const shelf = await shelfWithBackup(db);
          const keys = await getDeviceKeys(db);
          const op = await mintReset(shelf.room, keys, DEVICE_A, {
            sourceRoomId: shelf.roomId,
            baselineAt: 1_700_000,
            digest: DIGEST,
          });
          assertEqual(await verifyControlOp(db, shelf.roomId, op), null, "it verifies");

          const first = await applyControlOp(db, shelf.roomId, op);
          assert(first.ok, `applied: ${first.ok ? "" : first.reason}`);
          const after = await readRoom(db, shelf.roomId);
          assertEqual(after.reset.at, 1_700_000, "the baseline date is recorded");
          assertEqual(after.reset.signer, DEVICE_A, "with its author");
          assertEqual(after.reset.digest, DIGEST, "and the archive it authorised");

          // A reconnect or a second peer re-sending it must not look like a
          // second restore: the notice would multiply and the rows are already
          // there.
          const second = await applyControlOp(db, shelf.roomId, op);
          assertEqual(second.ok, false, "the second delivery is refused");
          assertEqual(second.reason, "stale", "as stale, not as a new event");

          // And it must move FORWARD: an OLDER archive cannot replace a newer
          // baseline, or two restores racing would end in the older one.
          const older = await mintReset(after, keys, DEVICE_A, {
            sourceRoomId: shelf.roomId,
            baselineAt: 1_699_999,
            digest: DIGEST,
          });
          const backwards = await applyControlOp(db, shelf.roomId, older);
          assertEqual(backwards.reason, "stale", "an older baseline is stale too");
        } finally {
          await disposeDb(db);
        }
      },
    },

    // ── the restore itself ─────────────────────────────────────────────────
    {
      name: "restoring replaces the rows, tombstones what the archive lacks, and does not fork",
      async run() {
        const db = await freshDb();
        try {
          const shelf = await shelfWithBackup(db);
          const before = await readRoom(db, shelf.roomId);

          // Work done AFTER the backup: one edited row, one new row, one new
          // location. A restore is chosen for exactly this, so all three must go.
          await executeCommand(
            db,
            {
              cmdId: nextCmd(),
              roomId: shelf.roomId,
              kind: "putItem",
              locationId: shelf.locationId,
              item: {
                name: "Renamed after the backup",
                subtitle: "",
                description: "",
                stock: 1,
                tags: [],
                category: "Books",
                itemType: "book",
                condition: 3,
                itemId: shelf.itemId,
              },
            },
            { deviceId: DEVICE_A, now: () => FAST.now + 5_000 },
          );
          const later = await putItem(db, shelf.roomId, shelf.locationId, {
            name: "Added after the backup",
          });
          const laterLocation = await putLocation(db, shelf.roomId, { name: "Shelf B" });
          const beforeRows = await readRoom(db, shelf.roomId);

          const result = await restoreBackup(
            { bytes: shelf.backup.bytes, password: PASSWORD, roomId: shelf.roomId },
            { db, getDeviceId: async () => DEVICE_A, now: () => FAST.now + 10_000 },
          );

          assert(result.ok, "the restore reports success");
          assertEqual(result.roomId, shelf.roomId, "into the same shelf, no new room");
          assertEqual(result.baselineAt, shelf.backup.manifest.createdAt, "the backup's own date");

          const items = await db.items.where("profileId").equals(shelf.roomId).toArray();
          const hobbit = items.find((item) => item.id === shelf.itemId);
          assertEqual(hobbit.name, "The Hobbit", "the archived row is back, under its id");
          assertEqual(hobbit.deletedAt, null, "and live");
          const added = items.find((item) => item.id === later.rowId);
          assert(typeof added.deletedAt === "number", "the later row is tombstoned");
          assert(result.removed >= 2, `the later item and location count as removed (${result.removed})`);

          const locations = await db.locations.where("profileId").equals(shelf.roomId).toArray();
          const shelfB = locations.find((row) => row.id === laterLocation.rowId);
          assert(typeof shelfB.deletedAt === "number", "so is the later location");
          assertEqual(locations.length, 2, "both location rows are still THERE, as tombstones");

          // Not a fork: the sequence continued, so no later op can collide with
          // an op the room has already seen.
          const after = await readRoom(db, shelf.roomId);
          assert(
            after.nextAuthorSeq > beforeRows.nextAuthorSeq,
            `authorSeq continued (${beforeRows.nextAuthorSeq} → ${after.nextAuthorSeq})`,
          );
          const ops = await db.ops.where("roomId").equals(shelf.roomId).toArray();
          const seqs = ops.map((op) => op.authorSeq);
          assertEqual(
            new Set(seqs).size,
            seqs.length,
            "every op in the room has a distinct authorSeq — no reuse, no hole-punching",
          );

          // The roster and its anchor are NOT touched by a restore: it replaces
          // data, not who may write it.
          assertEqual(
            JSON.stringify(after.roster),
            JSON.stringify(before.roster),
            "the roster is unchanged",
          );
          assertEqual(after.rosterAnchor.sig, before.rosterAnchor.sig, "and so is the anchor");
          assertEqual(after.ownerPub, before.ownerPub, "and the owner");
          assertEqual(after.keyGen, before.keyGen, "no rotation happened");
          assertDeepEqualConsistent(after);

          assertEqual(after.reset.at, shelf.backup.manifest.createdAt, "the reset is recorded");
          assertEqual(after.reset.signer, DEVICE_A, "signed by the owner");
          const outbox = await db.outbox.where("roomId").equals(shelf.roomId).toArray();
          assert(
            outbox.some((entry) => entry.state === "pending"),
            "the baseline waits in the outbox, so a peer can pull it",
          );
        } finally {
          await disposeDb(db);
        }
      },
    },
    {
      name: "a device that may not authorise is refused before a single row changes",
      async run() {
        const dbA = await freshDb();
        const dbB = await freshDb();
        try {
          const { room } = await sharedRoom(dbA, dbB);
          const shelf = await (async () => {
            const location = await putLocation(dbA, room.roomId);
            const item = await putItem(dbA, room.roomId, location.rowId, { name: "The Hobbit" });
            const backup = await exportRoomBackup(dbA, room.roomId, PASSWORD, FAST);
            return { locationId: location.rowId, itemId: item.rowId, backup };
          })();

          // B holds the room key and is on the roster — and is still refused,
          // because a writer may not discard everyone's work.
          const itemsBefore = await dbB.items.count();
          await assertRejects(
            () =>
              restoreBackup(
                { bytes: shelf.backup.bytes, password: PASSWORD, roomId: room.roomId },
                { db: dbB, getDeviceId: async () => DEVICE_B, now: () => FAST.now },
              ),
            "a writer's restore is refused",
          );
          const roomAfter = await readRoom(dbB, room.roomId);
          assertEqual(roomAfter.reset, undefined, "no reset was recorded");
          assertEqual(await dbB.items.count(), itemsBefore, "and no rows appeared");
          assertEqual(
            await dbB.ops.where("roomId").equals(room.roomId).count(),
            0,
            "and no ops were emitted",
          );
        } finally {
          await disposeDb(dbA);
          await disposeDb(dbB);
        }
      },
    },
    {
      name: "a recovery device may restore after the owner is gone",
      async run() {
        const dbA = await freshDb();
        const dbB = await freshDb();
        try {
          const { room } = await sharedRoom(dbA, dbB);
          const named = await nominateRecovery(dbA, room.roomId);
          assertEqual(mayAuthorizeReset(named, DEVICE_B), true, "the flag grants the authority");

          const location = await putLocation(dbA, room.roomId);
          await putItem(dbA, room.roomId, location.rowId, { name: "The Hobbit" });
          const backup = await exportRoomBackup(dbA, room.roomId, PASSWORD, FAST);

          // B's copy of the room must carry the flag: the owner's epoch is what
          // a peer adopts, and without it B would be signing as a plain writer.
          await dbB.meta.put({ key: roomMetaKey(room.roomId), ...named });

          const result = await restoreBackup(
            { bytes: backup.bytes, password: PASSWORD, roomId: room.roomId },
            { db: dbB, getDeviceId: async () => DEVICE_B, now: () => FAST.now + 1_000 },
          );
          assert(result.ok, "the recovery device restored the shelf");
          assertEqual(result.op.signer, DEVICE_B, "and signed the reset itself");

          const after = await readRoom(dbB, room.roomId);
          assertEqual(after.reset.signer, DEVICE_B, "the room records the recovery device");
          assertEqual(after.ownerPub, named.ownerPub, "the owner is still the owner");
          assertEqual(
            after.roster.find((member) => member.deviceId === DEVICE_B).role,
            "writer",
            "a restore does not promote the device that ran it",
          );
          const items = await dbB.items.where("profileId").equals(room.roomId).toArray();
          assertEqual(items.length, 1, "the archived item landed");
          assertEqual(items[0].name, "The Hobbit", "with its fields");
        } finally {
          await disposeDb(dbA);
          await disposeDb(dbB);
        }
      },
    },
    {
      name: "the worker's backup-restore path writes the shelf and reports whether a peer heard",
      async run() {
        const db = await freshDb();
        const host = createWorkerHost({
          db,
          getDeviceId: async () => DEVICE_A,
          ensureOpen: async () => {
            await db.open();
          },
          defaultRelayUrl: RELAY,
        });
        try {
          const shelf = await shelfWithBackup(db);
          await putItem(db, shelf.roomId, shelf.locationId, { name: "Not in the backup" });

          const reply = await host.handle({
            id: 1,
            kind: "backup-restore",
            roomId: shelf.roomId,
            bytes: shelf.backup.bytes,
            password: PASSWORD,
          });
          assert(reply.ok, `the worker accepted the restore: ${JSON.stringify(reply)}`);
          const value = reply.value;
          assertEqual(value.roomId, shelf.roomId, "the same shelf");
          assertEqual(value.notified, false, "no engine, nobody heard yet");
          assertEqual(
            "op" in value,
            false,
            "the signed op is broadcast by the worker, never handed to the tab",
          );
          const items = await db.items.where("profileId").equals(shelf.roomId).toArray();
          assertEqual(items.length, 2, "the archived item and the tombstone it forced");

          // And the refusal the dialog phrases differently.
          const wrong = await host.handle({
            id: 2,
            kind: "backup-restore",
            roomId: shelf.roomId,
            bytes: shelf.backup.bytes,
            password: "not the password",
          });
          assertEqual(wrong.ok, false, "a wrong password is a refusal");
          assertEqual(wrong.error.code, "bad-password", "with its own code, not `internal`");
        } finally {
          host.stop();
          await disposeDb(db);
        }
      },
    },

    // ── the record survives an offline peer ───────────────────────────────
    {
      name: "the reset record keeps its signature, so it can be re-served",
      async run() {
        const db = await freshDb();
        try {
          const shelf = await shelfWithBackup(db);
          await restoreBackup(
            { bytes: shelf.backup.bytes, password: PASSWORD, roomId: shelf.roomId },
            { db, getDeviceId: async () => DEVICE_A, now: () => FAST.now + 1_000 },
          );
          const room = await readRoom(db, shelf.roomId);
          assertEqual(typeof room.reset.sig, "string", "the signature is stored");
          assert(room.reset.sig.length > 0, "and it is not empty");

          // The record must rebuild into an op the PEERS' verifier accepts: if
          // it only round-tripped through `readControlOp`'s shape check, a
          // re-served record could be rejected on arrival and the gap would
          // only look closed.
          const rebuilt = resetRecordOp(room);
          assert(rebuilt !== null, "the record rebuilds into an op");
          assertEqual(rebuilt.kind, "reset", "of the right kind");
          assertEqual(rebuilt.baselineAt, room.reset.at, "with the recorded date");
          assertEqual(
            await verifyControlOp(db, shelf.roomId, rebuilt),
            null,
            "and it verifies against this room exactly as the original did",
          );

          // Tampering with any field must break it: the signature is the whole
          // reason a peer may believe a re-served record.
          const doctored = { ...rebuilt, baselineAt: rebuilt.baselineAt + 1 };
          assert(
            (await verifyControlOp(db, shelf.roomId, doctored)) !== null,
            "a changed date is refused",
          );
          const wrongDigest = { ...rebuilt, digest: "cd".repeat(32) };
          assert(
            (await verifyControlOp(db, shelf.roomId, wrongDigest)) !== null,
            "a changed digest is refused",
          );

          // A record from a version that had no signature cannot be served.
          assertEqual(
            resetRecordOp({ ...room, reset: { ...room.reset, sig: "" } }),
            null,
            "an unsigned record is not re-servable",
          );
        } finally {
          await disposeDb(db);
        }
      },
    },
    {
      name: "a device that was offline during the restore learns who authorised it",
      async run() {
        const dbA = await freshDb();
        const dbB = await freshDb();
        const relay = makeRelay();
        let engineA = null;
        let engineB = null;
        try {
          // ── A: a shelf, a backup, and NO peer anywhere.
          const { room } = await createRoom(
            { relayUrl: RELAY, name: "Shared", type: "personal", avatarEmoji: "🦉" },
            { db: dbA, getDeviceId: async () => DEVICE_A },
          );
          const location = await putLocation(dbA, room.roomId, { name: "Shelf A" });
          await putItem(dbA, room.roomId, location.rowId, { name: "The Hobbit" });
          const backup = await exportRoomBackup(dbA, room.roomId, PASSWORD, FAST);

          // ── B joins while A is the only one connected; A admits it.
          const current = await readRoom(dbA, room.roomId);
          const minted = mintJoinFragment(current);
          assert(minted.ok, `pairable: ${minted.reason ?? ""}`);
          const joined = await joinRoom(minted.fragment, {
            db: dbB,
            getDeviceId: async () => DEVICE_B,
          });
          assert(joined.ok, `joined: ${joined.reason ?? ""}`);
          const keysB = await getDeviceKeys(dbB);
          const keysA = await getDeviceKeys(dbA);
          const admitted = await mintRosterEpoch(current, keysA, DEVICE_A, [
            ...current.roster,
            { deviceId: DEVICE_B, pub: keysB.pub, role: "writer", addedAt: FAST.now },
          ]);
          assert((await applyControlOp(dbA, room.roomId, admitted)).ok, "B is admitted");

          // ── The restore happens with NOBODY connected: the op is authored and
          //    never broadcast, which is exactly the case the old copy had to
          //    apologise for.
          const restored = await restoreBackup(
            { bytes: backup.bytes, password: PASSWORD, roomId: room.roomId },
            { db: dbA, getDeviceId: async () => DEVICE_A, now: () => FAST.now + 1_000 },
          );
          assert(restored.ok, "A restored offline");
          assertEqual((await readRoom(dbB, room.roomId)).reset, undefined, "B knows nothing yet");

          // ── Now they meet.
          engineA = new SyncEngine({
            db: dbA,
            roomId: room.roomId,
            deviceId: DEVICE_A,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          engineB = new SyncEngine({
            db: dbB,
            roomId: room.roomId,
            deviceId: DEVICE_B,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          await engineA.start();
          relay.sockets[0]?.open();
          await settle();
          await engineB.start();
          relay.sockets[1]?.open();
          await settle(1_200);

          const onB = await readRoom(dbB, room.roomId);
          assert(onB.reset !== undefined, "B learned about the baseline from A, not from the wire");
          assertEqual(onB.reset.signer, DEVICE_A, "with the device that authorised it");
          assertEqual(onB.reset.at, restored.baselineAt, "and the date the backup was taken");
          assertEqual(onB.reset.sig, (await readRoom(dbA, room.roomId)).reset.sig, "byte for byte");

          // Idempotence: the answer is only sent when it is NEWER. A second
          // presence cycle must not re-apply anything or keep the wire busy.
          await engineB.stop();
          engineB = new SyncEngine({
            db: dbB,
            roomId: room.roomId,
            deviceId: DEVICE_B,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          await engineB.start();
          relay.sockets[2]?.open();
          await settle(700);
          assertEqual(
            (await readRoom(dbB, room.roomId)).reset.at,
            restored.baselineAt,
            "a second ask changes nothing",
          );
          assertEqual(
            (await readRoom(dbA, room.roomId)).reset.at,
            restored.baselineAt,
            "and A's record is untouched",
          );
        } finally {
          engineA?.stop();
          engineB?.stop();
          await disposeDb(dbA);
          await disposeDb(dbB);
        }
      },
    },

    // ── over the wire: the baseline reaches a peer and wins ────────────────
    {
      name: "two engines: a restore reaches the peer, and the peer's later edit loses",
      async run() {
        const dbA = await freshDb();
        const dbB = await freshDb();
        const relay = makeRelay();
        let engineA = null;
        let engineB = null;
        try {
          // ── A creates the shelf and backs it up.
          const { room } = await createRoom(
            { relayUrl: RELAY, name: "Shared", type: "personal", avatarEmoji: "🦉" },
            { db: dbA, getDeviceId: async () => DEVICE_A },
          );
          const location = await putLocation(dbA, room.roomId);
          await putItem(dbA, room.roomId, location.rowId, { name: "The Hobbit" });
          const backup = await exportRoomBackup(dbA, room.roomId, PASSWORD, FAST);

          // ── B joins the shelf for real (fragment → room, key, pending
          //    membership), and A admits it: the roster has to name B before B
          //    can pull anything, which is what the joiner test proves.
          const current = await readRoom(dbA, room.roomId);
          const minted = mintJoinFragment(current);
          assert(minted.ok, `the shelf must be pairable: ${minted.reason ?? ""}`);
          const joined = await joinRoom(minted.fragment, {
            db: dbB,
            getDeviceId: async () => DEVICE_B,
          });
          assert(joined.ok, `B must be able to join: ${joined.reason ?? ""}`);

          const keysB = await getDeviceKeys(dbB);
          const keysA = await getDeviceKeys(dbA);
          const admitted = await mintRosterEpoch(current, keysA, DEVICE_A, [
            ...current.roster,
            { deviceId: DEVICE_B, pub: keysB.pub, role: "writer", addedAt: FAST.now },
          ]);
          const applied = await applyControlOp(dbA, room.roomId, admitted);
          assert(applied.ok, `B must be admitted: ${applied.reason ?? ""}`);

          engineA = new SyncEngine({
            db: dbA,
            roomId: room.roomId,
            deviceId: DEVICE_A,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          engineB = new SyncEngine({
            db: dbB,
            roomId: room.roomId,
            deviceId: DEVICE_B,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          await engineA.start();
          relay.sockets[0]?.open();
          await settle();
          await engineB.start();
          relay.sockets[1]?.open();
          await settle(900);

          assertEqual((await readRoom(dbB, room.roomId)).roster.length, 2, "B was admitted");
          const bItems = await dbB.items.where("profileId").equals(room.roomId).toArray();
          assertEqual(bItems.length, 1, "B pulled the item");

          // ── B edits AFTER the backup, which is exactly what a restore throws
          //    away: the user chose "back to the backup", not "merge".
          await executeCommand(
            dbB,
            {
              cmdId: nextCmd(),
              roomId: room.roomId,
              kind: "putItem",
              locationId: location.rowId,
              item: {
                name: "Written after the backup",
                subtitle: "",
                description: "",
                stock: 1,
                tags: [],
                category: "Books",
                itemType: "book",
                condition: 3,
                itemId: bItems[0].id,
              },
            },
            { deviceId: DEVICE_B, now: () => FAST.now + 2_000 },
          );
          await settle(400);

          // ── A restores, and broadcasts. The baseline is stamped at RESTORE
          //    time, so it outranks B's edit on HLC and converges everywhere.
          const restored = await restoreBackup(
            { bytes: backup.bytes, password: PASSWORD, roomId: room.roomId },
            { db: dbA, getDeviceId: async () => DEVICE_A, now: () => FAST.now + 10_000 },
          );
          assert(restored.ok, "A restored its own shelf");
          assert(await engineA.sendEnvelope("control", { type: "control-op", op: restored.op }));
          await settle(1_200);

          const onB = await dbB.items.where("profileId").equals(room.roomId).toArray();
          const row = onB.find((item) => item.id === bItems[0].id);
          assert(row, "the row is still there");
          assertEqual(row.name, "The Hobbit", "the peer's later edit lost to the baseline");
          assertEqual(row.deletedAt, null, "and the row is live");
          assertEqual(
            (await readRoom(dbB, room.roomId)).reset?.signer,
            DEVICE_A,
            "B accepted the reset and recorded its author",
          );
          // The reset op is one event in both rooms, not a per-retransmit notice.
          await settle(300);
          assertEqual(
            (await readRoom(dbB, room.roomId)).reset?.at,
            restored.baselineAt,
            "a re-delivery did not move the baseline",
          );
        } finally {
          engineA?.stop();
          engineB?.stop();
          await disposeDb(dbA);
          await disposeDb(dbB);
        }
      },
    },
  ],
};

/** `assertConsistent` returns a list of problems; a restore must add none. */
function assertDeepEqualConsistent(room) {
  const problems = assertConsistent(room);
  assertEqual(problems.length, 0, `the room is consistent: ${problems.join(", ")}`);
}
