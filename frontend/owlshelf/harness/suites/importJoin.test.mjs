/**
 * importJoin.test.mjs — can a SECOND device pull an imported shelf?
 *
 * The report this exists for: a shelf is exported, loaded on another device,
 * a third device is added — and only the importing device ever sees the rows.
 *
 * The `load` path re-roots a room (fresh id, fresh key, locally signed anchor)
 * and re-materialises every row as a baseline op so that "a device that joins
 * the NEW room can pull the whole shelf" (backupImport.ts, asserted there).
 * That assertion stops at the database. This suite runs the network path: two
 * real engines over the in-memory relay, one join fragment, and the joiner's
 * rows as the outcome.
 */

import { exportRoomBackup } from "../../src/lib/backupExport.ts";
import { importBackup } from "../../src/lib/backupImport.ts";
import { executeCommand } from "../../src/lib/cmd.ts";
import { mintJoinFragment } from "../../src/lib/pairing.ts";
import { readRoom } from "../../src/lib/roomMeta.ts";
import { createRoom, joinRoom } from "../../src/lib/rooms.ts";
import { assertConsistent } from "../../src/lib/roster.ts";
import { SyncEngine } from "../../src/lib/sync.ts";
import { SyncRuntime } from "../../src/lib/syncRuntime.ts";
import { createWorkerClient, localTransport } from "../../src/lib/worker/client.ts";
import { createWorkerHost } from "../../src/lib/worker/host.ts";
import { assert, assertDeepEqual, assertEqual } from "../lib/assert.mjs";
import { disposeDb, freshDb } from "../lib/db.mjs";
import { makeRelay } from "../lib/relay.mjs";
import { TEST_ORIGIN, startRelay } from "../integration/relay.mjs";
import { relaySocketFactory } from "../integration/socket.mjs";

const RELAY = "ws://relay.test/ws";
const DEVICE_A = "imp-source";
const DEVICE_B = "imp-restorer";
const DEVICE_C = "imp-joiner";
const PASSWORD = "correct horse battery staple";
const FAST = { iterations: 1_000, now: 1_700_000_000_000 };
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

/** A frame's routing fields, for the wire trace in the diagnostics. */
function brief(data) {
  try {
    const frame = JSON.parse(typeof data === "string" ? data : String(data));
    const bits = [frame.type, frame.kind, frame.hash, frame.roomId && String(frame.roomId).slice(0, 18), frame.to && String(frame.to).slice(0, 8)]
      .filter((part) => typeof part === "string" && part !== "");
    return bits.join("/");
  } catch {
    return "?";
  }
}

let counter = 0;
const nextCmd = () => `imp-${++counter}`;

