/**
 * rosterV2.test.mjs — keys, roles, named recovery and signed admission (§5.10).
 *
 * Roster v1 carried a deviceId and a role, and the only thing that could be
 * checked was the owner's signature over that list. That made three questions
 * unanswerable, and this suite is one test per question:
 *
 *  1. **Who holds the key this epoch names?** — a member now carries `pub`, so
 *     an epoch can be refused when it moves a key (`owner-key-mismatch`), and a
 *     joining device has to PROVE possession with a signed claim before it is
 *     admitted.
 *  2. **What may a manager do?** — `authorizeEpochChange` is a pure function of
 *     the current roster and the proposed one, so every limit is asserted here
 *     rather than inferred from the UI.
 *  3. **What happens when a manager removes a device?** — nothing rotates. The
 *     result says `rotated: false` and the room key is byte-identical
 *     afterwards, because a removal that LOOKS like a revocation is a lie the
 *     user acts on.
 *
 * The last test runs two real engines over the in-memory relay: the owner's
 * challenge, the joiner's claim, the owner-signed epoch and both rosters, with
 * no scripted socket anywhere.
 */

import { applyControlOp, mintRosterEpoch } from "../../src/lib/control.ts";
import { controlSignatureInput } from "../../src/lib/canonical.ts";
import { getDeviceKeys, sign } from "../../src/lib/keys.ts";
import { mintJoinFragment } from "../../src/lib/pairing.ts";
import {
  assertConsistent,
  canManage,
  checkMembers,
  mayAuthorizeReset,
  mintEpoch,
  mintRosterClaim,
  mintRosterNonce,
  readRosterClaim,
  verifyEpoch,
  verifyRosterClaim,
} from "../../src/lib/roster.ts";
import { readRoom } from "../../src/lib/roomMeta.ts";
import {
  admitDevice,
  createRoom,
  joinRoom,
  removeMember,
  setMemberName,
  setMemberRole,
} from "../../src/lib/rooms.ts";
import { getDeviceName } from "../../src/lib/deviceName.ts";
import { SyncEngine } from "../../src/lib/sync.ts";
import { assert, assertDeepEqual, assertEqual, assertRejects } from "../lib/assert.mjs";
import { disposeDb, freshDb, withDb } from "../lib/db.mjs";
import { DEVICE_A, DEVICE_B, pubFor } from "../lib/fixtures.mjs";
import { makeRelay } from "../lib/relay.mjs";

const RELAY = "ws://relay.test/ws";
const WALL = 1_700_000_000_000;
const DEVICE_C = "dev-c";

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

function seqRandom(seed) {
  return (bytes) => {
    const out = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i += 1) out[i] = (seed + i * 11 + 5) % 256;
    return out;
  };
}

function deps(db, deviceId, seed = 1, keys = undefined) {
  return {
    db,
    getDeviceId: async () => deviceId,
    now: () => WALL,
    random: seqRandom(seed),
    ...(keys === undefined ? {} : { keys }),
  };
}

/** An owner room on A, through the real create path. */
async function ownerRoom(db) {
  const { room } = await createRoom(
    { relayUrl: RELAY, name: "Mine", type: "personal", avatarEmoji: "🦉" },
    deps(db, DEVICE_A),
  );
  return room;
}

/**
 * A room with A (owner), B (manager) and C (writer), plus B's and C's real
 * keys. Built through the signing path, not by writing a roster: the fixture
 * has to be something the code would accept, or every assertion below is about
 * a record no other code could produce.
 */
async function managedRoom(db) {
  const keysA = await getDeviceKeys(db);

  const bDb = await freshDb();
  const cDb = await freshDb();
  const keysB = await getDeviceKeys(bDb);
  const keysC = await getDeviceKeys(cDb);

  const room = await ownerRoom(db);
  const promoted = await mintRosterEpoch(room, keysA, DEVICE_A, [
    ...room.roster,
    { deviceId: DEVICE_B, pub: keysB.pub, role: "manager", addedAt: WALL },
    { deviceId: DEVICE_C, pub: keysC.pub, role: "writer", addedAt: WALL },
  ]);
  const applied = await applyControlOp(db, room.roomId, promoted);
  assert(applied.ok, `the fixture roster must apply: ${applied.reason ?? ""}`);

  return {
    room: await readRoom(db, room.roomId),
    keysA,
    keysB,
    keysC,
    cleanup: async () => {
      await disposeDb(bDb);
      await disposeDb(cDb);
    },
  };
}

