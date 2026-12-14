/**
 * relay.mjs — an in-memory stand-in for the real relay, for two-engine tests.
 *
 * `sync.test.mjs` drives ONE engine against a scripted socket: it proves the
 * engine's behaviour, not that two devices converge. This routes frames
 * between engines the way `backend/app/relay/` does — hello registers a
 * connection, presence goes to every member including the newcomer, a `to:`
 * frame is delivered to that connection only, and an untargeted envelope is
 * broadcast to the room.
 *
 * It also models MULTIPLEXING: a socket may hold several rooms, adopted
 * through `join` frames and answered with `joined` (exactly like
 * `backend/app/relay/endpoint.py`'s `_handle_join`). That is not a detail — a
 * shared wire means one connection serves several rooms, and every room's
 * presence names that ONE connection id. A fake that dropped `join` on the
 * floor made "the second room on a wire" untestable, which is how a shelf
 * could load, pair, list both devices, and still never send a row.
 *
 * It is deliberately NOT a second implementation of the relay's admission
 * rules. There is no origin check, no keyGen check, no queue bound, no
 * heartbeat. Those are `backend/tests/`'s job. What this reproduces is the
 * ROUTING, because routing is what decides whether two devices converge.
 */

/**
 * @param {{ dropBroadcast?: boolean }} [options] `dropBroadcast` makes the
 *   relay silently swallow untargeted envelopes — the "push is broken" case,
 *   so a test can prove catch-up still repairs it.
 */
export function makeRelay(options = {}) {
  /** connId → { socket, rooms: Map<roomId, hash> } */
  const conns = new Map();
  /** Every socket the factory handed out, in creation order. */
  const sockets = [];
  const log = [];

  function membersOf(roomId) {
    return [...conns.entries()]
      .filter(([, entry]) => entry.rooms.has(roomId))
      .map(([connId]) => connId)
      .sort();
  }

  function hashOf(roomId) {
    return [...conns.values()].find((entry) => entry.rooms.has(roomId))?.rooms.get(roomId) ?? "";
  }

  function presence(roomId) {
    // `hash` names WHICH room this presence is about, and it is REQUIRED: a
    // socket can carry several rooms (`socketHub.ts`), and the hub routes
    // presence by hash exactly like the real relay (`backend/app/relay/
    // protocol.py`'s `presence_frame`). A frame without it is dropped by every
    // engine on the wire, which looked exactly like "sync never starts".
    const frame = { type: "presence", hash: hashOf(roomId), members: membersOf(roomId) };
    for (const [connId, entry] of conns) {
      if (!entry.rooms.has(roomId)) continue;
      log.push({ to: connId, kind: "presence" });
      entry.socket.deliver(frame);
    }
  }

  function deliverTo(connId, frame) {
    const target = conns.get(connId);
    if (!target) return false;
    log.push({ to: connId, kind: frame.kind ?? frame.type });
    target.socket.deliver(frame);
    return true;
  }

  /** A `join` adopts ONE room on an already-admitted connection (§9). */
  function joinRoom(socket, connId, frame) {
    const entry = conns.get(connId);
    if (!entry) return; // a join before the hello is a frame on nothing
    if (typeof frame.roomId !== "string" || frame.roomId === "") return;
    entry.rooms.set(frame.roomId, frame.hash);
    socket.deliver({ type: "joined", hash: frame.hash, keyGen: frame.keyGen });
    log.push({ to: connId, kind: "joined" });
    presence(frame.roomId);
  }

  /** A `leave` drops one room and keeps the connection (§9). */
  function leaveRoom(connId, hash) {
    const entry = conns.get(connId);
    if (!entry) return;
    const roomId = [...entry.rooms.entries()].find(([, roomHash]) => roomHash === hash)?.[0];
    if (roomId === undefined) return;
    entry.rooms.delete(roomId);
    presence(roomId);
  }

  function socketFactory() {
    const socket = {
      connId: null,
      sent: [],
      closed: null,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      deliver(frame) {
        this.onmessage?.({ data: JSON.stringify(frame) });
      },
      send(data) {
        const frame = JSON.parse(data);
        this.sent.push(frame);

        if (frame.type === "hello") {
          this.connId = frame.connId;
          conns.set(frame.connId, {
            socket: this,
            rooms: new Map([[frame.roomId, frame.hash]]),
          });
          presence(frame.roomId);
          return;
        }
        if (frame.type === "join") {
          joinRoom(this, this.connId, frame);
          return;
        }
        if (frame.type === "leave") {
          leaveRoom(this.connId, frame.hash);
          return;
        }
        if (frame.type === "pong") return;

        // The relay stamps `from`, OVERWRITING anything the client sent
        // (review-2 P0-3). Without it a targeted catch-up reply cannot name a
        // peer, and the responder election has nothing to exclude.
        frame.from = this.connId;

        // An envelope. `to` is a connectionId; a miss is a drop, never a
        // broadcast (§9).
        if (typeof frame.to === "string") {
          deliverTo(frame.to, frame);
          return;
        }
        if (options.dropBroadcast) return;
        for (const [connId, entry] of conns) {
          // Room membership decides, NOT the connection: with multiplexing a
          // socket's other rooms must not see this one's frames.
          if (!entry.rooms.has(frame.roomId)) continue;
          if (connId === this.connId) continue;
          log.push({ to: connId, kind: frame.kind });
          entry.socket.deliver(frame);
        }
      },
      close(code, reason) {
        this.closed = { code, reason };
        if (this.connId) {
          const entry = conns.get(this.connId);
          conns.delete(this.connId);
          if (entry) for (const roomId of entry.rooms.keys()) presence(roomId);
        }
      },
      open() {
        this.onopen?.({});
      },
    };
    sockets.push(socket);
    return socket;
  }

  return {
    socketFactory,
    sockets,
    log,
    membersOf,
    /** Frames a given connection received, by kind. */
    received(connId, kind) {
      return log.filter((entry) => entry.to === connId && entry.kind === kind);
    },
  };
}
