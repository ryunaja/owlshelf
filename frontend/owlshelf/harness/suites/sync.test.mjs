/**
 * sync.test.mjs — the socket lifecycle and the frame dispatcher (§6.6, §9).
 *
 * The engine takes an injected `SocketLike`, so this suite drives it with a
 * fake socket and never opens a real connection. What is under test is the
 * decision table, not the transport: which close code stops, which reconnects,
 * which backs off, and what a frame is allowed to reach.
 */

import {
  BACKOFF_BASE,
  BACKOFF_MAX,
  CLOSE,
  MAX_ATTEMPTS,
  SyncEngine,
  backoffDelay,
  closeAction,
  isLoopbackUrl,
  resolveDefaultRelayUrl,
} from "../../src/lib/sync.ts";
import { RESPONDER_SUPPRESS, SETTLE, serveCatchup } from "../../src/lib/catchup.ts";
import { NEGATIVE_SEQ } from "../../src/lib/blob.ts";
import { localAuditDigest } from "../../src/lib/audit.ts";
import { bytesToB64, open, seal } from "../../src/lib/envelope.ts";
import { sha256Hex } from "../../src/lib/hash.ts";
import { getDeviceKeys } from "../../src/lib/keys.ts";
import { mintEpoch } from "../../src/lib/roster.ts";
import { readRoom, writeRoom } from "../../src/lib/roomMeta.ts";
import { createRoom } from "../../src/lib/rooms.ts";
import { compactRoom } from "../../src/lib/snapshot.ts";
import { executeCommand } from "../../src/lib/cmd.ts";
import { endDigest } from "../../src/lib/canonical.ts";
import { assert, assertDeepEqual, assertEqual } from "../lib/assert.mjs";
import { disposeDb, freshDb, withDb } from "../lib/db.mjs";
import { DEVICE_A, DEVICE_B, ROOM_A, ROOM_KEY, fixedUuid, makeOp, pubFor, seedRoom } from "../lib/fixtures.mjs";

const RELAY = "ws://relay.test/room-a";
const NOW = 1_000_000_000;

/** Let queued microtasks and zero-delay timers run. */
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A `SocketLike` that records what the engine sent and lets the test fire the
 * four events. `close()` is recorded but does not fire `onclose` — the engine
 * nulls the handlers before closing, so a real socket's echo is a no-op and
 * firing it here would test the fake, not the engine.
 */
function fakeSocket() {
  const sent = [];
  return {
    sent,
    closed: null,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      sent.push(JSON.parse(data));
    },
    close(code, reason) {
      this.closed = { code, reason };
    },
    open() {
      this.onopen?.({});
    },
    deliver(frame) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    },
    deliverRaw(data) {
      this.onmessage?.({ data });
    },
    fail(code) {
      this.onclose?.({ code, reason: "" });
    },
  };
}

/** An engine plus the sockets it created, in order. */
function makeEngine(db, overrides = {}) {
  const sockets = [];
  const statuses = [];
  let repairs = 0;
  const engine = new SyncEngine({
    db,
    roomId: ROOM_A,
    deviceId: DEVICE_A,
    socketFactory: () => {
      const socket = fakeSocket();
      sockets.push(socket);
      return socket;
    },
    now: () => NOW,
    randomUUID: (() => {
      let n = 0;
      return () => `conn-${++n}`;
    })(),
    random: () => 0,
    onStatus: (status) => statuses.push(status),
    onRepairNeeded: () => {
      repairs += 1;
    },
    ...overrides,
  });
  return { engine, sockets, statuses, repairs: () => repairs };
}