export default {
  name: "roster v2 — keys, roles, recovery and signed admission (§5.10)",
  tests: [
    // ── the member record ─────────────────────────────────────────────────
    {
      name: "a member without a key cannot be signed",
      async run() {
        const base = { deviceId: "d1", pub: pubFor("d1"), role: "owner", addedAt: 0 };
        const encode = (members) =>
          controlSignatureInput("roster-epoch", "r", "d1", { epoch: 2, members });

        // The good case, so the refusals below are about the field under test.
        encode([base]);

        const cases = [
          ["no pub at all", [{ ...base, pub: undefined }]],
          ["an empty pub", [{ ...base, pub: "" }]],
          ["a role that is not v2's", [{ ...base, role: "member" }]],
          ["a duplicate device", [base, { ...base, pub: pubFor("d1b") }]],
          ["a non-boolean recovery", [{ ...base, recovery: "yes" }]],
          ["a fractional addedAt", [{ ...base, addedAt: 1.5 }]],
        ];
        for (const [label, members] of cases) {
          let threw = false;
          try {
            encode(members);
          } catch {
            threw = true;
          }
          assert(threw, `refused: ${label}`);
        }

        // Added fields and their ORDER still do not matter: the roster is a set.
        const two = [
          { deviceId: "d2", pub: pubFor("d2"), role: "reader", addedAt: 3, recovery: true },
          base,
        ];
        assertDeepEqual(
          [...encode(two)],
          [...encode([...two].reverse())],
          "member order never changes the signed bytes",
        );
      },
    },
    {
      name: "checkMembers names each structural fault, so a caller never guesses",
      async run() {
        const owner = { deviceId: "d1", pub: pubFor("d1"), role: "owner", addedAt: 0 };
        assertEqual(checkMembers([owner]), null, "valid");
        assertEqual(checkMembers([{ ...owner, pub: undefined }]), "bad-member", "no key");
        assertEqual(checkMembers([{ ...owner, role: "member" }]), "bad-member", "retired role");
        assertEqual(checkMembers([owner, { ...owner }]), "bad-member", "duplicate id");
        assertEqual(checkMembers([owner, { ...owner, deviceId: "d2" }]), "no-owner", "two owners");
        assertEqual(
          checkMembers([{ ...owner, role: "writer" }]),
          "no-owner",
          "and zero",
        );
        assertEqual(checkMembers([]), "no-owner", "an empty roster has no owner");
      },
    },
    {
      name: "mintEpoch refuses to sign an owner row that is not the signer",
      async run() {
        await withDb(async (db) => {
          const keys = await getDeviceKeys(db);
          await assertRejects(
            () =>
              mintEpoch("room-1", { deviceId: DEVICE_A, pub: keys.pub, priv: keys.priv }, 1, [
                { deviceId: DEVICE_A, pub: pubFor(DEVICE_A), role: "owner", addedAt: 0 },
              ]),
            "the owner row carries another key",
          );
          await assertRejects(
            () =>
              mintEpoch("room-1", { deviceId: DEVICE_B, pub: keys.pub, priv: keys.priv }, 1, [
                { deviceId: DEVICE_A, pub: keys.pub, role: "owner", addedAt: 0 },
              ]),
            "the owner row names another device",
          );
          await assertRejects(
            () =>
              mintEpoch("room-1", { deviceId: DEVICE_A, pub: keys.pub, priv: keys.priv }, 0, [
                { deviceId: DEVICE_A, pub: keys.pub, role: "owner", addedAt: 0 },
              ]),
            "epoch 0",
          );
        });
      },
    },
    {
      name: "a signed epoch covers the role, the key and the recovery flag",
      async run() {
        await withDb(async (db) => {
          const keys = await getDeviceKeys(db);
          const members = [
            { deviceId: DEVICE_A, pub: keys.pub, role: "owner", addedAt: 0 },
            { deviceId: DEVICE_B, pub: pubFor(DEVICE_B), role: "writer", addedAt: 1 },
          ];
          const epoch = await mintEpoch(
            "room-1",
            { deviceId: DEVICE_A, pub: keys.pub, priv: keys.priv },
            2,
            members,
          );
          assertEqual(
            await verifyEpoch("room-1", keys.pub, DEVICE_A, epoch),
            null,
            "the honest epoch verifies",
          );

          const variants = [
            ["a promoted role", [{ ...members[1], role: "manager" }]],
            ["a different key", [{ ...members[1], pub: pubFor("other") }]],
            ["a flipped recovery flag", [{ ...members[1], recovery: true }]],
            ["a dropped member", []],
          ];
          for (const [label, replaced] of variants) {
            const tampered = {
              ...epoch,
              members: [members[0], ...replaced].map((member, index) => ({ ...member, addedAt: index })),
            };
            assertEqual(
              await verifyEpoch("room-1", keys.pub, DEVICE_A, tampered),
              "bad-sig",
              `refused: ${label}`,
            );
          }

          const movedKey = {
            ...epoch,
            members: [{ ...members[0], pub: pubFor("swapped") }, members[1]],
          };
          assertEqual(
            await verifyEpoch("room-1", keys.pub, DEVICE_A, movedKey),
            "owner-key-mismatch",
            "an owner row with another key is refused before the signature",
          );
        });
      },
    },
    // ── authority ─────────────────────────────────────────────────────────
    {
      name: "the owner may grant a manager role and a recovery flag",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysA, keysB, keysC } = fixture;
            const withRecovery = await mintRosterEpoch(room, keysA, DEVICE_A, [
              ...room.roster,
              { deviceId: "dev-d", pub: pubFor("dev-d"), role: "reader", addedAt: WALL, recovery: true },
            ]);
            const applied = await applyControlOp(db, room.roomId, withRecovery);
            assert(applied.ok, `applied: ${applied.reason ?? ""}`);
            const after = await readRoom(db, room.roomId);
            const byId = (id) => after.roster.find((member) => member.deviceId === id);
            assertEqual(byId(DEVICE_B).role, "manager", "B is a manager");
            assertEqual(byId(DEVICE_C).role, "writer", "C is a writer");
            assertEqual(byId("dev-d").recovery, true, "and the flag is recorded");
            assertEqual(byId(DEVICE_A).pub, keysA.pub, "the owner's key is untouched");
            assert(keysB.pub !== keysC.pub, "the fixture's keys are distinct");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "a manager may add a writer, and the epoch verifies against the manager's key",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysB } = fixture;
            const op = await mintRosterEpoch(room, keysB, DEVICE_B, [
              ...room.roster,
              { deviceId: "dev-e", pub: pubFor("dev-e"), role: "reader", addedAt: WALL },
            ]);
            assertEqual(op.signer, DEVICE_B, "signed by the manager");
            const applied = await applyControlOp(db, room.roomId, op);
            assert(applied.ok, `applied: ${applied.reason ?? ""}`);
            const after = await readRoom(db, room.roomId);
            assertEqual(after.roster.length, 4, "the new reader joined");
            assertEqual(
              after.roster.find((member) => member.deviceId === "dev-e").role,
              "reader",
              "with the role the manager gave it",
            );
            assertEqual(after.rosterEpoch, 3, "one epoch forward (the fixture applied 2)");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "a manager cannot promote, move a key, flip recovery, or touch a manager",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysB, keysC } = fixture;
            const asManager = (members) => mintRosterEpoch(room, keysB, DEVICE_B, members);
            const without = (id) => room.roster.filter((member) => member.deviceId !== id);
            const withChanged = (id, change) =>
              room.roster.map((member) =>
                member.deviceId === id ? { ...member, ...change } : member,
              );

            const attempts = [
              ["add a second manager", [...room.roster, { deviceId: "dev-m", pub: pubFor("dev-m"), role: "manager", addedAt: WALL }]],
              ["add a recovery device", [...room.roster, { deviceId: "dev-r", pub: pubFor("dev-r"), role: "writer", addedAt: WALL, recovery: true }]],
              ["remove the other manager", without(DEVICE_B)],
              ["move the owner's key", withChanged(DEVICE_A, { pub: keysC.pub })],
              ["move a writer's key", withChanged(DEVICE_C, { pub: pubFor("swapped") })],
              ["flip a writer's recovery flag", withChanged(DEVICE_C, { recovery: true })],
              ["demote itself to writer", withChanged(DEVICE_B, { role: "writer" })],
              ["promote a writer to manager", withChanged(DEVICE_C, { role: "manager" })],
            ];
            for (const [label, members] of attempts) {
              await assertRejects(() => asManager(members), `refused at the mint: ${label}`);
            }

            // And the same list, signed by hand, is refused at APPLY — the mint
            // is a convenience, the apply path is the gate.
            const smuggled = {
              kind: "roster-epoch",
              roomId: room.roomId,
              signer: DEVICE_B,
              epoch: (room.rosterEpoch ?? 1) + 1,
              members: withChanged(DEVICE_C, { role: "manager" }),
              sig: await sign(
                keysB.priv,
                controlSignatureInput("roster-epoch", room.roomId, DEVICE_B, {
                  epoch: (room.rosterEpoch ?? 1) + 1,
                  members: withChanged(DEVICE_C, { role: "manager" }),
                }),
              ),
            };
            const refused = await applyControlOp(db, room.roomId, smuggled);
            assertEqual(refused.ok, false, "a hand-signed promotion is refused");
            assertEqual(refused.reason, "not-authorized", "because a manager may not promote");
            const after = await readRoom(db, room.roomId);
            assertEqual(after.rosterEpoch, 2, "and nothing moved (the fixture's head)");
            assertEqual(
              after.roster.find((member) => member.deviceId === DEVICE_C).role,
              "writer",
              "C is still a writer",
            );
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "a writer's signature is valid and still carries no authority",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysC } = fixture;
            const epoch = (room.rosterEpoch ?? 1) + 1;
            const members = [...room.roster, { deviceId: "dev-x", pub: pubFor("dev-x"), role: "writer", addedAt: WALL }];
            const op = {
              kind: "roster-epoch",
              roomId: room.roomId,
              signer: DEVICE_C,
              epoch,
              members,
              sig: await sign(
                keysC.priv,
                controlSignatureInput("roster-epoch", room.roomId, DEVICE_C, { epoch, members }),
              ),
            };
            const refused = await applyControlOp(db, room.roomId, op);
            assertEqual(refused.ok, false, "refused");
            assertEqual(refused.reason, "not-authorized", "a writer may not change the roster");
            assertEqual((await readRoom(db, room.roomId)).roster.length, 3, "nothing changed");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "a manager's removal takes the device off the list and leaves the key alone",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysB, keysC } = fixture;
            const before = await readRoom(db, room.roomId);
            const removed = await removeMember(room.roomId, DEVICE_C, deps(db, DEVICE_B, 1, keysB));
            assert(removed.ok, `removed: ${removed.reason ?? ""}`);
            assertEqual(removed.rotated, false, "the result says no rotation happened");
            assertEqual(removed.op.signer, DEVICE_B, "signed by the manager");
            const after = await readRoom(db, room.roomId);
            assertEqual(after.roster.length, 2, "the writer is gone");
            assertEqual(after.rosterEpoch, 3, "the epoch moved");
            assertEqual(after.keyGen, before.keyGen, "the generation did NOT");
            assertEqual(after.roomKey, before.roomKey, "and the key is byte-identical");
            assertEqual(removed.room.roomKey, before.roomKey, "as the result reports it");
            assert(
              keysC.pub.length > 0,
              "the removed device still holds a key that opens this room — that is the point",
            );
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "a manager cannot remove a manager, the owner, or a recovery device",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysA, keysB } = fixture;
            assertEqual(
              (await removeMember(room.roomId, DEVICE_B, deps(db, DEVICE_B, 1, keysB))).reason,
              "not-authorized",
              "a manager cannot remove itself through this path (that is leave)",
            );
            assertEqual(
              (await removeMember(room.roomId, DEVICE_A, deps(db, DEVICE_B, 1, keysB))).reason,
              "cannot-remove-the-manager",
              "the owner is never a manager's to remove",
            );

            // Give C the recovery flag, then try to remove it as the manager.
            const granted = await mintRosterEpoch(room, keysA, DEVICE_A, [
              ...room.roster.map((member) =>
                member.deviceId === DEVICE_C ? { ...member, recovery: true } : member,
              ),
            ]);
            assert((await applyControlOp(db, room.roomId, granted)).ok, "the flag was granted");
            const fresh = await readRoom(db, room.roomId);
            assertEqual(
              (await removeMember(fresh.roomId, DEVICE_C, deps(db, DEVICE_B, 1, keysB))).reason,
              "cannot-remove-the-manager",
              "a recovery device is the owner's decision",
            );
            assert(
              fresh.roster.some((member) => member.deviceId === DEVICE_B && member.role === "manager"),
              "the manager is still a manager",
            );
            assert(keysB.pub !== keysA.pub, "the two keys are distinct");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "the owner may remove a manager, still without rotating",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room } = fixture;
            const before = await readRoom(db, room.roomId);
            const removed = await removeMember(room.roomId, DEVICE_B, deps(db, DEVICE_A));
            assert(removed.ok, `removed: ${removed.reason ?? ""}`);
            assertEqual(removed.rotated, false, "removeMember never rotates");
            const after = await readRoom(db, room.roomId);
            assertEqual(after.keyGen, before.keyGen, "generation unchanged");
            assertEqual(after.roster.length, 2, "the manager is off the list");
            assertEqual(after.roster.find((m) => m.deviceId === DEVICE_A).role, "owner", "the owner remains");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    {
      name: "canManage and mayAuthorizeReset are separate questions",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysA } = fixture;
            const granted = await mintRosterEpoch(room, keysA, DEVICE_A, [
              ...room.roster.map((member) =>
                member.deviceId === "dev-c" ? { ...member, recovery: true } : member,
              ),
            ]);
            assert((await applyControlOp(db, room.roomId, granted)).ok, "granted");
            const current = await readRoom(db, room.roomId);

            assertEqual(canManage(current, DEVICE_A), true, "the owner may manage");
            assertEqual(canManage(current, DEVICE_B), true, "a manager may manage");
            assertEqual(canManage(current, DEVICE_C), false, "a writer may not");
            assertEqual(canManage(current, "stranger"), false, "a stranger may not");
            assertEqual(mayAuthorizeReset(current, DEVICE_A), true, "the owner may restore");
            assertEqual(mayAuthorizeReset(current, DEVICE_C), true, "a recovery device may restore");
            assertEqual(mayAuthorizeReset(current, DEVICE_B), false, "a manager may NOT");
            assertEqual(mayAuthorizeReset(current, "stranger"), false, "and neither may a stranger");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    // ── the claim ─────────────────────────────────────────────────────────
    {
      name: "a roster claim proves possession, and nothing else",
      async run() {
        await withDb(async (db) => {
          const keys = await getDeviceKeys(db);
          const room = await ownerRoom(db);
          const nonce = mintRosterNonce((bytes) => seqRandom(3)(bytes));
          const claim = await mintRosterClaim(room, keys, DEVICE_A, nonce);

          assertEqual(claim.kind, "roster-claim", "a typed claim");
          assertEqual(claim.pub, keys.pub, "carrying the key it proves");
          assertEqual(await verifyRosterClaim(claim), true, "and the proof holds");

          assertEqual(
            await verifyRosterClaim({ ...claim, nonce: "another-nonce" }),
            false,
            "the nonce is inside the signature",
          );
          assertEqual(
            await verifyRosterClaim({ ...claim, epoch: claim.epoch + 1 }),
            false,
            "and so is the epoch",
          );
          assertEqual(
            await verifyRosterClaim({ ...claim, deviceId: "somebody-else" }),
            false,
            "and the device id",
          );
          // Pointing the claim at another key is not a re-signature: the key is
          // in the bytes, so the old signature no longer verifies.
          assertEqual(
            await verifyRosterClaim({ ...claim, pub: pubFor("attacker") }),
            false,
            "a claim cannot be re-aimed at another key",
          );
        });
      },
    },
    {
      name: "readRosterClaim refuses every malformed claim",
      async run() {
        const good = {
          kind: "roster-claim",
          roomId: "r",
          deviceId: "d",
          pub: pubFor("d"),
          epoch: 2,
          nonce: "n",
          sig: "s",
        };
        assert(readRosterClaim(good), "the good shape is accepted");
        for (const bad of [
          null,
          {},
          "claim",
          { ...good, kind: "control-op" },
          { ...good, epoch: 0 },
          { ...good, epoch: 1.5 },
          { ...good, nonce: "" },
          { ...good, deviceId: "" },
          { ...good, pub: "" },
          { ...good, sig: "" },
        ]) {
          assertEqual(readRosterClaim(bad), null, `refused ${JSON.stringify(bad)}`);
        }
      },
    },
    {
      name: "admitDevice refuses to substitute a key for a known id",
      async run() {
        await withDb(async (db) => {
          const room = await ownerRoom(db);
          const first = await admitDevice(
            room.roomId,
            { deviceId: DEVICE_B, pub: pubFor(DEVICE_B) },
            deps(db, DEVICE_A),
          );
          assert(first.ok, `admitted: ${first.reason ?? ""}`);

          const substituted = await admitDevice(
            room.roomId,
            { deviceId: DEVICE_B, pub: pubFor("attacker") },
            deps(db, DEVICE_A),
          );
          assertEqual(substituted.ok, false, "refused");
          assertEqual(substituted.reason, "key-mismatch", "never a silent key update");
          const after = await readRoom(db, room.roomId);
          assertEqual(
            after.roster.find((member) => member.deviceId === DEVICE_B).pub,
            pubFor(DEVICE_B),
            "the first key is still the one on the roster",
          );
          assertEqual(after.roster.length, 2, "and no third member appeared");
        });
      },
    },
    {
      name: "a member a manager adds starts as a plain writer with no recovery flag",
      async run() {
        await withDb(async (db) => {
          const fixture = await managedRoom(db);
          try {
            const { room, keysB } = fixture;
            const added = await admitDevice(
              room.roomId,
              { deviceId: "dev-f", pub: pubFor("dev-f") },
              deps(db, DEVICE_B, 1, keysB),
            );
            assert(added.ok, `admitted: ${added.reason ?? ""}`);
            const member = added.room.roster.find((entry) => entry.deviceId === "dev-f");
            assertEqual(member.role, "writer", "the least authority that can write");
            assertEqual(member.recovery, undefined, "and no recovery flag");
            assertEqual(added.op.signer, DEVICE_B, "signed by the manager");
          } finally {
            await fixture.cleanup();
          }
        });
      },
    },
    // ── end to end: challenge → claim → epoch ─────────────────────────────
    {
      name: "two engines: the joiner proves its key and both rosters agree",
      async run() {
        const ownerDb = await freshDb();
        const joinerDb = await freshDb();
        const relay = makeRelay();
        let a = null;
        let b = null;
        try {
          const { room } = await createRoom(
            { relayUrl: RELAY, name: "Mine", type: "personal", avatarEmoji: "🦉" },
            { db: ownerDb, getDeviceId: async () => DEVICE_A },
          );
          const minted = mintJoinFragment(room);
          assert(minted.ok, "the room is pairable");
          const joined = await joinRoom(minted.fragment, {
            db: joinerDb,
            getDeviceId: async () => DEVICE_B,
          });
          assert(joined.ok, `joined: ${joined.reason ?? ""}`);
          const joinerKeys = await getDeviceKeys(joinerDb);

          a = new SyncEngine({
            db: ownerDb,
            roomId: room.roomId,
            deviceId: DEVICE_A,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          b = new SyncEngine({
            db: joinerDb,
            roomId: room.roomId,
            deviceId: DEVICE_B,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });

          await a.start();
          relay.sockets[0]?.open();
          await settle();
          await b.start();
          relay.sockets[1]?.open();
          // The handshake is one sealed round-trip on top of catch-up, so this
          // waits longer than the plain convergence tests.
          await settle(900);

          const ownerSide = await readRoom(ownerDb, room.roomId);
          const joinerSide = await readRoom(joinerDb, room.roomId);
          const joinerMember = ownerSide.roster.find((member) => member.deviceId === DEVICE_B);
          assert(joinerMember, "the owner admitted the joiner");
          assertEqual(joinerMember.pub, joinerKeys.pub, "with the key the joiner proved");
          assertEqual(joinerMember.role, "writer", "as a writer");
          assertEqual(ownerSide.roster.length, 2, "two devices on the owner's list");
          assertEqual(joinerSide.roster.length, 2, "and two on the joiner's");
          assertEqual(
            joinerSide.roster.find((member) => member.deviceId === DEVICE_B).pub,
            joinerKeys.pub,
            "the joiner's own roster names its key",
          );
          assertDeepEqual(assertConsistent(ownerSide), [], "owner: chain and roster agree");
          assertDeepEqual(assertConsistent(joinerSide), [], "joiner: chain and roster agree");
          assertEqual(
            canManage(joinerSide, DEVICE_A),
            true,
            "the owner is the manager of its own room",
          );
        } finally {
          a?.stop();
          b?.stop();
          await disposeDb(ownerDb);
          await disposeDb(joinerDb);
        }
      },
    },

    // ── role edits ────────────────────────────────────────────────────────
    {
      name: "the owner sets any role, and a manager can only flip writer↔reader",
      async run() {
        const db = await freshDb();
        const built = await managedRoom(db);
        try {
          // Manager (B): flipping a PLAIN writer to reader is inside its remit…
          const flipped = await setMemberRole(
            built.room.roomId,
            DEVICE_C,
            { role: "reader" },
            { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
          );
          assert(flipped.ok, `the manager demotes a plain member: ${flipped.ok ? "" : flipped.reason}`);
          assertEqual(
            flipped.room.roster.find((member) => member.deviceId === DEVICE_C).role,
            "reader",
            "and the roster says reader",
          );

          // …and the owner may then lift it all the way to manager.
          const promoted = await setMemberRole(
            built.room.roomId,
            DEVICE_C,
            { role: "manager" },
            { db, getDeviceId: async () => DEVICE_A, keys: built.keysA },
          );
          assert(promoted.ok, `the owner promotes C: ${promoted.ok ? "" : promoted.reason}`);
          assert(promoted.op !== null, "and it is an epoch to broadcast");
          assertEqual(promoted.op.epoch, (flipped.room.rosterEpoch ?? 1) + 1, "one epoch forward");
          assertEqual(
            promoted.room.roster.find((member) => member.deviceId === DEVICE_C).role,
            "manager",
            "the roster carries it",
          );

          // A manager cannot touch another manager at all.
          const peerManager = await setMemberRole(
            built.room.roomId,
            DEVICE_C,
            { role: "writer" },
            { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
          );
          assertEqual(peerManager.ok, false, "a manager never edits a manager");

          // …but a manager cannot hand out the manager role, touch another
          // manager, or set the recovery flag. Each is refused, and none of the
          // refusals writes anything.
          const before = await readRoom(db, built.room.roomId);
          const refusals = [
            [
              "promote to manager",
              () =>
                setMemberRole(
                  built.room.roomId,
                  DEVICE_C,
                  { role: "manager" },
                  { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
                ),
            ],
            [
              "touch the owner row",
              () =>
                setMemberRole(
                  built.room.roomId,
                  DEVICE_A,
                  { role: "writer" },
                  { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
                ),
            ],
            [
              "flip the recovery flag",
              () =>
                setMemberRole(
                  built.room.roomId,
                  DEVICE_C,
                  { role: "reader", recovery: true },
                  { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
                ),
            ],
          ];
          for (const [label, run] of refusals) {
            const refused = await run();
            assertEqual(refused.ok, false, `refused: a manager may not ${label}`);
          }
          const after = await readRoom(db, built.room.roomId);
          assertEqual(after.rosterEpoch, before.rosterEpoch, "no epoch was minted by a refusal");

          // The owner CAN set the recovery flag, and CANNOT move the owner row.
          const recovery = await setMemberRole(
            built.room.roomId,
            DEVICE_C,
            { role: "reader", recovery: true },
            { db, getDeviceId: async () => DEVICE_A, keys: built.keysA },
          );
          assert(recovery.ok, "the owner grants recovery");
          assertEqual(
            recovery.room.roster.find((member) => member.deviceId === DEVICE_C).recovery,
            true,
            "the flag is on the row",
          );
          const transfer = await setMemberRole(
            built.room.roomId,
            DEVICE_A,
            { role: "writer" },
            { db, getDeviceId: async () => DEVICE_A, keys: built.keysA },
          );
          assertEqual(transfer.ok, false, "the owner cannot demote itself from a dropdown");
          const selfRole = await setMemberRole(
            built.room.roomId,
            DEVICE_B,
            { role: "writer" },
            { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
          );
          assertEqual(selfRole.ok, false, "and nobody edits their own role");
        } finally {
          await built.cleanup();
          await disposeDb(db);
        }
      },
    },

    // ── names ─────────────────────────────────────────────────────────────
    {
      name: "a name is signed, renameable by its own device, and visible to everyone",
      async run() {
        const db = await freshDb();
        const writerDb = await freshDb();
        const built = await managedRoom(db);
        try {
          // The creator's own name is in the anchor: the first thing a joiner
          // sees is a name, not eight characters of a UUID. On a device nobody
          // has named, that is the platform default.
          assertEqual(
            built.room.roster.find((member) => member.deviceId === DEVICE_A).name,
            await getDeviceName(db),
            "the anchor names the device that signed it",
          );

          const named = await setMemberName(
            built.room.roomId,
            DEVICE_C,
            "  Cara's   Pixel ",
            { db, getDeviceId: async () => DEVICE_A, keys: built.keysA },
          );
          assert(named.ok, `the owner names a member: ${named.ok ? "" : named.reason}`);
          assert(named.op !== null, "as an epoch");
          assertEqual(
            named.room.roster.find((member) => member.deviceId === DEVICE_C).name,
            "Cara's Pixel",
            "normalized once, on the way in",
          );
          // The signature covers the name: tampering with it fails verification.
          const tampered = {
            ...named.op,
            members: named.op.members.map((member) =>
              member.deviceId === DEVICE_C ? { ...member, name: "Someone Else" } : member,
            ),
          };
          const ownerPub = built.room.roster.find((member) => member.role === "owner").pub;
          const verdict = await verifyEpoch(built.room.roomId, ownerPub, DEVICE_A, tampered);
          assertEqual(verdict, "bad-sig", "a name nobody signed does not verify");

          // A manager may rename a plain member, not the owner.
          const byManager = await setMemberName(
            built.room.roomId,
            DEVICE_C,
            "Cara's work phone",
            { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
          );
          assert(byManager.ok, "a manager renames a writer");
          const overOwner = await setMemberName(
            built.room.roomId,
            DEVICE_A,
            "not my name",
            { db, getDeviceId: async () => DEVICE_B, keys: built.keysB },
          );
          assertEqual(overOwner.ok, false, "but not the owner");

          // A writer naming ITSELF is allowed even though it cannot sign an
          // epoch: the name is stored locally, and the reply says so honestly.
          const roomForWriter = { ...(await readRoom(db, built.room.roomId)) };
          const { writeRoom } = await import("../../src/lib/roomMeta.ts");
          await writeRoom(writerDb, roomForWriter);
          const selfNamed = await setMemberName(
            built.room.roomId,
            DEVICE_C,
            "Cara",
            { db: writerDb, getDeviceId: async () => DEVICE_C, keys: built.keysC },
          );
          assert(selfNamed.ok, "a writer names itself");
          assertEqual(selfNamed.op, null, "without an epoch to broadcast");
          assertEqual(
            await getDeviceName(writerDb),
            "Cara",
            "and the device remembers what it calls itself",
          );

          // The bounds are real: an empty name and a 49-character one both fail.
          const empty = await setMemberName(built.room.roomId, DEVICE_C, "   ", {
            db,
            getDeviceId: async () => DEVICE_A,
            keys: built.keysA,
          });
          assertEqual(empty.ok, false, "an empty name is refused");
          const long = await setMemberName(built.room.roomId, DEVICE_C, "x".repeat(49), {
            db,
            getDeviceId: async () => DEVICE_A,
            keys: built.keysA,
          });
          assertEqual(long.ok, false, "and so is one over the bound");
        } finally {
          await built.cleanup();
          await disposeDb(db);
          await disposeDb(writerDb);
        }
      },
    },
    {
      name: "the claim carries the joiner's name into the owner-signed epoch",
      async run() {
        const db = await freshDb();
        try {
          const room = await ownerRoom(db);
          const keys = await getDeviceKeys(db);
          const nonce = mintRosterNonce(seqRandom(7));

          const claim = await mintRosterClaim(room, keys, DEVICE_B, nonce, "  Renako's  iPhone ");
          assertEqual(claim.name, "Renako's iPhone", "normalized before it is signed");
          assert(await verifyRosterClaim(claim), "the name is inside the signature");
          assertEqual(
            await verifyRosterClaim({ ...claim, name: "Somebody Else" }),
            false,
            "changing it breaks the proof",
          );
          assertDeepEqual(
            readRosterClaim(claim),
            claim,
            "a claim survives the read the receiver runs",
          );

          const admitted = await admitDevice(
            room.roomId,
            { deviceId: DEVICE_B, pub: keys.pub, name: claim.name },
            { db, getDeviceId: async () => DEVICE_A, keys },
          );
          assert(admitted.ok, `admission: ${admitted.ok ? "" : admitted.reason}`);
          assertEqual(
            admitted.room.roster.find((member) => member.deviceId === DEVICE_B).name,
            "Renako's iPhone",
            "the owner copies the signed name into the epoch",
          );
          assertDeepEqual(assertConsistent(admitted.room), [], "chain and roster agree");
        } finally {
          await disposeDb(db);
        }
      },
    },
  ],
};