export default {
  name: "import → join — a joined device pulls the loaded shelf (7a regression)",
  tests: [
    {
      name: "a device that joins an imported shelf receives its rows",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        const third = await freshDb();
        const relay = makeRelay();
        let b = null;
        let c = null;
        try {
          // ── source shelf: one location, one item
          const { room } = await (await import("../../src/lib/rooms.ts")).createRoom(
            { relayUrl: null, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
            { db: src, getDeviceId: async () => DEVICE_A },
          );
          const location = await executeCommand(
            src,
            { cmdId: nextCmd(), roomId: room.roomId, kind: "putLocation", location: { name: "Shelf A", icon: "📦", description: "" } },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          await executeCommand(
            src,
            {
              cmdId: nextCmd(),
              roomId: room.roomId,
              kind: "putItem",
              locationId: location.rowId,
              item: { name: "The Hobbit", subtitle: "", description: "", stock: 1, tags: [], category: "Books", itemType: "book", condition: 3 },
            },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );

          const backup = await exportRoomBackup(src, room.roomId, PASSWORD, FAST);
          const imported = await importBackup(
            { bytes: backup.bytes, password: PASSWORD, relayUrl: RELAY },
            { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now + 1_000 },
          );
          assertEqual(imported.rowCount, 3, "the profile, the location and the item came across");

          // ── the invite, minted from the IMPORTED room
          const importedRoom = await readRoom(dst, imported.roomId);
          assert(importedRoom, "the imported room exists");
          const minted = mintJoinFragment(importedRoom);
          assert(minted.ok, `the imported shelf must be pairable: ${minted.reason ?? ""}`);
          const joined = await joinRoom(minted.fragment, { db: third, getDeviceId: async () => DEVICE_C });
          assert(joined.ok, `the third device must be able to join: ${joined.reason ?? ""}`);

          // ── two engines, real routing
          b = new SyncEngine({
            db: dst,
            roomId: imported.roomId,
            deviceId: DEVICE_B,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          c = new SyncEngine({
            db: third,
            roomId: imported.roomId,
            deviceId: DEVICE_C,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          await b.start();
          relay.sockets[0]?.open();
          await settle();
          await c.start();
          relay.sockets[1]?.open();
          await settle(900);

          const joinerRoom = await readRoom(third, imported.roomId);
          assertEqual(joinerRoom.roster.length, 2, "the joiner was admitted");
          assertDeepEqual(assertConsistent(joinerRoom), [], "the joiner's chain is consistent");

          const locations = await third.locations.where("profileId").equals(imported.roomId).toArray();
          const items = await third.items.where("profileId").equals(imported.roomId).toArray();
          assertEqual(locations.length, 1, `the joiner received the location (relay=${JSON.stringify(relay.log.slice(-6))})`);
          assertEqual(items.length, 1, "and the item");
          assertEqual(items[0]?.name, "The Hobbit", "with its fields");

          // ── and the reverse: a change on the joiner reaches the restorer
          await executeCommand(
            third,
            {
              cmdId: nextCmd(),
              roomId: imported.roomId,
              kind: "putItem",
              locationId: location.rowId,
              item: { name: "A Wizard of Earthsea", subtitle: "", description: "", stock: 1, tags: [], category: "Books", itemType: "book", condition: 3 },
            },
            { deviceId: DEVICE_C, now: () => FAST.now + 5_000 },
          );
          await settle(700);
          const onB = await dst.items.where("profileId").equals(imported.roomId).toArray();
          assertEqual(onB.length, 2, "the restorer sees the joiner's item");
        } finally {
          b?.stop();
          c?.stop();
          await disposeDb(src);
          await disposeDb(dst);
          await disposeDb(third);
        }
      },
    },
    {
      name: "a joiner that connected BEFORE the restorer still converges",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        const third = await freshDb();
        const relay = makeRelay();
        let b = null;
        let c = null;
        try {
          const { room } = await (await import("../../src/lib/rooms.ts")).createRoom(
            { relayUrl: null, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
            { db: src, getDeviceId: async () => DEVICE_A },
          );
          const location = await executeCommand(
            src,
            { cmdId: nextCmd(), roomId: room.roomId, kind: "putLocation", location: { name: "Shelf A", icon: "📦", description: "" } },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          await executeCommand(
            src,
            {
              cmdId: nextCmd(),
              roomId: room.roomId,
              kind: "putItem",
              locationId: location.rowId,
              item: { name: "The Hobbit", subtitle: "", description: "", stock: 1, tags: [], category: "Books", itemType: "book", condition: 3 },
            },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          const backup = await exportRoomBackup(src, room.roomId, PASSWORD, FAST);
          const imported = await importBackup(
            { bytes: backup.bytes, password: PASSWORD, relayUrl: RELAY },
            { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now + 1_000 },
          );
          const importedRoom = await readRoom(dst, imported.roomId);
          const minted = mintJoinFragment(importedRoom);
          assert(minted.ok, "pairable");
          const joined = await joinRoom(minted.fragment, { db: third, getDeviceId: async () => DEVICE_C });
          assert(joined.ok, `joined: ${joined.reason ?? ""}`);

          // The phone opens first and finds nobody; the restorer's tab is
          // hidden, so its engine is only resumed later. Presence must make the
          // joiner ask again — an unanswered first attempt is not a verdict.
          c = new SyncEngine({
            db: third,
            roomId: imported.roomId,
            deviceId: DEVICE_C,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          await c.start();
          relay.sockets[0]?.open();
          await settle(700);

          b = new SyncEngine({
            db: dst,
            roomId: imported.roomId,
            deviceId: DEVICE_B,
            socketFactory: relay.socketFactory,
            drainInterval: 50,
          });
          await b.start();
          relay.sockets[1]?.open();
          await settle(1_500);

          const items = await third.items.where("profileId").equals(imported.roomId).toArray();
          assertEqual(items.length, 1, "the joiner converged after the restorer appeared");
          assertEqual(items[0]?.name, "The Hobbit", "with the imported fields");
        } finally {
          b?.stop();
          c?.stop();
          await disposeDb(src);
          await disposeDb(dst);
          await disposeDb(third);
        }
      },
    },
    {
      name: "the WHOLE worker path: import → mint → join, through two runtimes",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        const third = await freshDb();
        const relay = makeRelay();
        let hostB = null;
        let hostC = null;
        let runtimeB = null;
        let runtimeC = null;
        try {
          const { room } = await (await import("../../src/lib/rooms.ts")).createRoom(
            { relayUrl: null, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
            { db: src, getDeviceId: async () => DEVICE_A },
          );
          const location = await executeCommand(
            src,
            { cmdId: nextCmd(), roomId: room.roomId, kind: "putLocation", location: { name: "Shelf A", icon: "📦", description: "" } },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          await executeCommand(
            src,
            {
              cmdId: nextCmd(),
              roomId: room.roomId,
              kind: "putItem",
              locationId: location.rowId,
              item: { name: "The Hobbit", subtitle: "", description: "", stock: 1, tags: [], category: "Books", itemType: "book", condition: 3 },
            },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          const backup = await exportRoomBackup(src, room.roomId, PASSWORD, FAST);

          hostB = createWorkerHost({
            db: dst,
            getDeviceId: async () => DEVICE_B,
            socketFactory: relay.socketFactory,
            defaultRelayUrl: RELAY,
            drainInterval: 50,
          });
          const clientB = createWorkerClient(localTransport(hostB));
          runtimeB = new SyncRuntime({ db: dst, getClient: async () => clientB, events: null });
          await runtimeB.start();

          const imported = await clientB.importBackup(backup.bytes, PASSWORD);
          await settle(300);
          assert(hostB.rooms.includes(imported.roomId), "the imported room has an engine");

          const minted = await clientB.mintInvite(imported.roomId);
          assert(minted.ok, `mint: ${minted.reason ?? ""}`);

          hostC = createWorkerHost({
            db: third,
            getDeviceId: async () => DEVICE_C,
            socketFactory: relay.socketFactory,
            defaultRelayUrl: RELAY,
            drainInterval: 50,
          });
          const clientC = createWorkerClient(localTransport(hostC));
          runtimeC = new SyncRuntime({ db: third, getClient: async () => clientC, events: null });
          await runtimeC.start();
          const joined = await clientC.joinRoom(minted.fragment);
          assert(joined.ok, `join: ${joined.reason ?? ""}`);
          await settle(300);
          assert(hostC.rooms.includes(imported.roomId), "the joined room has an engine");

          // The in-memory relay hands out sockets that connect only when
          // `open()` is called; the host dials them without a hook, so the test
          // plays the network's part.
          const opened = new Set();
          const openNew = () => {
            for (const socket of relay.sockets) {
              if (opened.has(socket)) continue;
              opened.add(socket);
              socket.open();
            }
          };

          let items = [];
          const deadline = Date.now() + 4_000;
          while (Date.now() < deadline) {
            openNew();
            items = await third.items.where("profileId").equals(imported.roomId).toArray();
            if (items.length > 0) break;
            await settle(100);
          }
          if (items.length === 0) {
            const opsB = await dst.ops.where("roomId").equals(imported.roomId).toArray();
            const opsC = await third.ops.where("roomId").equals(imported.roomId).toArray();
            const roomB = await readRoom(dst, imported.roomId);
            const roomC = await readRoom(third, imported.roomId);
            throw new Error(
              `diagnostics: opsB=${opsB.length} seqs=${opsB.map((o) => o.authorSeq).join(",")} ` +
                `opsC=${opsC.length} rosterB=${roomB.roster.length} rosterC=${roomC.roster.length} ` +
                `cursorB=${JSON.stringify(roomB.cursorIn)} cursorC=${JSON.stringify(roomC.cursorIn)} ` +
                `peersB=${roomB.peerCursors ? Object.keys(roomB.peerCursors).join("|") : "none"} ` +
                `sockets=${relay.sockets.length} log=${JSON.stringify(relay.log.slice(-25))}`,
            );
          }
          assertEqual(items.length, 1, "the joiner pulled the loaded row");
          assertEqual(items[0].name, "The Hobbit", "with its fields");
        } finally {
          runtimeC?.stop();
          runtimeB?.stop();
          hostC?.stop();
          hostB?.stop();
          await disposeDb(src);
          await disposeDb(dst);
          await disposeDb(third);
        }
      },
    },
    {
      name: "the app's sync runtime announces an imported room",
      async run() {
        const src = await freshDb();
        const dst = await freshDb();
        const relay = makeRelay();
        let host = null;
        let runtime = null;
        try {
          const { room } = await (await import("../../src/lib/rooms.ts")).createRoom(
            { relayUrl: null, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
            { db: src, getDeviceId: async () => DEVICE_A },
          );
          await executeCommand(
            src,
            { cmdId: nextCmd(), roomId: room.roomId, kind: "putLocation", location: { name: "Shelf A", icon: "📦", description: "" } },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          const backup = await exportRoomBackup(src, room.roomId, PASSWORD, FAST);

          // The production shape: the host and the runtime are already up when
          // the import lands, exactly like a user loading a file into a running
          // app. The room must reach `room-add` from the liveQuery alone.
          host = createWorkerHost({
            db: dst,
            getDeviceId: async () => DEVICE_B,
            socketFactory: relay.socketFactory,
            defaultRelayUrl: RELAY,
            drainInterval: 50,
          });
          const client = createWorkerClient(localTransport(host));
          runtime = new SyncRuntime({
            db: dst,
            getClient: async () => client,
            events: null,
          });
          await runtime.start();

          const imported = await importBackup(
            { bytes: backup.bytes, password: PASSWORD, relayUrl: RELAY },
            { db: dst, getDeviceId: async () => DEVICE_B, now: () => FAST.now + 1_000 },
          );
          await settle(300);

          assert(
            host.rooms.includes(imported.roomId),
            `the imported room reached the worker (rooms=${JSON.stringify(host.rooms)}, wanted=${JSON.stringify(runtime.rooms)})`,
          );
          assert(runtime.rooms.includes(imported.roomId), "and the tab wants it");
        } finally {
          runtime?.stop();
          host?.stop();
          await disposeDb(src);
          await disposeDb(dst);
        }
      },
    },
    {
      // The shape every real device is in when it loads a backup: it ALREADY
      // has a shelf of its own on the default relay, so the imported room is
      // the SECOND room on one wire (`socketHub.ts` turns its hello into a
      // `join` and holds its frames until the relay answers `joined`). Nothing
      // covered this: the in-memory relay has no `join` at all, and every other
      // test starts from a device with exactly one room.
      name: "the imported room is the SECOND room on the wire",
      async run() {
        const src = await freshDb();
        const own = await freshDb(); // the importer's device, with its own shelf
        const third = await freshDb(); // the device added afterwards
        const relay = await startRelay();
        const dials = [];
        const trace = [];
        let hostB = null;
        let hostC = null;
        let runtimeB = null;
        let runtimeC = null;
        try {
          const sockets = relaySocketFactory(TEST_ORIGIN);
          // Counts dials (the whole point: two rooms, ONE socket) and records
          // the wire, because "no rows arrived" is unreadable without knowing
          // whether the request was ever sent, and under which connection id.
          const counted = (url) => {
            dials.push(url);
            const inner = sockets(url);
            const send = inner.send;
            inner.send = (data) => {
              trace.push(`out ${brief(data)}`);
              send.call(inner, data);
            };
            let handler = null;
            Object.defineProperty(inner, "onmessage", {
              configurable: true,
              get: () => handler,
              set: (next) => {
                handler =
                  typeof next === "function"
                    ? (event) => {
                        trace.push(`in  ${brief(event.data)}`);
                        next(event);
                      }
                    : null;
              },
            });
            return inner;
          };

          // 1. The shelf the backup came from.
          const { room } = await createRoom(
            { relayUrl: relay.url, name: "Dana's shelf", type: "personal", avatarEmoji: "📚" },
            { db: src, getDeviceId: async () => DEVICE_A },
          );
          const location = await executeCommand(
            src,
            { cmdId: nextCmd(), roomId: room.roomId, kind: "putLocation", location: { name: "Shelf A", icon: "📦", description: "" } },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          await executeCommand(
            src,
            {
              cmdId: nextCmd(),
              roomId: room.roomId,
              kind: "putItem",
              locationId: location.rowId,
              item: { name: "The Hobbit", subtitle: "", description: "", stock: 1, tags: [], category: "Books", itemType: "book", condition: 3 },
            },
            { deviceId: DEVICE_A, now: () => FAST.now },
          );
          const backup = await exportRoomBackup(src, room.roomId, PASSWORD, FAST);

          // 2. The importer already lives on this relay with a shelf of its own.
          await createRoom(
            { relayUrl: relay.url, name: "My other shelf", type: "personal", avatarEmoji: "📦" },
            { db: own, getDeviceId: async () => DEVICE_B },
          );

          hostB = createWorkerHost({
            db: own,
            getDeviceId: async () => DEVICE_B,
            socketFactory: counted,
            defaultRelayUrl: relay.url,
            drainInterval: 50,
          });
          const clientB = createWorkerClient(localTransport(hostB));
          runtimeB = new SyncRuntime({ db: own, getClient: async () => clientB, events: null });
          await runtimeB.start();
          await settle(500); // the own shelf's wire is up and admitted

          const imported = await clientB.importBackup(backup.bytes, PASSWORD);
          await settle(800);
          assert(hostB.rooms.includes(imported.roomId), "the imported room has an engine");
          assertEqual(
            dials.length,
            1,
            `both rooms must share ONE wire (dials=${JSON.stringify(dials)})`,
          );

          // 3. A device that arrives afterwards, by invite only.
          const minted = await clientB.mintInvite(imported.roomId);
          assert(minted.ok, `mint: ${minted.reason ?? ""}`);

          hostC = createWorkerHost({
            db: third,
            getDeviceId: async () => DEVICE_C,
            socketFactory: sockets,
            defaultRelayUrl: relay.url,
            drainInterval: 50,
          });
          const clientC = createWorkerClient(localTransport(hostC));
          runtimeC = new SyncRuntime({ db: third, getClient: async () => clientC, events: null });
          await runtimeC.start();
          const joined = await clientC.joinRoom(minted.fragment);
          assert(joined.ok, `join: ${joined.reason ?? ""}`);

          const deadline = Date.now() + 12_000;
          let items = [];
          while (Date.now() < deadline) {
            items = await third.items.where("profileId").equals(imported.roomId).toArray();
            if (items.length > 0) break;
            await settle(100);
          }
          if (items.length === 0) {
            const opsB = await own.ops.where("roomId").equals(imported.roomId).toArray();
            const roomB = await readRoom(own, imported.roomId);
            const roomC = await readRoom(third, imported.roomId);
            throw new Error(
              `diagnostics: dials=${dials.length} roomsB=${JSON.stringify(hostB.rooms)} ` +
                `opsB=${opsB.length} ownOps=${(await own.ops.where("roomId").equals(roomB.roomId).toArray()).length} ` +
                `rosterB=${roomB.roster.length} rosterC=${roomC.roster.length} ` +
                `cursorB=${JSON.stringify(roomB.cursorIn)} cursorC=${JSON.stringify(roomC.cursorIn)}\n` +
                `trace=${JSON.stringify(trace.slice(-40))}`,
            );
          }
          assertEqual(items.length, 1, "the joiner pulled the loaded row");
          assertEqual(items[0].name, "The Hobbit", "with its fields");

          // The point of the test: ONE socket carried both rooms.
          assertEqual(dials.length, 1, "one wire for two rooms, start to finish");
        } finally {
          runtimeC?.stop();
          runtimeB?.stop();
          hostC?.stop();
          hostB?.stop();
          await relay.stop();
          await disposeDb(src);
          await disposeDb(own);
          await disposeDb(third);
        }
      },
    },
  ],
};