export default {
  name: "sync — close codes, backoff, hello, dispatch (§6.6, §9)",
  tests: [
    {
      name: "every close code maps to exactly one action",
      async run() {
        assertEqual(closeAction(CLOSE.NORMAL), "stop", "1000");
        assertEqual(closeAction(CLOSE.ORIGIN_REFUSED), "stop", "4401");
        assertEqual(closeAction(CLOSE.GENERATION_MISMATCH), "stop", "4404");
        assertEqual(closeAction(CLOSE.GOING_AWAY), "reconnect", "1001");
        assertEqual(closeAction(CLOSE.TRY_LATER), "backoff", "1013");
        assertEqual(closeAction(CLOSE.HANDSHAKE_TIMEOUT), "backoff", "4402");
        assertEqual(closeAction(CLOSE.ROOM_CAP), "backoff", "4403");
        assertEqual(closeAction(4999), "backoff", "an unknown code backs off");
      },
    },
    {
      name: "backoff is exponential, jittered, and capped",
      async run() {
        // A fixed random makes the doubling exact; the jitter is the multiplier.
        assertEqual(backoffDelay(0, () => 0), 0, "attempt 0 floor");
        assertEqual(backoffDelay(0, () => 0.5), BACKOFF_BASE / 2, "attempt 0");
        assertEqual(backoffDelay(1, () => 0.5), BACKOFF_BASE, "attempt 1 doubles");
        assertEqual(backoffDelay(3, () => 0.5), 4 * BACKOFF_BASE, "attempt 3");
        assertEqual(backoffDelay(50, () => 0.5), BACKOFF_MAX / 2, "capped");
        for (let attempt = 0; attempt < 12; attempt += 1) {
          const ceiling = Math.min(BACKOFF_MAX, BACKOFF_BASE * 2 ** Math.min(attempt, 10));
          const delay = backoffDelay(attempt, () => 0.999);
          assert(delay >= 0 && delay < ceiling, `attempt ${attempt} stays under ${ceiling}`);
        }
      },
    },
    {
      name: "a room with no relay stays offline and opens no socket",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: null });
          const { engine, sockets, statuses } = makeEngine(db);
          await engine.start();
          assertEqual(sockets.length, 0, "no socket");
          assertEqual(engine.currentStatus, "offline", "offline");
          assertDeepEqual(statuses, [], "no transition to announce");
        });
      },
    },
    {
      name: "a room with no relayUrl dials the engine's default",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: null });
          const { engine, sockets } = makeEngine(db, { defaultRelayUrl: RELAY });
          await engine.start();
          try {
            await tick();
            assertEqual(sockets.length, 1, "one socket");
            assertEqual(engine.currentStatus, "connecting", "connecting");
          } finally {
            engine.stop();
          }
        });
      },
    },
    {
      name: "a room's own relayUrl beats the default",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: "ws://own.test/ws" });
          const { engine, sockets } = makeEngine(db, { defaultRelayUrl: RELAY });
          await engine.start();
          try {
            await tick();
            assertEqual(sockets.length, 1, "one socket");
          } finally {
            engine.stop();
          }
        });
      },
    },
    {
      // `resume()` sees `socket === null` after a drop and dials, while the
      // backoff timer is still pending. Two concurrent attempts would orphan
      // the first socket: it keeps receiving frames, and its `onclose` later
      // nulls `this.socket` out from under the live one. `random: () => 0`
      // makes the backoff delay 0, so the race is deterministic here.
      name: "a resume during a pending retry opens one socket, not two",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          try {
            await tick();
            sockets[0].open();
            await tick();
            assertEqual(sockets.length, 1, "one socket to start");

            sockets[0].fail(1006);
            engine.resume();
            await tick(60);

            assertEqual(sockets.length, 2, "one re-dial");
          } finally {
            engine.stop();
          }
        });
      },
    },
    {
      // React StrictMode mounts, unmounts, and remounts every effect, so
      // `stop()` can land while `connect()` is still awaiting the room read.
      // Dialling after that leaves a socket nobody owns and nobody closes.
      name: "stop during an in-flight dial leaves no socket",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db);
          const { engine, sockets } = makeEngine(db);
          const started = engine.start();
          engine.stop();
          await started;
          await tick(60);
          assertEqual(sockets.length, 0, "no orphan socket");
        });
      },
    },
    {
      name: "an unknown room stays offline rather than throwing",
      async run() {
        await withDb(async (db) => {
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          assertEqual(sockets.length, 0, "no socket");
          assertEqual(engine.currentStatus, "offline", "offline");
        });
      },
    },
    {
      name: "start() connects and the hello carries the room's identity",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets, statuses } = makeEngine(db);
          await engine.start();

          assertEqual(sockets.length, 1, "one socket");
          assertEqual(engine.currentStatus, "connecting", "connecting");
          assertDeepEqual(statuses, ["connecting"], "one transition");

          sockets[0].open();
          await tick();

          const hello = sockets[0].sent[0];
          assertEqual(hello.type, "hello", "type");
          assertEqual(hello.v, 1, "version");
          assertEqual(hello.connId, "conn-1", "connId");
          assertEqual(hello.roomId, ROOM_A, "roomId");
          assertEqual(hello.keyGen, 1, "keyGen");
          assertEqual(typeof hello.hash, "string", "hash present");
          assertEqual(hello.hash.length, 64, "sha256 hex");
          assertEqual(hello.roomKey, undefined, "the key itself never leaves", );
        });
      },
    },
    {
      name: "presence fans a catch-up request out to EVERY member",
      async run() {
        // audit-2 N12: a single named peer may be stale and answer "complete"
        // while missing history, so the request is not targeted.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: ["conn-9", "conn-8"] });
          await tick();

          const requests = sockets[0].sent.filter((f) => f.kind === "catchup-request");
          assertEqual(requests.length, 2, "one per member");
          assertDeepEqual(
            requests.map((f) => f.to).sort(),
            ["conn-8", "conn-9"],
            "targeted at each member",
          );
          assertEqual(engine.currentStatus, "syncing", "syncing");
        });
      },
    },
    {
      name: "an empty presence sends nothing and reaches a terminal state",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: [] });
          await tick();

          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "catchup-request").length,
            0,
            "no request",
          );
          // Nothing to fetch and nobody to push to: the room is IN (presence
          // only arrives after the join), so staying "connecting" forever would
          // be a spinner that never resolves on a local-only shelf.
          assertEqual(engine.currentStatus, "synced", "nothing to do, and it says so");
        });
      },
    },
    {
      name: "a presence naming only our OWN connection is not a peer",
      async run() {
        // The relay broadcasts presence to every member INCLUDING the one that
        // just joined, so  always contains our own connectionId. Before
        // , an unshared shelf fanned its catch-up request out to ITSELF,
        // the responder ladder elected nobody (our high-water mark does not
        // "cover" our own cursors), no reply ever arrived, and the badge sat in
        // "syncing" for as long as the tab was open.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const self = engine.connectionId;
          assert(typeof self === "string", "we know our own connection id");
          sockets[0].deliver({ type: "presence", members: [self] });
          await tick();

          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "catchup-request").length,
            0,
            "nobody to ask",
          );
          assertEqual(engine.members.length, 0, "members are PEERS, not presence");
          assertEqual(engine.currentStatus, "synced", "terminal");
        });
      },
    },
    {
      name: "loopback is recognised as reachable with no network at all",
      async run() {
        assert(isLoopbackUrl("ws://localhost:8080/ws"), "localhost");
        assert(isLoopbackUrl("ws://127.0.0.1:8000/ws"), "ipv4 loopback");
        assert(isLoopbackUrl("wss://[::1]/ws"), "ipv6 loopback");
        assert(!isLoopbackUrl("wss://relay.example.com/ws"), "a real host");
        assert(!isLoopbackUrl("ws://localhost.evil.test/ws"), "not a substring match");
      },
    },
    {
      name: "the retry ladder gives up after maxAttempts and waits for a human",
      async run() {
        // Unbounded retrying was wrong in both directions: a phone dialled a
        // dead relay every 30s forever, and a user who fixed the relay had no
        // way to say "now". The cap is what makes "Try again" mean something.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets, statuses } = makeEngine(db, { maxAttempts: 2 });
          await engine.start();
          await tick();

          for (let i = 0; i < 3; i += 1) {
            const socket = sockets[i];
            assert(socket !== undefined, "a dial happened for attempt " + i);
            socket.fail(1006);
            await tick();
          }

          assertEqual(engine.currentStatus, "exhausted", "stopped retrying");
          assertEqual(engine.attempts, 2, "two attempts spent, not three");
          assertEqual(sockets.length, 3, "the first dial plus two retries");
          assert(statuses.includes("exhausted"), "the transition is announced");

          // The lever: resume() restarts the ladder from zero.
          engine.resume();
          await tick();
          assertEqual(sockets.length, 4, "resume dials again");
          assertEqual(engine.attempts, 0, "the ladder is reset");
        });
      },
    },
    {
      name: "a dial that never opens is timed out, not waited on forever",
      async run() {
        // The reported symptom: "waited a few minutes and it still said
        // connecting". A socket that never opens and never closes produced no
        // close, so no retry was scheduled and the cap could never be reached.
        // `CONNECT_TIMEOUT` is what makes that state bounded.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, {
            maxAttempts: 1,
            connectTimeout: 10,
          });
          await engine.start();
          // Deliberately NEVER call sockets[0].open(): a black-holed dial.
          await tick(60);

          assert(sockets[0].closed !== null, "the dead dial was torn down");
          assert(sockets.length >= 2, "and the ladder moved on");
          assertEqual(engine.currentStatus, "exhausted", "two dead dials spend the cap");
        });
      },
    },
    {
      name: "a failed dial reads as reconnecting, not as an error that flashes",
      async run() {
        // `offline` is terminal; a scheduled retry is not. Reporting it as
        // offline made the red label appear for the few milliseconds before the
        // next dial, which reads as flicker rather than as information.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          // A near-maximal jitter keeps the next dial out of this test's window.
          const { engine, sockets } = makeEngine(db, { random: () => 0.99 });
          await engine.start();
          await tick();
          sockets[0].fail(1006);
          await tick();

          assertEqual(engine.currentStatus, "reconnecting", "the ladder is alive");
          assertEqual(sockets.length, 1, "no second dial yet");
          engine.resume();
        });
      },
    },
    {
      name: "a device with no network does not spend the ladder",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, { maxAttempts: MAX_ATTEMPTS });
          await engine.start();
          await tick();

          engine.setDeviceOnline(false);
          sockets[0].fail(1006);
          await tick();

          assertEqual(engine.currentStatus, "device-offline", "says what it is");
          assertEqual(engine.attempts, 0, "nothing charged to the relay");
          assertEqual(sockets.length, 1, "no redial while offline");

          engine.setDeviceOnline(true);
          await tick();
          assertEqual(sockets.length, 2, "back online dials at once");
        });
      },
    },
    {
      name: "an offline browser still dials a dev relay on loopback",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: "ws://localhost:8080/ws" });
          const { engine, sockets } = makeEngine(db, { maxAttempts: 2 });
          engine.setDeviceOnline(false);
          await engine.start();
          await tick();
          assertEqual(sockets.length, 1, "localStorage-free loopback answers");
          assertEqual(engine.attempts, 0, "no retry needed");
        });
      },
    },
    {
      name: "a catch-up request nobody answers ends at 'waiting for a peer'",
      async run() {
        // §6.7 mandates this deadline (CATCHUP_FIRST_REPLY_TIMEOUT, 20s) and the
        // code did not have it: a silent peer left the badge at "Syncing…" for
        // as long as the tab was open. A state that cannot end is the same
        // defect as an unbounded retry ladder.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, { catchupTimeout: 50 });
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick(5);
          assertEqual(engine.currentStatus, "syncing", "it asked");

          await tick(80);
          assertEqual(engine.currentStatus, "waiting-peer", "and then stopped claiming to sync");
          assertEqual(engine.members.length, 1, "the peer is still there, just silent");
        });
      },
    },
    {
      name: "a ping is answered with a pong",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "ping" });
          await tick();

          assertDeepEqual(sockets[0].sent.at(-1), { type: "pong" }, "pong");
        });
      },
    },
    {
      name: "a malformed frame is dropped, never fatal",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliverRaw("not json");
          sockets[0].deliverRaw("null");
          sockets[0].deliver({ type: "presence", members: "nope" });
          sockets[0].deliver({ v: 1, roomId: ROOM_A, keyGen: 1, kind: "op", body: "" });
          await tick();

          assertEqual(engine.currentStatus, "connecting", "still connected");
          assertEqual(sockets[0].closed, null, "socket not closed");
        });
      },
    },
    {
      name: "4401 stops for good — retrying a permanent refusal is a loop",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].fail(CLOSE.ORIGIN_REFUSED);
          await tick(60);

          assertEqual(engine.currentStatus, "offline", "offline");
          assertEqual(sockets.length, 1, "no reconnect");
        });
      },
    },
    {
      name: "onClose reports the code before the close is acted on",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const closes = [];
          const { engine, sockets } = makeEngine(db, {
            onClose: (code, reason) => closes.push({ code, reason }),
          });
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].fail(CLOSE.ORIGIN_REFUSED);
          await tick(60);

          assertEqual(closes.length, 1, "one close reported");
          assertEqual(closes[0].code, CLOSE.ORIGIN_REFUSED, "the code");
          // Without this the panel can only say "offline", which is the same
          // word for a refused origin and a relay that is not running.
          assertEqual(engine.currentStatus, "offline", "and the close still acted on");
        });
      },
    },
    {
      name: "4404 stops AND asks for a re-pair",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets, repairs } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].fail(CLOSE.GENERATION_MISMATCH);
          await tick(60);

          assertEqual(repairs(), 1, "re-pair requested");
          assertEqual(sockets.length, 1, "no reconnect");
        });
      },
    },
    {
      name: "1001 reconnects immediately without inflating the backoff",
      async run() {
        // A tab going hidden is not a failure. Backing off here would make a
        // backgrounded phone take 30s to resume after every visibility change.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].fail(CLOSE.GOING_AWAY);
          await tick(60);

          assertEqual(sockets.length, 2, "reconnected");
          assertEqual(engine.currentStatus, "connecting", "connecting again");
        });
      },
    },
    {
      name: "1013 backs off instead of hammering the relay",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].fail(CLOSE.TRY_LATER);
          assertEqual(engine.currentStatus, "reconnecting", "waiting, and saying so");
          assertEqual(sockets.length, 1, "not yet reconnected");

          await tick(60);
          assertEqual(sockets.length, 2, "retried after the delay");
        });
      },
    },
    {
      name: "stop() closes the socket and clears presence",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          engine.stop();

          assertEqual(sockets[0].closed.code, CLOSE.NORMAL, "closed 1000");
          assertEqual(engine.currentStatus, "offline", "offline");
          assertDeepEqual(engine.members, [], "presence cleared");
          assertEqual(engine.connectionId, null, "connId cleared");
        });
      },
    },
    {
      name: "live ops from a peer mean the room is not waiting for anyone",
      async run() {
        // The report: "the system can sync to each other but the status said
        // waiting for a peer". A peer that keeps sending ops is a peer that is
        // answering; the badge may not claim silence just because the catch-up
        // request went unanswered.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, { catchupTimeout: 50 });
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick(5);
          assertEqual(engine.currentStatus, "syncing", "it asked for history");

          // The peer talks, but not with catch-up data.
          const op = makeOp({ opId: "op-live", deviceId: DEVICE_B, authorSeq: 1 });
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "op", op, { to: "conn-1" });
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          await tick(80);
          assertEqual(engine.currentStatus, "synced", "contact beats the deadline");
        });
      },
    },
    {
      name: "a device asks the room for a roster head it missed",
      async run() {
        // Control ops are not in the ops log (§5.6), so the owner's one-shot
        // epoch-2 broadcast is all a member ever gets. Miss it and the shelf
        // showed "DEVICES ON THIS SHELF (1)" — the owner — with itself missing,
        // for as long as the tab stayed open. Asking on presence makes the chain
        // self-healing.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          // Two asks now, both "do you have something newer than mine": the
          // roster head, and (7a) the baseline reset — the two control ops the
          // room can re-serve, because both are idempotent and signed.
          const asks = sockets[0].sent.filter((frame) => frame.kind === "control");
          assertEqual(asks.length, 2, "one roster request and one baseline request");
          const bodies = await Promise.all(asks.map((frame) => open(ROOM_KEY, frame)));
          const roster = bodies.find((body) => body.type === "roster-request");
          assert(roster, "the roster ask is there");
          assertEqual(roster.epoch, 1, "naming the head it already has");
          const baseline = bodies.find((body) => body.type === "reset-request");
          assert(baseline, "and the baseline ask");
          assertEqual(baseline.baselineAt, 0, "naming the baseline it does not have");
        });
      },
    },
    {
      name: "a newer roster head is served to a peer that asks for it",
      async run() {
        await withDb(async (db) => {
          const keys = await getDeviceKeys(db);
          const anchor = await mintEpoch(
            ROOM_A,
            { deviceId: DEVICE_A, pub: keys.pub, priv: keys.priv },
            1,
            [{ deviceId: DEVICE_A, pub: keys.pub, role: "owner", addedAt: 0 }],
          );
          const two = await mintEpoch(
            ROOM_A,
            { deviceId: DEVICE_A, pub: keys.pub, priv: keys.priv },
            2,
            [
              { deviceId: DEVICE_A, pub: keys.pub, role: "owner", addedAt: 0 },
              { deviceId: DEVICE_B, pub: pubFor(DEVICE_B), role: "writer", addedAt: 1 },
            ],
          );
          await seedRoom(db, {
            relayUrl: RELAY,
            ownerPub: keys.pub,
            rosterAnchor: anchor,
            rosterEpoch: 2,
            roster: two.members,
            rosterChain: [anchor, two],
          });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const ask = await seal(
            ROOM_KEY,
            ROOM_A,
            1,
            "control",
            { type: "roster-request", epoch: 1, deviceId: DEVICE_B },
            { to: "conn-1" },
          );
          sockets[0].deliver({ ...ask, from: "conn-9" });
          await tick();

          const replies = sockets[0].sent.filter(
            (frame) => frame.kind === "control" && frame.to === "conn-9",
          );
          assertEqual(replies.length, 1, "answered the asker only");
          const body = await open(ROOM_KEY, replies[0]);
          assertEqual(body.type, "control-op", "as a control op");
          assertEqual(body.op.kind, "roster-epoch", "the signed epoch");
          assertEqual(body.op.epoch, 2, "our head");
          assertEqual(body.op.signer, DEVICE_A, "signed by the owner");
          assert(body.op.sig.length > 0, "and the signature travels with it");
        });
      },
    },
    {
      name: "a peer envelope clears a room that had given up waiting",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, { catchupTimeout: 20 });
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick(50);
          assertEqual(engine.currentStatus, "waiting-peer", "gave up");

          const op = makeOp({ opId: "op-late", deviceId: DEVICE_B, authorSeq: 2 });
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "op", op, { to: "conn-1" });
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();
          assertEqual(engine.currentStatus, "synced", "and recovers on the next frame");
        });
      },
    },
    {
      name: "a sealed op from a peer is admitted and repaints",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const op = makeOp({ opId: "op-remote", deviceId: DEVICE_B, authorSeq: 1 });
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "op", op, { to: "conn-1" });
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          const row = await db.items.get("item-1");
          assert(row !== undefined, "the row exists");
          assertEqual(row.name, "Book", "payload applied");
        });
      },
    },
    {
      name: "a tampered envelope never reaches durable state",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const op = makeOp({ opId: "op-remote", deviceId: DEVICE_B, authorSeq: 1 });
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "op", op);
          const bytes = Buffer.from(envelope.body, "base64");
          bytes[bytes.length - 1] ^= 0xff;
          sockets[0].deliver({ ...envelope, body: bytes.toString("base64"), from: "conn-9" });
          await tick();

          assertEqual(await db.items.get("item-1"), undefined, "nothing written");
          assertEqual(await db.ops.get("op-remote"), undefined, "no op recorded");
        });
      },
    },
    {
      name: "an envelope for another room is dropped before the decrypt",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const op = makeOp({ opId: "op-remote", deviceId: DEVICE_B, authorSeq: 1 });
          const envelope = await seal(ROOM_KEY, "room-other", 1, "op", op);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          assertEqual(await db.items.get("item-1"), undefined, "nothing written");
        });
      },
    },
    {
      name: "a sealed body's deviceId is attributed to its connection",
      async run() {
        // The spec never defines connId → deviceId, but the ack rule needs it.
        // The sealed body is the only authenticated source.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const request = { requestId: "r1", cursors: {}, deviceId: DEVICE_B };
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "catchup-request", request);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          assertEqual(engine.deviceIdOf("conn-9"), DEVICE_B, "attributed");
          assertEqual(engine.deviceIdOf("conn-8"), null, "unknown stays unknown");
        });
      },
    },
    {
      name: "sendOp seals the op and counts the attempt",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const op = makeOp({ opId: "op-1", authorSeq: 1 });
          await db.ops.put(op);
          await db.outbox.put({
            opId: "op-1",
            roomId: ROOM_A,
            deviceId: DEVICE_A,
            authorSeq: 1,
            state: "pending",
            attempts: 0,
            createdAt: 0,
          });

          assertEqual(await engine.sendOp(op), true, "sent");
          const frame = sockets[0].sent.at(-1);
          assertEqual(frame.kind, "op", "kind");
          assertEqual(frame.roomId, ROOM_A, "roomId");
          assertEqual((await db.outbox.get("op-1")).attempts, 1, "attempt counted");
        });
      },
    },
    {
      name: "sendOp with no socket reports failure and counts nothing",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: null });
          const { engine } = makeEngine(db);
          await engine.start();

          const op = makeOp({ opId: "op-1", authorSeq: 1 });
          await db.outbox.put({
            opId: "op-1",
            roomId: ROOM_A,
            deviceId: DEVICE_A,
            authorSeq: 1,
            state: "pending",
            attempts: 0,
            createdAt: 0,
          });

          assertEqual(await engine.sendOp(op), false, "not sent");
          assertEqual((await db.outbox.get("op-1")).attempts, 0, "no attempt");
        });
      },
    },
    {
      name: "drainOutbox sends in authorSeq order",
      async run() {
        await withDb(async (db) => {
          // A reachable peer with no cursor keeps the entries pending; a solo
          // room would ack them all and leave nothing to send.
          await seedRoom(db, {
            relayUrl: RELAY,
            roster: [
              { deviceId: DEVICE_A, pub: pubFor(DEVICE_A), role: "owner", addedAt: 0 },
              { deviceId: DEVICE_B, pub: pubFor(DEVICE_B), role: "writer", addedAt: 0 },
            ],
            lastSeen: { [DEVICE_B]: NOW },
          });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          for (const seq of [3, 1, 2]) {
            await db.ops.put(makeOp({ opId: `op-${seq}`, authorSeq: seq }));
            await db.outbox.put({
              opId: `op-${seq}`,
              roomId: ROOM_A,
              deviceId: DEVICE_A,
              authorSeq: seq,
              state: "pending",
              attempts: 0,
              createdAt: 0,
            });
          }

          assertEqual(await engine.drainOutbox(), 3, "three sent");
          const sent = sockets[0].sent.filter((f) => f.kind === "op");
          assertEqual(sent.length, 3, "three op frames");
        });
      },
    },
    {
      name: "presence PUSHES our pending ops, not just pulls history",
      async run() {
        // The bug this pins: `drainOutbox` had no caller in the app at all.
        // The engine pulled through catch-up and never sent its own ops, so
        // two devices sharing a room key still never converged — the outbox
        // just grew while the panel showed "pending N".
        await withDb(async (db) => {
          await seedRoom(db, {
            relayUrl: RELAY,
            roster: [
              { deviceId: DEVICE_A, pub: pubFor(DEVICE_A), role: "owner", addedAt: 0 },
              { deviceId: DEVICE_B, pub: pubFor(DEVICE_B), role: "writer", addedAt: 0 },
            ],
            lastSeen: { [DEVICE_B]: NOW },
          });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));
          await db.outbox.put({
            opId: "op-1",
            roomId: ROOM_A,
            deviceId: DEVICE_A,
            authorSeq: 1,
            state: "pending",
            attempts: 0,
            createdAt: 0,
          });

          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const sent = sockets[0].sent.filter((f) => f.kind === "op");
          assertEqual(sent.length, 1, "the pending op went out on presence");
        });
      },
    },
    {
      name: "the drain timer pushes an op minted after presence settled",
      async run() {
        // Presence only fires on a membership change, so an op created while
        // the room is already connected needs the timer or it never leaves.
        await withDb(async (db) => {
          await seedRoom(db, {
            relayUrl: RELAY,
            roster: [
              { deviceId: DEVICE_A, pub: pubFor(DEVICE_A), role: "owner", addedAt: 0 },
              { deviceId: DEVICE_B, pub: pubFor(DEVICE_B), role: "writer", addedAt: 0 },
            ],
            lastSeen: { [DEVICE_B]: NOW },
          });
          const { engine, sockets } = makeEngine(db, { drainInterval: 20 });
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));
          await db.outbox.put({
            opId: "op-1",
            roomId: ROOM_A,
            deviceId: DEVICE_A,
            authorSeq: 1,
            state: "pending",
            attempts: 0,
            createdAt: 0,
          });

          await tick(80);
          const sent = sockets[0].sent.filter((f) => f.kind === "op");
          // More than one is correct: the entry stays pending until a peer's
          // cursor covers it, so every tick re-sends. The assertion is that
          // the timer drained it at all — without the timer it is zero.
          assert(sent.length >= 1, `the timer drained it, got ${sent.length}`);
          assertEqual(sent[0].kind, "op", "an op frame");
          engine.stop();
        });
      },
    },
    {
      name: "requestCatchup with no presence is a no-op",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          assertEqual(await engine.requestCatchup(), null, "no requestId");
          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "catchup-request").length,
            0,
            "nothing sent",
          );
        });
      },
    },
    {
      name: "the room key never appears in a plaintext frame",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const wire = JSON.stringify(sockets[0].sent);
          assert(!wire.includes(ROOM_KEY), "the key is not on the wire");
          assert(!wire.includes("roomKey"), "no frame names the key");
          for (const frame of sockets[0].sent) {
            if (frame.kind === undefined) continue;
            assertEqual(typeof frame.body, "string", "sealed frames carry only a body");
          }
        });
      },
    },

    // ── Adoption proofs (§6.6: three sources, all of them) ─────────────────

    {
      name: "a catch-up request's cursors are recorded as adoption proof",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const request = { requestId: "r1", cursors: { [DEVICE_A]: 3 }, deviceId: DEVICE_B };
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "catchup-request", request);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          const room = await db.meta.get(`room:${ROOM_A}`);
          assertEqual(room.peerCursors[DEVICE_B][DEVICE_A], 3, "recorded");
        });
      },
    },
    {
      name: "an audit's high-water marks are recorded as adoption proof",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const audit = { highWater: { [DEVICE_A]: 4 }, counts: {}, digest: "x", deviceId: DEVICE_B };
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "audit", audit);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          const room = await db.meta.get(`room:${ROOM_A}`);
          assertEqual(room.peerCursors[DEVICE_B][DEVICE_A], 4, "recorded");
        });
      },
    },
    {
      name: "a release build with no VITE_RELAY_URL has NO default relay",
      async run() {
        // The shipping bug this pins: the localhost dev relay was the
        // unconditional fallback, so a production bundle with no env var
        // inlined `ws://localhost:8000/ws` into every phone and the engine spent
        // its retry ladder dialling the device itself. A release must have no
        // fallback at all; an unpaired room then stays local, which is the
        // plan's own rule.
        assertEqual(
          resolveDefaultRelayUrl({ DEV: false }),
          null,
          "release + unconfigured = no relay, not localhost",
        );
        assertEqual(
          resolveDefaultRelayUrl({ DEV: false, VITE_RELAY_URL: "wss://relay.example/ws" }),
          "wss://relay.example/ws",
          "release + configured = the operator's URL",
        );
        assertEqual(
          resolveDefaultRelayUrl({ DEV: false, VITE_RELAY_URL: "" }),
          null,
          "an empty build arg is not a relay",
        );
        assertEqual(
          resolveDefaultRelayUrl({ DEV: true }),
          "ws://localhost:8000/ws",
          "`npm run dev` still finds the local relay with no configuration",
        );
        assertEqual(
          resolveDefaultRelayUrl(undefined),
          "ws://localhost:8000/ws",
          "no env at all is not a release — Node and the harness keep the dev relay",
        );
      },
    },
    {
      name: "sendAudit seals the adopted map and a digest",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 3 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));
          await db.ops.put(makeOp({ opId: "op-2", authorSeq: 2 }));

          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          assertEqual(await engine.sendAudit(), true, "sent");
          const frame = sockets[0].sent.at(-1);
          assertEqual(frame.kind, "audit", "kind");

          const body = await open(ROOM_KEY, frame);
          assertEqual(body.highWater[DEVICE_A], 2, "own nextAuthorSeq - 1");
          // The old `counts` field counted stored ops; it is gone, because the
          // digest's log-shaped half is now the ADOPTED depth — the same map —
          // and compaction makes a stored-op count differ between healthy peers.
          assertEqual(body.counts, undefined, "no second log-shaped field to disagree with");
          assertEqual(typeof body.digest, "string", "digest present");
          assertEqual(body.digest.length, 64, "sha256 hex");
        });
      },
    },
    {
      name: "an audit that agrees changes nothing",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 2 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));

          const { engine, sockets, statuses } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const digest = await localAuditDigest(db, await readRoom(db, ROOM_A), DEVICE_A);
          const audit = { highWater: { [DEVICE_A]: 1 }, digest };
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "audit", audit);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          assert(!statuses.includes("attention"), "no attention");
          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "catchup-request").length,
            0,
            "no catch-up",
          );
        });
      },
    },
    {
      name: "an audit mismatch with different high-water is rung 1: catch up",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 2 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));

          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();
          const before = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;

          const audit = { highWater: { [DEVICE_A]: 9 }, counts: {}, digest: "wrong" };
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "audit", audit);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          const after = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;
          assert(after > before, "a catch-up was requested");
        });
      },
    },
    {
      name: "an audit mismatch with the SAME high-water is rung 2: attention",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 2 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));

          const { engine, sockets, statuses } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const audit = { highWater: { [DEVICE_A]: 1 }, counts: {}, digest: "wrong" };
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "audit", audit);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          assert(statuses.includes("attention"), "reducer non-determinism surfaced");
        });
      },
    },

    // ── The suppression ladder (§6.6 step 1) ───────────────────────────────

    {
      name: "a non-elected member serves after RESPONDER_SUPPRESS if nobody starts",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 2 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));

          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          // conn-0 is lower and covers, so we are rank 1.
          sockets[0].deliver({ type: "presence", members: ["conn-0", "conn-1"] });
          await tick();
          const audit = { highWater: { [DEVICE_B]: 5 }, counts: {}, digest: "x" };
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "audit", audit)),
            from: "conn-0",
          });
          await tick();

          const request = { requestId: "r1", cursors: {}, deviceId: DEVICE_B };
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-request", request)),
            from: "conn-9",
          });

          await tick(50);
          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "catchup-reply").length,
            0,
            "suppressed at first",
          );

          await tick(RESPONDER_SUPPRESS + 150);
          assert(
            sockets[0].sent.filter((f) => f.kind === "catchup-reply").length > 0,
            "served after the window",
          );
        });
      },
    },
    {
      name: "a catchup-started notice cancels the suppression timer",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 2 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));

          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({ type: "presence", members: ["conn-0", "conn-1"] });
          await tick();
          const audit = { highWater: { [DEVICE_B]: 5 }, counts: {}, digest: "x" };
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "audit", audit)),
            from: "conn-0",
          });
          await tick();

          const request = { requestId: "r1", cursors: {}, deviceId: DEVICE_B };
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-request", request)),
            from: "conn-9",
          });
          await tick(20);

          // conn-0 announces it started, so we stand down.
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "control", {
              type: "catchup-started",
              requestId: "r1",
            })),
            from: "conn-0",
          });

          await tick(RESPONDER_SUPPRESS + 150);
          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "catchup-reply").length,
            0,
            "never served",
          );
        });
      },
    },
    {
      name: "the elected member announces before it serves",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, nextAuthorSeq: 2 });
          await db.ops.put(makeOp({ opId: "op-1", authorSeq: 1 }));

          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-1"] });
          await tick();

          const request = { requestId: "r1", cursors: {}, deviceId: DEVICE_B };
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-request", request)),
            from: "conn-9",
          });
          await tick();

          const kinds = sockets[0].sent.map((f) => f.kind).filter(Boolean);
          const startedAt = kinds.indexOf("control");
          const replyAt = kinds.indexOf("catchup-reply");
          assert(startedAt !== -1, "announced");
          assert(replyAt !== -1, "served");
          assert(startedAt < replyAt, "announcement precedes the reply");
        });
      },
    },

    // ── Restartable catch-up ───────────────────────────────────────────────

    {
      name: "a chunk gap restarts the catch-up instead of stalling forever",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const requestId = await engine.requestCatchup();
          assert(typeof requestId === "string", "a request was made");
          const before = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;

          // chunkNo 1 with no chunk 0: a lost chunk. The session cannot verify
          // a partial range, so it must restart rather than stay broken.
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
              requestId,
              chunkNo: 1,
              ops: [],
            })),
            from: "conn-9",
          });
          await tick();

          assertEqual(engine.collector(requestId), undefined, "the broken collector is dropped");
          const after = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;
          assert(after > before, "a fresh catch-up was requested");
        });
      },
    },
    {
      name: "a served snapshot is adopted as the base, and completion is reported once",
      async run() {
        // The serving half, end to end through the engine. The source room is
        // COMPACTED and PRUNED, so its reply only makes sense as "snapshot, then
        // the ops above its cutoff" — and the target starts with the room record
        // and no rows, which is the state of a device that joined afterwards.
        const source = await freshDb();
        const target = await freshDb();
        try {
          const { room } = await createRoom(
            { relayUrl: null, name: "Served", type: "personal", avatarEmoji: "📦" },
            { db: source, getDeviceId: async () => DEVICE_A },
          );
          const uuid = fixedUuid("serve");
          const opts = { deviceId: DEVICE_A, now: () => NOW, uuid };
          const location = await executeCommand(
            source,
            {
              cmdId: "serve-1",
              roomId: room.roomId,
              kind: "putLocation",
              location: { name: "Shelf A", icon: "📦", description: "" },
            },
            opts,
          );
          const item = await executeCommand(
            source,
            {
              cmdId: "serve-2",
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
            opts,
          );
          await executeCommand(
            source,
            {
              cmdId: "serve-3",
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
            opts,
          );
          await source.outbox.toCollection().modify({ state: "acked" });
          const compacted = await compactRoom(source, room.roomId, {
            tailOps: 1,
            now: () => NOW,
            force: true,
          });
          assertEqual(compacted.pruned, true, "the source really did prune");
          const live = await readRoom(source, room.roomId);
          const reply = await serveCatchup(
            source,
            live,
            { requestId: "req-fixed", cursors: {}, deviceId: DEVICE_B },
            { deviceId: DEVICE_A },
          );
          assert(reply[0].snapshot !== undefined, "the reply leads with a snapshot");

          // The target: same room, no rows, and the engine as DEVICE_B.
          await writeRoom(target, { ...live, relayUrl: RELAY, cursorIn: {}, nextAuthorSeq: 1 });
          const settled = [];
          const { engine, sockets } = makeEngine(target, {
            roomId: room.roomId,
            deviceId: DEVICE_B,
            randomUUID: () => "req-fixed",
            onCatchupComplete: () => settled.push("complete"),
            // A REAL clock: `isComplete` compares `endAt` against it, and the
            // suite's frozen `NOW` would make SETTLE unreachable by design.
            now: () => Date.now(),
          });
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();
          const requestId = await engine.requestCatchup();
          assertEqual(requestId, "req-fixed", "the settled request id");

          for (const body of reply) {
            sockets[0].deliver({
              ...(await seal(live.roomKey, live.roomId, live.keyGen, "catchup-reply", body)),
              from: "conn-9",
            });
            await tick();
          }

          // The snapshot materialised the prefix and the tail applied on top, in
          // that order: the row's name is the tail's, and nothing else exists.
          assertEqual(await target.locations.count(), 1, "the location came from the snapshot");
          const rows = await target.items.toArray();
          assertEqual(rows.length, 1, "one item, not two");
          assertEqual(rows[0].name, "Second", "and the tail op renamed it");
          assertEqual(
            (await readRoom(target, room.roomId)).cursorIn[DEVICE_A],
            compacted.covered + compacted.tail,
            "the cursor moved with the rows: past the cutoff, then past the tail",
          );

          // §15.11's gate is a verified digest AND a clear SETTLE, so the hook
          // fires only after the window — not when the end marker arrives.
          assertEqual(settled.length, 0, "no completion claim inside SETTLE");
          await tick(SETTLE + 100);
          assertEqual(settled.length, 1, "exactly one completion, after SETTLE");
          assertEqual(engine.currentStatus, "synced", "and the room is synced");
          engine.stop();
        } finally {
          await disposeDb(source);
          await disposeDb(target);
        }
      },
    },
    {
      name: "a peer that cannot cover the range puts the room in attention, not synced",
      async run() {
        // The 7b prerequisite, end to end: a responder that pruned its early
        // history answers with `lowWater` above what we need. Nothing may be
        // adopted and the badge must stop claiming `synced` — "waiting-peer"
        // would be a worse lie, because no retry against that peer can succeed.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, cursorIn: { [DEVICE_B]: 3 } });
          // A constant request id, so the presence-triggered request and this
          // one are the SAME collector: otherwise the automatic one is still in
          // flight and the room is legitimately `syncing`, not `attention`.
          const { engine, sockets, statuses } = makeEngine(db, {
            randomUUID: () => "req-fixed",
          });
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const requestId = await engine.requestCatchup();
          assert(typeof requestId === "string", "a request was made");

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
              requestId,
              chunkNo: 0,
              ops: [],
              end: {
                count: 0,
                digest: await endDigest([]),
                lowWater: { [DEVICE_B]: 5 },
                responderCursors: { [DEVICE_B]: 9 },
                deviceId: DEVICE_B,
              },
            })),
            from: "conn-9",
          });
          await tick();

          assertEqual(engine.collector(requestId), undefined, "the unusable collector is dropped");
          assertEqual(engine.currentStatus, "attention", `status: ${statuses.join(",")}`);
          assertEqual(
            await db.ops.where("roomId").equals(ROOM_A).count(),
            0,
            "nothing was adopted from a range with a hole in it",
          );
          // And no cursor moved over the hole: the room still needs 4.
          assertEqual((await readRoom(db, ROOM_A)).cursorIn[DEVICE_B] ?? 0, 3, "cursor unchanged");
        });
      },
    },
    {
      name: "a refusal asks the NEXT peer instead of ending the round",
      async run() {
        // The fan-out is the whole point: one peer's truncated history says
        // nothing about the peer beside it. Dropping the round on the first
        // refusal would report a stuck room that another member could have
        // repaired.
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, cursorIn: { [DEVICE_B]: 3 } });
          const { engine, sockets } = makeEngine(db, {
            randomUUID: (() => {
              let n = 0;
              return () => `req-${++n}`;
            })(),
          });
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-1", "conn-2"] });
          await tick();

          const sent = () => sockets[0].sent.filter((f) => f.kind === "catchup-request");
          assertEqual(sent().length, 2, "the first request fanned out to both peers");

          // The request id is sealed inside the frame, so find the collector
          // from the known uuid sequence rather than guessing which call was it.
          const requestId = ["req-1", "req-2", "req-3", "req-4", "req-5"].find(
            (id) => engine.collector(id) !== undefined,
          );
          assert(requestId !== undefined, "the presence-triggered request is in flight");
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
              requestId,
              chunkNo: 0,
              ops: [],
              end: {
                count: 0,
                digest: await endDigest([]),
                lowWater: { [DEVICE_B]: 5 },
                responderCursors: { [DEVICE_B]: 9 },
                deviceId: DEVICE_B,
              },
            })),
            from: "conn-1",
          });
          await tick();

          const after = sent();
          assert(after.length > 2, "a fresh request went out");
          const retry = after.filter((frame) => frame.to === "conn-2");
          assert(retry.length >= 1, "and it went to the peer that has not refused");
          assertEqual(engine.currentStatus, "syncing", "the round is still open, not concluded");
        });
      },
    },
    {
      name: "a presence change retries the peers that refused",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY, cursorIn: { [DEVICE_B]: 3 } });
          const { engine, sockets } = makeEngine(db, { randomUUID: () => "req-fixed" });
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
              requestId: "req-fixed",
              chunkNo: 0,
              ops: [],
              end: {
                count: 0,
                digest: await endDigest([]),
                lowWater: { [DEVICE_B]: 5 },
                responderCursors: { [DEVICE_B]: 9 },
                deviceId: DEVICE_B,
              },
            })),
            from: "conn-9",
          });
          await tick();
          assertEqual(engine.currentStatus, "attention", "nobody left to ask");

          const before = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;
          // The same member, a new presence frame: its state may have changed
          // (a restore, a reload), so it is asked again rather than written off.
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();
          const after = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;
          assert(after > before, "the refuser is retried on presence");
        });
      },
    },
    {
      name: "a reply for a request we never made is ignored",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "catchup-reply", {
              requestId: "unknown",
              chunkNo: 0,
              ops: [],
            })),
            from: "conn-9",
          });
          await tick();

          assertEqual(engine.collector("unknown"), undefined, "no collector invented");
          assertEqual(sockets[0].closed, null, "socket still open");
        });
      },
    },

    // ── Session lifecycle (§6.6, §7.1) ─────────────────────────────────────

    {
      name: "suspend then resume inside the window keeps the socket",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, { hiddenDisconnect: 40 });
          await engine.start();
          sockets[0].open();
          await tick();

          engine.suspend();
          await tick(10);
          engine.resume();
          await tick(60);

          assertEqual(sockets[0].closed, null, "never closed");
          assertEqual(sockets.length, 1, "no reconnect");
        });
      },
    },
    {
      name: "suspend past the window disconnects with 1001",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db, { hiddenDisconnect: 20 });
          await engine.start();
          sockets[0].open();
          await tick();

          engine.suspend();
          await tick(60);

          assertEqual(sockets[0].closed.code, CLOSE.GOING_AWAY, "1001");
          assertEqual(engine.currentStatus, "offline", "offline");
        });
      },
    },
    {
      name: "resume after stop reconnects",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          engine.stop();
          assertEqual(engine.currentStatus, "offline", "stopped");

          engine.resume();
          await tick(60);

          assertEqual(sockets.length, 2, "reconnected");
          assertEqual(engine.currentStatus, "connecting", "connecting");
        });
      },
    },
    {
      name: "resume on a live socket asks for catch-up",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();
          const before = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;

          engine.resume();
          await tick();

          const after = sockets[0].sent.filter((f) => f.kind === "catchup-request").length;
          assert(after > before, "resync on resume");
        });
      },
    },

    // ── Replay (Gate D) ────────────────────────────────────────────────────

    {
      name: "a replayed envelope is absorbed, not re-applied",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          const op = makeOp({ opId: "op-remote", deviceId: DEVICE_B, authorSeq: 1 });
          const envelope = await seal(ROOM_KEY, ROOM_A, 1, "op", op);
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();
          sockets[0].deliver({ ...envelope, from: "conn-9" });
          await tick();

          assertEqual((await db.ops.toArray()).length, 1, "one op");
          assertEqual((await db.items.toArray()).length, 1, "one row");
        });
      },
    },
    // ── Blobs (§6.6, §15.4) ────────────────────────────────────────────────

    {
      name: "requestBlob fans out to every presence member",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-8", "conn-9"] });
          await tick();

          const requestId = await engine.requestBlob("abc123");
          assert(typeof requestId === "string", "a requestId");

          const requests = sockets[0].sent.filter((f) => f.kind === "blob-request");
          assertEqual(requests.length, 2, "one per member");
          assertDeepEqual(
            requests.map((f) => f.to).sort(),
            ["conn-8", "conn-9"],
            "targeted at each",
          );
        });
      },
    },
    {
      name: "requestBlob with no presence is a no-op",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          assertEqual(await engine.requestBlob("abc123"), null, "no requestId");
          assertEqual(
            sockets[0].sent.filter((f) => f.kind === "blob-request").length,
            0,
            "nothing sent",
          );
        });
      },
    },
    {
      name: "a second request for the same hash reuses the transfer",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const first = await engine.requestBlob("abc123");
          const second = await engine.requestBlob("abc123");
          assertEqual(first, second, "one outstanding transfer per room");
        });
      },
    },
    {
      name: "a verified blob is written to files and announced",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const blobs = [];
          const { engine, sockets } = makeEngine(db, { onBlob: (hash) => blobs.push(hash) });
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const bytes = new Uint8Array(500).fill(4);
          const hash = await sha256Hex(bytes);
          const requestId = await engine.requestBlob(hash);

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "file-chunk", {
              requestId,
              seq: 0,
              bytes: bytesToB64(bytes),
              totalBytes: bytes.byteLength,
              totalChunks: 1,
              contentType: "image/webp",
              deviceId: DEVICE_B,
            })),
            from: "conn-9",
          });
          await tick();

          const row = await db.files.get([ROOM_A, hash]);
          assert(row !== undefined, "stored");
          assertEqual(row.contentType, "image/webp", "contentType");
          assertEqual(row.size, 500, "size");
          assertDeepEqual(blobs, [hash], "announced once");
          assertEqual(engine.transfer(requestId), undefined, "transfer retired");
        });
      },
    },
    {
      name: "a blob whose bytes do not hash to its name is never stored",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          const bytes = new Uint8Array(500).fill(4);
          const wrongHash = await sha256Hex(new Uint8Array(500).fill(5));
          const requestId = await engine.requestBlob(wrongHash);

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "file-chunk", {
              requestId,
              seq: 0,
              bytes: bytesToB64(bytes),
              totalBytes: bytes.byteLength,
              totalChunks: 1,
              contentType: "image/webp",
              deviceId: DEVICE_B,
            })),
            from: "conn-9",
          });
          await tick();

          assertEqual(await db.files.get([ROOM_A, wrongHash]), undefined, "nothing written");
          assertEqual(engine.transfer(requestId).failedWith, "hash-mismatch", "named failure");
        });
      },
    },
    {
      name: "a negative answer keeps the transfer open for other peers",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-8", "conn-9"] });
          await tick();

          const requestId = await engine.requestBlob("abc123");
          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "file-chunk", {
              requestId,
              seq: NEGATIVE_SEQ,
              deviceId: DEVICE_B,
            })),
            from: "conn-8",
          });
          await tick();

          const transfer = engine.transfer(requestId);
          assert(transfer !== undefined, "still open");
          assertEqual(transfer.isFailed, false, "not a failure");
          assertDeepEqual(transfer.notHeld, [DEVICE_B], "recorded");
        });
      },
    },
    {
      name: "activeTransfers lists what GC must not delete",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();
          sockets[0].deliver({ type: "presence", members: ["conn-9"] });
          await tick();

          await engine.requestBlob("abc123");
          assertDeepEqual(engine.activeTransfers(), ["abc123"], "in flight");
        });
      },
    },
    {
      name: "a blob-request for a held blob is answered with its chunks",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const bytes = new Uint8Array(300).fill(6);
          const hash = await sha256Hex(bytes);
          await db.files.put({
            roomId: ROOM_A,
            hash,
            bytes,
            contentType: "image/webp",
            size: bytes.byteLength,
            createdAt: 0,
          });

          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "blob-request", {
              requestId: "r1",
              hash,
              deviceId: DEVICE_B,
            })),
            from: "conn-9",
          });
          await tick();

          const chunks = sockets[0].sent.filter((f) => f.kind === "file-chunk");
          assertEqual(chunks.length, 1, "one chunk");
          assertEqual(chunks[0].to, "conn-9", "routed to the requester only");
        });
      },
    },
    {
      name: "a blob-request for a missing blob is answered NEGATIVE",
      async run() {
        await withDb(async (db) => {
          await seedRoom(db, { relayUrl: RELAY });
          const { engine, sockets } = makeEngine(db);
          await engine.start();
          sockets[0].open();
          await tick();

          sockets[0].deliver({
            ...(await seal(ROOM_KEY, ROOM_A, 1, "blob-request", {
              requestId: "r1",
              hash: "nope",
              deviceId: DEVICE_B,
            })),
            from: "conn-9",
          });
          await tick();

          const chunks = sockets[0].sent.filter((f) => f.kind === "file-chunk");
          assertEqual(chunks.length, 1, "one frame");
          const body = await open(ROOM_KEY, chunks[0]);
          assertEqual(body.seq, NEGATIVE_SEQ, "seq -1");
        });
      },
    },
  ],
};
