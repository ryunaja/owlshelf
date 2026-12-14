/**
 * sync.ts — the socket lifecycle and the frame dispatcher (plan §6.6, §9).
 *
 * One `SyncEngine` per room. It owns the socket, the hello, presence, the
 * catch-up orchestration, and the outbox drain. It does NOT own the database
 * write path — every inbound op goes through `admitRemoteOp`, which is the one
 * reducer entry point, so a remote op and a local command converge by
 * construction.
 *
 * The socket is injected. That is not test scaffolding: the same engine runs in
 * a worker, in a tab, and in the harness, and the only thing that differs is
 * which `WebSocket` implementation it is handed.
 */

import { admitRemoteOp } from "./reduce";
import { adoptedByAuthor, auditMismatchAction, localAuditDigest } from "./audit";
import {
  BlobTransfer,
  BLOB_TIMEOUT,
  serveBlob,
  type BlobRequest,
  type FileChunk,
} from "./blob";
import {
  CatchupCollector,
  RESPONDER_SUPPRESS,
  SETTLE,
  buildCatchupRequest,
  responderLadder,
  serveCatchup,
  type CatchupReplyBody,
  type CatchupRequest,
} from "./catchup";
import type { OwlshelfDB } from "./db";
import {
  isEnvelope,
  matchesRoom,
  open,
  roomHash,
  seal,
  type Envelope,
  type EnvelopeKind,
} from "./envelope";
import { applyControlOp, canMintRoster, readControlOp, resetRecordOp } from "./control";
import { pruneRoom } from "./gc";
import { getDeviceKeys } from "./keys";
import { drainPlan, noteAttempt, recordPeerCursors, touchPeer } from "./outbox";
import { mintRosterClaim, mintRosterNonce, readRosterClaim, verifyRosterClaim } from "./roster";
import { admitDevice } from "./rooms";
import { getDeviceName } from "./deviceName";
import { readRoom } from "./roomMeta";
import { acceptSnapshot } from "./snapshot";
import type { Room, RosterMember, RowOp } from "./stores";

// ─── Status (§15.14) ───────────────────────────────────────────────────────

/**
 * The badge enum. Exhaustive and exclusive — the UI is built from this, not
 * from prose. `attention` is composed by the caller from the room's flags
 * (forked, quarantine, conflicts, sole-copy, waiting-for-peer); the engine
 * only reports the transport states.
 *
 * `device-offline` and `exhausted` are the two states that used to be
 * indistinguishable from "the relay is down": the first is the BROWSER losing
 * the network (nothing to retry, nothing to charge to the relay), the second is
 * the retry ladder giving up after `MAX_ATTEMPTS` and waiting for a human.
 */
/** Why a room is in `attention`, when the engine knows. */
export type SyncNotice = "rotation" | "gap";

export type SyncStatus =
  | "offline"
  | "device-offline"
  | "connecting"
  | "reconnecting"
  | "syncing"
  | "synced"
  | "waiting-peer"
  | "exhausted"
  | "attention";

// ─── Close codes (§15.4) ───────────────────────────────────────────────────

export const CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  TRY_LATER: 1013,
  ORIGIN_REFUSED: 4401,
  HANDSHAKE_TIMEOUT: 4402,
  ROOM_CAP: 4403,
  GENERATION_MISMATCH: 4404,
} as const;

/**
 * What to do about a close code.
 *
 * `stop` is the important one: 4401 means this origin will never be allowed,
 * and 4404 means the room was rotated and the device must re-pair. Retrying
 * either is an infinite loop against a permanent condition.
 */
export type CloseAction = "stop" | "reconnect" | "backoff";

export function closeAction(code: number): CloseAction {
  switch (code) {
    case CLOSE.NORMAL:
      return "stop";
    case CLOSE.GOING_AWAY:
      return "reconnect";
    case CLOSE.ORIGIN_REFUSED:
      return "stop";
    case CLOSE.GENERATION_MISMATCH:
      return "stop";
    case CLOSE.TRY_LATER:
    case CLOSE.HANDSHAKE_TIMEOUT:
    case CLOSE.ROOM_CAP:
      return "backoff";
    default:
      return "backoff";
  }
}

// ─── Backoff ───────────────────────────────────────────────────────────────

export const BACKOFF_BASE = 1000;
export const BACKOFF_MAX = 30_000;

/**
 * How many consecutive failed dials before the engine STOPS and waits.
 *
 * The ladder used to be unbounded, which is wrong in both directions: an
 * unreachable relay left a phone dialling every 30 seconds forever (battery,
 * and a badge that claimed "reconnecting" with no end), while a user who fixed
 * the relay had no way to tell the app to try NOW. Six attempts covers the real
 * cases — a relay restart, a laptop waking up, a Wi-Fi handover — and the last
 * gap is ~32 s, so the total is under a minute and a half of patience.
 *
 * Exhaustion is not a dead end: `resume()` (a tab coming back, the badge's
 * "Try again"), a new `online` event, and a manual `sync-retry` all reset the
 * counter to zero.
 */
export const MAX_ATTEMPTS = 6;

/**
 * How long a dial may hang before it counts as a failure.
 *
 * A WebSocket that never opens and never closes is not hypothetical: a
 * black-holed route, a proxy that accepts the TCP connection and never
 * completes the upgrade, a captive portal. Without this timer the engine sat in
 *  forever — no close, so no retry, so  never moved and
 * the retry cap could never be reached.  was an unbounded state,
 * which is the same defect as the old unbounded ladder wearing a different hat.
 *
 * 10s is longer than any healthy handshake (the relay's own deadline is 8s) and
 * short enough that a dead dial is visible within one attempt.
 */
export const CONNECT_TIMEOUT = 10_000;

/**
 * How long a catch-up request may go unanswered before the room stops claiming
 * to be syncing (§6.7 "mid-catch-up gating": `CATCHUP_FIRST_REPLY_TIMEOUT`,
 * default 20s).
 *
 * The plan mandates this and the code did not have it: a request with no
 * responder left the badge at `syncing` forever — the same defect as an
 * unbounded retry ladder, a state that can never end. The deadline is re-armed
 * on every accepted chunk, so a peer that answers once and then stalls is
 * bounded too, and it is cleared when the end marker verifies.
 */
export const CATCHUP_TIMEOUT = 20_000;

/**
 * Is this relay address reachable with NO network at all?
 *
 * `navigator.onLine` is a link-layer guess: a dev relay on loopback answers
 * perfectly while the browser insists it is offline (airplane mode, a `ws://`
 * dev box, a phone with Wi-Fi off but the app served from localhost). Pausing
 * the ladder for that would be the same class of lie in the other direction,
 * so loopback always counts as reachable.
 */
export function isLoopbackUrl(url: string): boolean {
  return /^(wss?|https?):\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url);
}

/** §6.6: a socket is session-scoped — hidden for this long means disconnect. */
export const HIDDEN_DISCONNECT = 20_000;

/** §6.6: the audit rides the heartbeat, roughly every 5 minutes. */
export const AUDIT_INTERVAL = 5 * 60_000;

/**
 * How often a connected engine pushes its own pending ops.
 *
 * The outbox is written by `executeCommand`, which the engine never sees, so
 * there is no commit event to hook. Without a timer the push half of sync
 * never runs at all: a peer pulls history through catch-up and never sends
 * its own, so two devices with the same room key still never converge.
 *
 * An entry stays pending until a peer's cursor covers it, and `drainPlan` does
 * not gate on `attempts` — so every tick re-sends whatever is still unacked.
 * That is the intended "re-send until adopted" behaviour, and it is why this is
 * 5s rather than 1s: a peer that is simply offline should not be re-sent the
 * same op 60 times a minute. Presence triggers an immediate drain, so the first
 * send is never delayed by a tick.
 *
 * `attempts` is a gate in exactly ONE place, and it is not this one:
 * `decideAck` refuses to ack an entry with zero attempts, because "acked" means
 * every peer has it and zero sends means nobody does. Without that, this timer
 * would ack a fresh mint before its first send and the owner would never
 * announce anything (§5.6, defect 3).
 */
export const DRAIN_INTERVAL = 5_000;

/** Exponential with full jitter, capped. `attempt` is 0-based. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_MAX, BACKOFF_BASE * 2 ** Math.min(attempt, 10));
  return Math.floor(random() * ceiling);
}

// ─── Socket seam ───────────────────────────────────────────────────────────

export interface SocketLike {
  /**
   * The connection id the RELAY knows this room by, when the socket is SHARED.
   *
   * A dedicated socket is identified by the `connId` in its hello, so this is
   * absent. A room on a shared wire (`socketHub.ts`) never sends a hello of its
   * own: it JOINS the connection another room already admitted, and the relay
   * therefore lists it in presence under THAT connection's id. An engine that
   * kept comparing presence against the id it minted would be invisible to its
   * own room — `peers` would include its own connection, the responder ladder
   * would never contain it, and it would never serve a catch-up request.
   */
  connId?: string | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

const defaultSocketFactory: SocketFactory = (url) =>
  new WebSocket(url) as unknown as SocketLike;

/**
 * Where a room that has no `relayUrl` of its own should dial — or nothing.
 *
 * `relayUrl` is per-room and written by pairing (§6.7), so a shared room carries
 * its own. This is the fallback for the ones that do not, and there are two
 * cases it must keep apart:
 *
 *  - **A build with `VITE_RELAY_URL`** gets that URL. That is the release shape.
 *  - **A release build without it gets NOTHING.** The localhost default is the
 *    dev relay (`backend/app/relay/app.py`), and a `ws://localhost:8000/ws`
 *    inlined into a phone's bundle is a socket to the phone itself: the engine
 *    would spend its whole retry ladder dialling it and the badge would blame a
 *    relay the user was never given. A room stays local until pairing hands it
 *    a relay, which is the plan's own rule ("a room nobody has paired with stays
 *    offline").
 *
 * `DEV` therefore gates the localhost default, not `VITE_RELAY_URL`: `npm run
 * dev` reaches the local relay with no configuration, and `npm run build` with
 * no env var cannot.
 */
export function resolveDefaultRelayUrl(
  env: { VITE_RELAY_URL?: string; DEV?: boolean } | undefined,
): string | null {
  const configured = env?.VITE_RELAY_URL;
  if (configured !== undefined && configured !== "") return configured;
  // `DEV === false` is the only signal that this is a RELEASE build, and it is
  // the one that matters: absent env (Node, the execution harness) is not a
  // release, so it keeps the dev relay and every fixture behaves as it did.
  return env?.DEV === false ? null : "ws://localhost:8000/ws";
}

export const DEFAULT_RELAY_URL: string | null = resolveDefaultRelayUrl(
  import.meta.env as { VITE_RELAY_URL?: string; DEV?: boolean } | undefined,
);

// ─── Engine ────────────────────────────────────────────────────────────────

export interface SyncEngineOptions {
  db: OwlshelfDB;
  roomId: string;
  deviceId: string;
  socketFactory?: SocketFactory;
  now?: () => number;
  randomUUID?: () => string;
  random?: () => number;
  onStatus?: (status: SyncStatus, notice: SyncNotice | null) => void;
  /** Called for every socket close, BEFORE the close is acted on.
   *
   *  Without this, a refused origin (4401) and an unreachable relay (1006)
   *  both surface as `offline` and nothing else — the operator cannot tell a
   *  misconfigured allowlist from a server that is not running. */
  onClose?: (code: number, reason: string) => void;
  /** Called for every successfully opened envelope, after dispatch. */
  onEnvelope?: (kind: EnvelopeKind, body: unknown, from: string | undefined) => void;
  /** Called when the room needs re-pairing (4404). */
  onRepairNeeded?: () => void;
  /** Called when a blob finished downloading and was verified + stored. */
  onBlob?: (hash: string) => void;
  /**
   * Called once per catch-up that reached a verified end digest AND cleared
   * SETTLE (§6.6). Nothing else in the engine may claim that state.
   *
   * It exists because §15.11 gates blob GC on exactly this: "GC may run only
   * after a catch-up end digest verifies AND the SETTLE window passes". A caller
   * that keyed off the `synced` STATUS instead would also fire on an unshared
   * shelf, where no digest was ever verified — a weaker claim wearing the same
   * word.
   */
  onCatchupComplete?: () => void;
  /** Dialled when the room has no `relayUrl` of its own. Omit to keep the
   *  plan's "a room nobody has paired with stays offline" behaviour. */
  defaultRelayUrl?: string;
  /** Test seam: §6.6's 20s hidden-disconnect window. */
  hiddenDisconnect?: number;
  /** Test seam: §6.6's ~5 min audit cadence. */
  auditInterval?: number;
  /** Test seam: how often a connected engine pushes its pending ops. */
  drainInterval?: number;
  /** Test seam: §15.4's 30s blob timeout. */
  blobTimeout?: number;
  /** Test seam: `MAX_ATTEMPTS`'s retry cap. */
  maxAttempts?: number;
  /** Test seam: `CONNECT_TIMEOUT`'s dial deadline. */
  connectTimeout?: number;
  /** Test seam: `CATCHUP_TIMEOUT`'s answer deadline. */
  catchupTimeout?: number;
}

/** How long a `roster-challenge` nonce stays spendable (§5.10). Long enough
 *  for a slow sealed round-trip, short enough that a captured claim is stale
 *  before it is useful. */
const ROSTER_CHALLENGE_TTL = 60_000;

/** The most challenges one engine will hold unspent. A peer that asks in a loop
 *  must not grow a map: the cap drops the oldest, which is the one nearest its
 *  own expiry anyway. */
const ROSTER_CHALLENGE_CAP = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Node keeps the event loop alive for a pending timer; a browser does not.
 * Unref where the runtime offers it, so a harness run can exit with an audit
 * scheduled instead of hanging for five minutes.
 */
function unref(timer: ReturnType<typeof setTimeout>): void {
  const handle = timer as unknown as { unref?: () => void };
  if (typeof handle.unref === "function") handle.unref();
}

export class SyncEngine {
  private readonly db: OwlshelfDB;
  private readonly roomId: string;
  private readonly deviceId: string;
  private readonly socketFactory: SocketFactory;
  private readonly now: () => number;
  private readonly randomUUID: () => string;
  private readonly random: () => number;
  private readonly onStatus: ((status: SyncStatus, notice: SyncNotice | null) => void) | undefined;
  private readonly onClose: ((code: number, reason: string) => void) | undefined;
  private readonly onEnvelope:
    | ((kind: EnvelopeKind, body: unknown, from: string | undefined) => void)
    | undefined;
  private readonly onRepairNeeded: (() => void) | undefined;
  private readonly onBlob: ((hash: string) => void) | undefined;
  private readonly onCatchupComplete: (() => void) | undefined;
  private readonly defaultRelayUrl: string | undefined;
  private readonly hiddenDisconnect: number;
  private readonly auditInterval: number;
  private readonly drainInterval: number;
  private readonly blobTimeout: number;
  private readonly maxAttempts: number;
  private readonly connectTimeout: number;
  private readonly catchupTimeout: number;

  private room: Room | null = null;
  private socket: SocketLike | null = null;
  private connId: string | null = null;
  private presence: string[] = [];
  private status: SyncStatus = "offline";
  /** Why, when the status is `attention`. */
  private notice: SyncNotice | null = null;
  private attempt = 0;
  /** Set by the host from `navigator.onLine` + the online/offline events. A
   *  device with no network is not a failed relay, and the ladder must not
   *  spend attempts on dials that could not have worked. */
  private deviceOnline = true;
  private stopped = true;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The dial deadline. See `CONNECT_TIMEOUT`. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while a dial is in flight, so a retry and a `resume()` cannot both
   *  open a socket. */
  private connecting = false;

  /** Serialises frame handling: `open()` is async, and interleaving two
   *  frames' awaits would let a chunk land out of order. */
  private frameQueue: Promise<void> = Promise.resolve();

  private readonly collectors = new Map<string, CatchupCollector>();
  /**
   * Peers that answered "I cannot cover the range", by connection id.
   *
   * The fan-out exists because no single peer may be the whole story, and a
   * refusal is exactly as partial as an answer: a peer that pruned its early
   * history cannot help, while the peer next to it can. So a refusal removes a
   * candidate for THIS attempt instead of ending it — only when every peer has
   * refused is the room genuinely stuck.
   *
   * Cleared on every presence change: a peer that gains history (a restore, a
   * reload from a fuller copy) must be tried again, and the set is small enough
   * that re-trying costs one frame per member.
   */
  private readonly refusedServers = new Set<string>();
  /** requestId → its answer deadline (see `CATCHUP_TIMEOUT`). */
  private readonly catchupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When a peer last proved it is talking to us (a verified envelope). The
   *  catch-up deadline uses it to tell "nobody answered" from "this peer is
   *  answering, just not with catch-up data". */
  private lastPeerContact = 0;
  /** connId → the high-water marks that peer advertised in its last audit. */
  private readonly highWater = new Map<string, Record<string, number>>();

  /** nonce → the peer a `roster-challenge` was issued to, and when. One entry
   *  per challenge in flight; deleted the moment a claim spends it, so a claim
   *  is single-use even when it is refused afterwards. */
  private readonly rosterChallenges = new Map<string, { deviceId: string; at: number }>();

  /** requestId → the suppression timer for a non-elected ladder position. */
  private readonly pendingServe = new Map<string, ReturnType<typeof setTimeout>>();
  /** requestIds some member has announced it is serving. Bounded, see noteStarted. */
  private readonly startedRequests = new Set<string>();

  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private auditTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  /** requestId → the in-flight download. One per room (§6.6). */
  private readonly transfers = new Map<string, BlobTransfer>();
  private readonly blobTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: SyncEngineOptions) {
    this.db = options.db;
    this.roomId = options.roomId;
    this.deviceId = options.deviceId;
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.now = options.now ?? Date.now;
    this.randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
    this.random = options.random ?? Math.random;
    this.onStatus = options.onStatus;
    this.onClose = options.onClose;
    this.onEnvelope = options.onEnvelope;
    this.onRepairNeeded = options.onRepairNeeded;
    this.onBlob = options.onBlob;
    this.onCatchupComplete = options.onCatchupComplete;
    this.defaultRelayUrl = options.defaultRelayUrl;
    this.hiddenDisconnect = options.hiddenDisconnect ?? HIDDEN_DISCONNECT;
    this.auditInterval = options.auditInterval ?? AUDIT_INTERVAL;
    this.drainInterval = options.drainInterval ?? DRAIN_INTERVAL;
    this.blobTimeout = options.blobTimeout ?? BLOB_TIMEOUT;
    this.maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
    this.connectTimeout = options.connectTimeout ?? CONNECT_TIMEOUT;
    this.catchupTimeout = options.catchupTimeout ?? CATCHUP_TIMEOUT;
  }

  get currentStatus(): SyncStatus {
    return this.status;
  }

  /**
   * The OTHER devices on the live connection.
   *
   * `presence` is the relay's raw member list and INCLUDES our own connection:
   * the relay sends presence to every member by design (`registry.py`'s
   * `broadcast_presence`), and the responder ladder needs to see ourselves in it
   * (`responderLadder` walks `presence`, and `covers()` compares our high-water
   * mark against the requester's cursors).
   *
   * Every other consumer wants PEERS, and conflating the two was a real defect:
   * a shelf with nobody else in it sent its catch-up request to its own
   * connection, the ladder elected no responder (we do not "cover" our own
   * cursors, so `covers()` is false), no reply ever arrived, and the badge sat
   * in "syncing" forever on a profile that had never been shared.
   */
  get peers(): readonly string[] {
    // `connId` is what THIS engine minted; on a shared wire the relay knows the
    // room by the connection's id instead, and `presence` speaks in those. See
    // `SocketLike.connId`.
    const self = this.relayConnId;
    if (self === null) return this.presence;
    return this.presence.filter((connId) => connId !== self);
  }

  /**
   * The connection id the relay lists us under for THIS room.
   *
   * A dedicated socket is admitted by its own hello, so the minted id is right.
   * A room that joined a shared wire never had a hello of its own and must use
   * the connection's id, which the hub exposes on the socket.
   */
  private get relayConnId(): string | null {
    const shared = this.socket?.connId ?? null;
    return typeof shared === "string" && shared !== "" ? shared : this.connId;
  }

  get members(): readonly string[] {
    return this.peers;
  }

  /** Failed dials since the last success or reset. Exposed so the dev panel and
   *  the tests can tell "still trying" from "given up". */
  get attempts(): number {
    return this.attempt;
  }

  get connectionId(): string | null {
    return this.relayConnId;
  }

  private setStatus(next: SyncStatus, notice: SyncNotice | null = null): void {
    // `notice` is compared too: two different causes share `attention` (a
    // rotation and a gap), and a user told "pending notice" about history no
    // device can supply is looking for a dialog that will not open.
    if (this.status === next && this.notice === notice) return;
    this.status = next;
    this.notice = notice;
    this.onStatus?.(next, notice);
  }

  /**
   * Run a background attempt whose failure must not become an unhandled
   * rejection.
   *
   * The expected failure is `DatabaseClosedError`: a tab closed, the database
   * was deleted, or an older tab holds the upgrade — none of which is a sync
   * failure, and all of which make every read in `connect()` throw. Before
   * this, `resume()` and the retry timer `void`ed those promises, so a closed
   * database surfaced as an unhandled rejection (executed: the harness reported
   * `DatabaseClosedError` against four suites) and, under Node's default
   * policy, killed the process. Reporting `offline` is the whole truthful
   * outcome: the next resume or `room-add` dials from scratch.
   */
  private background(promise: Promise<unknown>): void {
    void promise.catch(() => {
      this.setStatus("offline");
    });
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.stopped = false;
    // The dial comes FIRST. Retention is local storage work, and a `cmd:` scan
    // over a large `meta` table must not sit between the user and their
    // socket. Pruning first also opened a window in which `resume()` — a tab
    // reporting visible right after `room-add` does exactly that — could dial
    // before `connect()` did, leaving two sockets where the first is orphaned:
    // it keeps receiving frames, and its `onclose` later nulls `this.socket`
    // out from under the live one.
    await this.connect();
    await this.prune();
  }

  /**
   * §15.5/§6.6 retention, on the plan's own cadence ("checked on app open").
   *
   * A GC failure must never be a sync failure: a quota error or a corrupt
   * `cmd:` record here would otherwise leave the room permanently offline,
   * which is a far worse outcome than a table that stays too big for another
   * hour. The next start retries, and the floor row is only written after a
   * successful scan.
   */
  private async prune(): Promise<void> {
    try {
      await pruneRoom(this.db, this.roomId, this.now());
    } catch {
      // Deliberately swallowed — see above.
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.teardown(CLOSE.NORMAL, "client-stop");
    this.setStatus("offline");
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.hiddenTimer !== null) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
    this.clearConnectTimer();
    if (this.auditTimer !== null) {
      clearTimeout(this.auditTimer);
      this.auditTimer = null;
    }
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    for (const timer of this.pendingServe.values()) clearTimeout(timer);
    this.pendingServe.clear();
    // In-flight catch-up requests die with the connection: their requests named
    // connectionIds that no longer exist, and an unanswered one would otherwise
    // fire `waiting-peer` on a room that has just reconnected.
    for (const timer of this.catchupTimers.values()) clearTimeout(timer);
    this.catchupTimers.clear();
    this.collectors.clear();
  }

  // ── Session lifecycle (§6.6, §7.1) ───────────────────────────────────────

  /**
   * The tab became visible, the window came back online, or iOS restored the
   * page from BFCache.
   *
   * All three are the same action: resync. `pageshow` with `persisted` fires
   * NEITHER reload NOR `visibilitychange` on iOS, so a listener that only
   * watches visibility misses the most common mobile resume.
   */
  resume(): void {
    // A tab coming back, or the badge's "Try again", is a fresh start: the
    // ladder that was spent belongs to the previous attempt's network.
    this.attempt = 0;
    if (this.hiddenTimer !== null) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
    if (this.stopped) {
      this.stopped = false;
      this.background(this.connect());
      return;
    }
    if (!this.socket) {
      this.background(this.connect());
      return;
    }
    this.background(this.requestCatchup());
  }

  /**
   * The tab went hidden. Disconnect after `HIDDEN_DISCONNECT`, not at once:
   * a quick tab switch should not cost a reconnect, and a backgrounded phone
   * is going to be frozen by the OS anyway.
   */
  suspend(): void {
    if (this.hiddenTimer !== null) return;
    this.hiddenTimer = setTimeout(() => {
      this.hiddenTimer = null;
      if (this.stopped) return;
      // 1001 is "going away", which `closeAction` maps to an immediate
      // reconnect — so `resume()` finds a live socket rather than a backoff.
      this.teardown(CLOSE.GOING_AWAY, "hidden");
      this.setStatus("offline");
    }, this.hiddenDisconnect);
    unref(this.hiddenTimer);
  }

  /**
   * The browser's view of the network, pushed by the host.
   *
   * Going offline does NOT tear the socket down: an open socket is better
   * evidence than `navigator.onLine`, and a loopback relay answers regardless.
   * What it does is stop the ladder from spending attempts on dials that cannot
   * connect — the state the badge shows as "No network" instead of "Can't
   * reach the relay (1006)", which blamed the relay for a phone in a lift.
   */
  setDeviceOnline(online: boolean): void {
    if (this.deviceOnline === online) return;
    this.deviceOnline = online;
    if (!online) {
      if (this.retryTimer !== null) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      if (this.socket === null && !this.stopped) this.setStatus("device-offline");
      return;
    }
    // Back online: the failures that filled the ladder were network failures, so
    // it restarts from the top and dials at once instead of waiting out a
    // backoff the user cannot see.
    this.attempt = 0;
    if (!this.stopped && this.socket === null) this.background(this.connect());
  }

  /** Could a dial plausibly succeed right now? */
  private canDial(): boolean {
    if (this.deviceOnline) return true;
    // An open socket is its own evidence, and loopback is reachable with no
    // network at all (`isLoopbackUrl`). Only a real dial to a real host on a
    // device that says it has no network is pointless.
    if (this.socket !== null) return true;
    return isLoopbackUrl(this.room?.relayUrl ?? this.defaultRelayUrl ?? "");
  }

  private teardown(code: number, reason: string): void {
    const socket = this.socket;
    this.socket = null;
    this.connId = null;
    this.presence = [];
    if (this.auditTimer !== null) {
      clearTimeout(this.auditTimer);
      this.auditTimer = null;
    }
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    for (const timer of this.pendingServe.values()) clearTimeout(timer);
    this.pendingServe.clear();
    // The session is over: its dial deadline and its in-flight catch-up
    // requests all named a connection that no longer exists. Without this, a
    // timer firing after teardown schedules a stray retry (the connect timer)
    // or reports `waiting-peer` for a request whose peers are already gone.
    this.clearConnectTimer();
    for (const timer of this.catchupTimers.values()) clearTimeout(timer);
    this.catchupTimers.clear();
    this.collectors.clear();
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(code, reason);
    } catch {
      /* already gone */
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;

    // A scheduled retry and a `resume()` can both reach here — `resume()` sees
    // `socket === null` after a drop and dials, while the backoff timer is
    // still pending. Two concurrent attempts would orphan the first socket:
    // it keeps receiving frames, and its `onclose` later nulls `this.socket`
    // out from under the live one. A new attempt supersedes the scheduled one.
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.connecting) return;
    this.connecting = true;
    try {
      await this.openSocket();
    } finally {
      this.connecting = false;
    }
  }

  private async openSocket(): Promise<void> {
    const room = await readRoom(this.db, this.roomId);
    // `stop()` may have run while the room was being read (React StrictMode
    // mounts, unmounts, and remounts every effect). Dialling now would leave a
    // socket nobody owns.
    if (this.stopped) return;
    if (!room) {
      this.setStatus("offline");
      return;
    }
    this.room = room;

    // `relayUrl` is per-room and written by pairing (§6.7). Until pairing
    // exists the app supplies a default, so a fresh profile can reach the
    // relay without a manual step; a room that has its own URL always wins.
    const relayUrl = room.relayUrl ?? this.defaultRelayUrl ?? null;
    if (!relayUrl) {
      // No relay configured: a local-only room is not an error, it is a room
      // nobody has paired with yet. Stay offline rather than retrying.
      this.setStatus("offline");
      return;
    }

    if (!this.deviceOnline && !isLoopbackUrl(relayUrl)) {
      // Nothing to dial: the BROWSER has no network. This is not a relay
      // failure, and the ladder must not spend an attempt on it — the `online`
      // event resumes at once, and the badge says "No network" instead of
      // blaming the relay with a 1006.
      this.setStatus("device-offline");
      return;
    }

    this.setStatus("connecting");
    const connId = this.randomUUID();
    this.connId = connId;

    let socket: SocketLike;
    try {
      socket = this.socketFactory(relayUrl);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = socket;

    // A dial that never answers must not be waited on forever (CONNECT_TIMEOUT):
    // no  and no  means no retry is ever scheduled, so the cap
    // could never be reached and the badge said "Connecting…" indefinitely.
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      this.onClose?.(1006, "connect-timeout");
      this.teardown(1006, "connect-timeout");
      this.handleClose(1006);
    }, this.connectTimeout);
    unref(this.connectTimer);

    socket.onopen = () => {
      // A dial that worked clears the ladder: the failures before it were
      // network failures, not a misconfigured relay.
      this.clearConnectTimer();
      this.attempt = 0;
      void this.sendHello(room, connId);
    };
    socket.onmessage = (event) => {
      const raw = typeof event.data === "string" ? event.data : null;
      if (raw === null) return;
      this.frameQueue = this.frameQueue
        .then(() => this.handleFrame(raw))
        .catch(() => {
          /* a bad frame is dropped, never fatal */
        });
    };
    socket.onclose = (event) => {
      this.onClose?.(event.code, event.reason);
      this.handleClose(event.code);
    };
    socket.onerror = () => {
      /* onclose always follows; nothing to do here */
    };
  }

  /**
   * Re-read the room so `cursorIn` and `nextAuthorSeq` are CURRENT.
   *
   * `this.room` is loaded once in `connect()`. Every path that ADVERTISES our
   * position — catch-up requests, catch-up replies, audits — reads the
   * counters from it, so a long-lived connection would advertise the position
   * it had at connect time. The visible symptom is the peer's outbox never
   * clearing: it is told we adopted nothing, so it keeps the entry pending
   * forever. The counters only ever move forward, so refreshing is safe.
   */
  private async currentRoom(): Promise<Room | null> {
    const room = await readRoom(this.db, this.roomId);
    if (!room) return null;
    this.room = room;
    return room;
  }

  private async sendHello(room: Room, connId: string): Promise<void> {
    const hash = await roomHash(room.roomKey);
    this.sendRaw({
      v: 1,
      type: "hello",
      connId,
      roomId: room.roomId,
      keyGen: room.keyGen,
      hash,
    });
    this.scheduleAudit();
    this.scheduleDrain();
  }

  /** The audit rides the heartbeat cadence (§6.6). */
  private scheduleAudit(): void {
    if (this.auditTimer !== null) clearTimeout(this.auditTimer);
    this.auditTimer = setTimeout(() => {
      this.auditTimer = null;
      void this.sendAudit().finally(() => {
        if (!this.stopped && this.socket) this.scheduleAudit();
      });
    }, this.auditInterval);
    unref(this.auditTimer);
  }

  /**
   * Push our own pending ops, on a loop, while connected.
   *
   * This is the push half of sync. `drainOutbox` had no caller in the app at
   * all: the engine pulled history through catch-up and never sent its own
   * ops, so two devices sharing a room key still never converged — the outbox
   * just grew. The trigger cannot be a commit event, because `executeCommand`
   * lives in the tab and the engine never sees it, so it is a timer.
   */
  private scheduleDrain(): void {
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      void this.drainOutbox()
        .catch(() => {
          /* a closed DB or a dead socket: the next tick retries */
        })
        .finally(() => {
          if (!this.stopped && this.socket) this.scheduleDrain();
        });
    }, this.drainInterval);
    unref(this.drainTimer);
  }

  /**
   * Send one consistency audit.
   *
   * Always asynchronous: local transactions commit immediately (offline-first)
   * and nothing ever blocks on a peer's confirmation. This is an audit, not a
   * distributed commit.
   */
  async sendAudit(): Promise<boolean> {
    const room = await this.currentRoom();
    if (!room || !this.socket) return false;
    // One map, digested AND advertised: `counts` used to be a second field
    // counting stored ops, which compaction makes differ between healthy peers
    // (one pruned, one not). The digest's log-shaped half is the ADOPTED depth,
    // which is the same map the message already carries as `highWater`.
    const highWater = adoptedByAuthor(room, this.deviceId);
    const digest = await localAuditDigest(this.db, room, this.deviceId);
    // `deviceId` is sealed alongside the marks for the same reason the catch-up
    // bodies carry it: presence only names connectionIds, and the ack rule
    // needs to attribute these marks to a roster member. Without it the audit
    // is unattributable and its adoption proof is discarded.
    return this.sendEnvelope("audit", {
      highWater,
      digest,
      deviceId: this.deviceId,
    });
  }

  private handleClose(code: number): void {
    this.socket = null;
    this.connId = null;
    this.presence = [];
    if (this.stopped) {
      this.setStatus("offline");
      return;
    }

    const action = closeAction(code);
    if (action === "stop") {
      this.stopped = true;
      this.setStatus("offline");
      if (code === CLOSE.GENERATION_MISMATCH) this.onRepairNeeded?.();
      return;
    }
    if (action === "reconnect") {
      // 1001 is a tab going hidden, not a failure: reconnect immediately and
      // do not inflate the backoff, or a backgrounded phone would take 30s to
      // resume after every visibility change.
      this.attempt = 0;
      this.background(this.connect());
      return;
    }
    this.scheduleRetry();
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    if (!this.canDial()) {
      this.setStatus("device-offline");
      return;
    }
    // The cap is checked BEFORE scheduling, so `attempts` counts real dials and
    // "given up" means the ladder really was spent.
    if (this.attempt >= this.maxAttempts) {
      this.setStatus("exhausted");
      return;
    }
    // "Reconnecting" rather than "offline": the ladder is alive, the code is
    // kept in the detail, and the label no longer flashes red for the few
    // milliseconds between a failure and the next dial.
    this.setStatus("reconnecting");
    const delay = backoffDelay(this.attempt, this.random);
    this.attempt += 1;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.background(this.connect());
    }, delay);
    unref(this.retryTimer);
  }

  // ── Sending ──────────────────────────────────────────────────────────────

  private sendRaw(frame: unknown): void {
    if (!this.socket) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      /* the socket died between the check and the send */
    }
  }

  /** Seal and send one body. Returns false when there is no socket. */
  async sendEnvelope(
    kind: EnvelopeKind,
    body: unknown,
    to?: string,
  ): Promise<boolean> {
    const room = this.room;
    if (!room || !this.socket) return false;
    const envelope = await seal(room.roomKey, room.roomId, room.keyGen, kind, body, { to });
    this.sendRaw(envelope);
    return true;
  }

  /** Push one op to the room. The outbox is the durable record; this is the
   *  transport attempt. */
  async sendOp(op: RowOp): Promise<boolean> {
    const sent = await this.sendEnvelope("op", op);
    if (sent) await noteAttempt(this.db, op.opId);
    return sent;
  }

  /** Resume the outbox: evaluate acks, then send a bounded batch. */
  async drainOutbox(): Promise<number> {
    const plan = await drainPlan(this.db, this.roomId, this.now());
    let sent = 0;
    for (const entry of plan.send) {
      const op = await this.db.ops.get(entry.opId);
      if (!op) continue;
      if (await this.sendOp(op)) sent += 1;
    }
    return sent;
  }

  // ── Catch-up ─────────────────────────────────────────────────────────────

  /**
   * Ask EVERY peer for what we are missing.
   *
   * Fan-out is for the request only; the replies are elected by the responder.
   * A single named peer may be stale and answer "complete" while missing
   * history (audit-2 N12).
   *
   * A room with no peers asks nobody: a request addressed to our own connection
   * is a self-echo no responder can serve (`peers`, above), and entering
   * "syncing" for it is what made an unshared shelf look permanently busy.
   */
  async requestCatchup(): Promise<string | null> {
    const room = await this.currentRoom();
    const peers = this.peers;
    if (!room || peers.length === 0) return null;

    const targets = peers.filter((connId) => !this.refusedServers.has(connId));
    if (targets.length === 0) {
      // Everyone we can reach has said it cannot cover us. `attention`, not
      // `waiting-peer`: waiting implies a peer that will eventually answer, and
      // this is the state where none can. Derived here rather than in the
      // refusal handler so a fresh call (presence, a retry) lands in the same
      // place.
      this.setStatus("attention", "gap");
      return null;
    }

    const requestId = this.randomUUID();
    const request = buildCatchupRequest(room, requestId, this.deviceId);
    // The collector judges the responder's `lowWater` against what THIS device
    // already has, so the request's cursors travel with it.
    this.collectors.set(
      requestId,
      new CatchupCollector(requestId, this.now, { ...room.cursorIn }),
    );
    this.armCatchupTimeout(requestId);
    this.setStatus("syncing");

    for (const connId of targets) {
      await this.sendEnvelope("catchup-request", request, connId);
    }
    return requestId;
  }

  /**
   * (Re)arm the answer deadline for one request.
   *
   * On expiry the request is abandoned: the collector is dropped (a partial
   * range cannot be verified, so keeping it is a leak with a lie on top) and the
   * room reports `waiting-peer` instead of `syncing`. §6.7's own wording is
   * "waiting for a peer — open your other device", and the badge picks between
   * "No peer to sync" and "Waiting for a peer" from the live member list.
   */
  private armCatchupTimeout(requestId: string): void {
    this.clearCatchupTimeout(requestId);
    const timer = setTimeout(() => {
      this.catchupTimers.delete(requestId);
      if (!this.collectors.delete(requestId)) return;
      if (this.collectors.size > 0) return;
      // A timeout never downgrades `attention`: a contradiction is a stronger
      // fact than "nobody replied within 20s".
      if (this.status !== "syncing" && this.status !== "waiting-peer") return;
      // "Nobody answered" and "this peer is answering, just not with catch-up
      // data" are different facts. Live ops arriving from a peer prove contact,
      // and reporting `waiting-peer` over a working session was the report
      // "the system can sync to each other but the status said waiting for a
      // peer". The audit still reconciles history every ~5 min, so `synced` here
      // is a claim about contact, not about a verified digest.
      this.setStatus(this.now() - this.lastPeerContact <= this.catchupTimeout ? "synced" : "waiting-peer");
    }, this.catchupTimeout);
    unref(timer);
    this.catchupTimers.set(requestId, timer);
  }

  private clearCatchupTimeout(requestId: string): void {
    const timer = this.catchupTimers.get(requestId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.catchupTimers.delete(requestId);
  }

  /** The collector for a request, for tests and for the status badge. */
  collector(requestId: string): CatchupCollector | undefined {
    return this.collectors.get(requestId);
  }

  // ── Receiving ────────────────────────────────────────────────────────────

  private async handleFrame(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const type = parsed.type;
    if (type === "presence") {
      this.handlePresence(parsed);
      return;
    }
    if (type === "ping") {
      this.sendRaw({ type: "pong" });
      return;
    }
    if (type === "pong") return;
    if (type === "moved") return;

    if (!isEnvelope(parsed)) return;

    const room = this.room;
    if (!room) return;
    // Gate two of three: the client's socket-room check, before the decrypt.
    if (!matchesRoom(parsed, room.roomId, room.keyGen)) return;

    // Gate three: the AEAD tag. A tampered, injected, or replayed envelope
    // fails here and is dropped without touching durable state (P0-7).
    const body = await open(room.roomKey, parsed);
    if (body === null) return;

    // A verified envelope from a peer IS contact: the AEAD tag proves somebody
    // who holds the room key just talked to us. Recorded before dispatch so a
    // handler that throws still counts the proof.
    this.lastPeerContact = this.now();

    await this.dispatch(parsed, body);
    this.onEnvelope?.(parsed.kind, body, parsed.from);

    // Contact while `waiting-peer` is a contradiction: the shelf is exchanging
    // changes with that peer, so the badge must stop claiming nobody answers.
    // Without this, live ops flowed both ways while the room insisted it was
    // waiting for a peer — a status that lies about the work it is doing.
    if (this.status === "waiting-peer" && this.collectors.size === 0) this.setStatus("synced");
  }

  private handlePresence(frame: Record<string, unknown>): void {
    const members = frame.members;
    if (!Array.isArray(members)) return;
    this.presence = members.filter((m): m is string => typeof m === "string");
    const peers = this.peers;
    // A newcomer means there may be history we do not have. Asking on every
    // presence change is cheap (one sealed frame per member) and is what makes
    // a fresh device converge without a manual sync button.
    if (peers.length > 0) {
      // A new picture of the room: whoever refused before may have changed, and
      // a member that just arrived has never been asked.
      this.refusedServers.clear();
      this.background(this.requestCatchup());
      // The roster chain is not in the ops log (§5.6), so a member that missed
      // the owner's one-shot epoch broadcast kept a one-device roster forever.
      // Ask the room for a newer head on every presence change; the answer is
      // owner-signed, so who serves it does not matter.
      void this.requestRoster().catch(() => {
        /* the next presence change asks again */
      });
      // The baseline reset is not in the ops log either, and its authorisation
      // is what a device that was offline cannot derive: the DATA converges
      // (the baseline waits in the restore's outbox), the `reset` op does not
      // travel a second time on its own. So ask, exactly like the roster head —
      // the answer is a signed op the receiver re-verifies, so who answers does
      // not matter, and a re-delivery is `stale`.
      void this.requestReset().catch(() => {
        /* the next presence change asks again */
      });
      // And push what we have: a peer appearing is the first moment a send can
      // succeed, so waiting for the drain timer would delay the first op by a
      // whole interval for no reason.
      void this.drainOutbox().catch(() => {
        /* the timer retries */
      });
      return;
    }

    // Nobody else is here, so there is nothing to fetch and nothing to push.
    // The presence frame still proves we are IN the room (the relay sends it on
    // join), which is what makes `synced` honest: a local-only shelf reaches a
    // terminal state instead of "connecting" forever. A collector already in
    // flight is left alone — its settle timer or its timeout owns the outcome.
    if (this.collectors.size === 0) this.setStatus("synced");
  }

  private async dispatch(envelope: Envelope, body: unknown): Promise<void> {
    // Any sealed body that names its sender's deviceId is AUTHENTICATED
    // evidence of who is on that connection — the peer cannot claim to be
    // someone else without failing the AEAD tag. This is the only source of
    // the connId → deviceId mapping the ack rule needs.
    if (isRecord(body) && typeof body.deviceId === "string" && envelope.from) {
      this.connToDevice.set(envelope.from, body.deviceId);
    }

    switch (envelope.kind) {
      case "op": {
        if (!isRecord(body)) return;
        await admitRemoteOp(this.db, body as unknown as RowOp, { now: this.now });
        return;
      }
      case "catchup-request": {
        await this.handleCatchupRequest(envelope, body);
        return;
      }
      case "catchup-reply": {
        await this.handleCatchupReply(envelope, body);
        return;
      }
      case "audit": {
        await this.handleAudit(envelope, body);
        return;
      }
      case "control": {
        await this.handleControl(envelope, body);
        return;
      }
      case "blob-request": {
        await this.handleBlobRequest(envelope, body);
        return;
      }
      case "file-chunk": {
        await this.handleFileChunk(envelope, body);
        return;
      }
      default:
        // audit-bisect belongs to step 7; an unknown kind is dropped, never
        // guessed at.
        return;
    }
  }

  private async handleCatchupRequest(envelope: Envelope, body: unknown): Promise<void> {
    const room = await this.currentRoom();
    if (!room || !isRecord(body)) return;
    const request = body as unknown as CatchupRequest;
    if (typeof request.requestId !== "string") return;
    if (!isRecord(request.cursors)) return;

    // Adoption proof #1 of three (§6.6): the cursors a peer advertises in its
    // catch-up request. Recorded BEFORE serving, so a peer that asks and then
    // disconnects still unblocks our outbox.
    if (typeof request.deviceId === "string") {
      await recordPeerCursors(
        this.db,
        this.roomId,
        request.deviceId,
        request.cursors,
        this.now(),
      );
      await this.admitPeer(request.deviceId, envelope.from);
    }

    // Our own coverage is known exactly, and it must be on the ladder: the
    // high-water map only ever holds PEERS (we never receive our own audit), so
    // without this seed the lowest covering member could never be elected and
    // every request would fall through to the liveness fallback.
    // The identity here is the CONNECTION's, because `presence` and the
    // `highWater` marks a peer mails us are both in connectionIds. On a shared
    // wire that is the wire's id, not the one this engine minted (see
    // `SocketLike.connId`); using the minted one put us off the ladder and the
    // room silently never answered.
    const self = this.relayConnId;
    const highWater = new Map(this.highWater);
    if (self !== null) {
      highWater.set(self, {
        ...room.cursorIn,
        [this.deviceId]: room.nextAuthorSeq - 1,
      });
    }

    const ladder = responderLadder(this.presence, highWater, request.cursors);
    const rank = self === null ? -1 : ladder.indexOf(self);

    if (rank === 0) {
      await this.serveRequest(request, envelope.from);
      return;
    }
    if (rank > 0) {
      // Suppress, then answer only if nobody announced they started. The
      // ladder position sets the delay, so a dead elected responder costs one
      // window rather than stalling the room until the next presence change.
      this.scheduleServe(request, envelope.from, rank * RESPONDER_SUPPRESS);
      return;
    }

    // Nobody is known to cover the request. High-water marks only arrive with
    // the audit (~5 min), so a fresh connection has none and a spec-literal
    // election would deadlock. The lowest OTHER connection tries immediately.
    if (lowestOther(this.presence, envelope.from) === self) {
      await this.serveRequest(request, envelope.from);
    }
  }

  private scheduleServe(
    request: CatchupRequest,
    from: string | undefined,
    delay: number,
  ): void {
    this.cancelServe(request.requestId);
    const timer = setTimeout(() => {
      this.pendingServe.delete(request.requestId);
      if (this.startedRequests.has(request.requestId)) return;
      void this.serveRequest(request, from);
    }, delay);
    unref(timer);
    this.pendingServe.set(request.requestId, timer);
  }

  private cancelServe(requestId: string): void {
    const timer = this.pendingServe.get(requestId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.pendingServe.delete(requestId);
  }

  /**
   * Bounded on purpose: a duplicate serve is harmless (dedup absorbs it), so
   * clearing the set under pressure is cheaper than tracking expiry.
   */
  private noteStarted(requestId: string): void {
    if (this.startedRequests.size >= 256) this.startedRequests.clear();
    this.startedRequests.add(requestId);
  }

  private async serveRequest(
    request: CatchupRequest,
    from: string | undefined,
  ): Promise<void> {
    const room = await this.currentRoom();
    if (!room) return;
    if (this.startedRequests.has(request.requestId)) return;
    this.noteStarted(request.requestId);
    this.cancelServe(request.requestId);

    // Announce, so the rest of the ladder cancels its timers. Without this the
    // suppression window is a guess rather than a handshake.
    await this.sendEnvelope("control", {
      type: "catchup-started",
      requestId: request.requestId,
    });

    const replies = await serveCatchup(this.db, room, request, { deviceId: this.deviceId });
    for (const reply of replies) {
      await this.sendEnvelope("catchup-reply", reply, from);
    }
  }

  private async handleControl(envelope: Envelope, body: unknown): Promise<void> {
    if (!isRecord(body)) return;

    // §6.7's signed room control. A body that is not a well-formed op is
    // dropped, never "best-effort applied": the shape check IS the admission
    // step for control traffic (§6.4 — control ops have no `table`, so the row
    // path's allowlist cannot admit them).
    if (body.type === "control-op") {
      const op = readControlOp(body.op);
      if (!op) return;
      if (op.roomId !== this.roomId) return;
      const result = await applyControlOp(this.db, this.roomId, op);
      if (!result.ok) return;
      if (result.applied === "rotate-key") {
        // STOP minting into a room nobody will read (§6.7 step 3). The UI
        // surfaces "re-pair with the owner"; the honest state is that this
        // device's edits are stranded until it does.
        this.setStatus("attention", "rotation");
        this.onRepairNeeded?.();
      }
      return;
    }

    if (body.type === "roster-challenge") {
      await this.handleRosterChallenge(envelope, body);
      return;
    }

    if (body.type === "roster-claim") {
      await this.handleRosterClaim(envelope, body);
      return;
    }

    if (body.type === "roster-request") {
      await this.answerRosterRequest(envelope, body);
      return;
    }

    if (body.type === "reset-request") {
      await this.answerResetRequest(envelope, body);
      return;
    }

    if (body.type !== "catchup-started") return;
    const requestId = body.requestId;
    if (typeof requestId !== "string") return;
    this.noteStarted(requestId);
    this.cancelServe(requestId);
  }

  /**
   * Ask the room for a roster chain head newer than ours.
   *
   * The gap this closes is measured in the UI: a device that joins gets the
   * QR's epoch-1 anchor, and the owner's `admitPeer` — after the peer answers a
   * challenge with a signed claim — mints the next epoch and BROADCASTS it once. Control ops are not in the ops log (§5.6), so a member
   * that was not connected at that instant kept a roster naming only the owner —
   * "DEVICES ON THIS SHELF (1)" with itself missing — for as long as it stayed
   * open. Asking on every presence change is one small sealed frame and makes
   * the chain self-healing; the reply is owner-signed either way, so no trust is
   * added by who answers.
   */
  async requestRoster(): Promise<boolean> {
    const room = await this.currentRoom();
    if (!room || this.peers.length === 0) return false;
    return this.sendEnvelope("control", {
      type: "roster-request",
      epoch: room.rosterEpoch ?? 1,
      deviceId: this.deviceId,
    });
  }

  /**
   * Ask the room for a baseline reset newer than the one we hold.
   *
   * `baselineAt: 0` when we have none, which is the whole case this exists for:
   * a restore happened while this device was offline, so it adopted the rows
   * (they arrive as ordinary ops) and never saw the authorisation. Best-effort
   * by design — a room where nobody who was online still exists cannot answer,
   * and no protocol can invent a signature it never received.
   */
  async requestReset(): Promise<boolean> {
    const room = await this.currentRoom();
    if (!room || this.peers.length === 0) return false;
    return this.sendEnvelope("control", {
      type: "reset-request",
      baselineAt: room.reset?.at ?? 0,
    });
  }

  /** Answer a peer's baseline request with our record, if it is newer. */
  private async answerResetRequest(envelope: Envelope, body: Record<string, unknown>): Promise<void> {
    const from = envelope.from;
    if (typeof from !== "string") return;
    const room = await this.currentRoom();
    if (!room) return;
    const theirs = typeof body.baselineAt === "number" ? body.baselineAt : 0;
    const op = resetRecordOp(room);
    if (op === null) return;
    // Nothing to say when the asker is already at or past ours: this is what
    // stops two peers trading the same record on every presence change.
    if (op.baselineAt <= theirs) return;
    await this.sendEnvelope("control", { type: "control-op", op }, from);
  }

  /** Answer a peer's roster request with our head, if it is newer than theirs. */
  private async answerRosterRequest(envelope: Envelope, body: Record<string, unknown>): Promise<void> {
    const from = envelope.from;
    if (typeof from !== "string") return;
    const room = await this.currentRoom();
    if (!room) return;
    const theirEpoch = typeof body.epoch === "number" ? body.epoch : 1;
    const head = (room.rosterChain ?? []).reduce<{ epoch: number; signer: string; members: RosterMember[]; sig: string } | null>(
      (best, entry) => (best === null || entry.epoch > best.epoch ? entry : best),
      null,
    ) ?? room.rosterAnchor ?? null;
    if (head === null || head.epoch <= theirEpoch) return;
    // The signer is RECORDED with the epoch, not inferred. A manager-signed head
    // rebuilt with the owner's deviceId would fail verification on every peer,
    // because the signature input binds the signer's id (§5.10).
    const signer = head.signer;
    if (typeof signer !== "string" || signer === "") return;
    await this.sendEnvelope(
      "control",
      {
        type: "control-op",
        op: { kind: "roster-epoch", roomId: room.roomId, signer, epoch: head.epoch, members: head.members, sig: head.sig },
      },
      from,
    );
  }

  /**
   * The issuing half of "the roster grows by signature" (§6.7, §5.10).
   *
   * Called when a peer authenticates contact. Until roster v2 this minted an
   * epoch naming the peer immediately, which was safe only because the roster
   * carried no keys: there was nothing to check, so possession of the room key
   * was the whole membership credential. A member with a `pub` changes that — a
   * key is an identity, and writing one the wire merely ASSERTED would let the
   * first peer to claim id X pick X's key forever, relay included.
   *
   * So this asks instead: a nonce over the `control` envelope, answered by a
   * `roster-claim` signed with the key the peer is offering (`handleRosterClaim`
   * below). Being automatic on authenticated contact is still deliberate —
   * admission changes no access, it only lets the ack rule wait for the peer —
   * but only the owner or a manager may issue it.
   *
   * Failures are swallowed. A roster that cannot be extended must not take the
   * connection down with it.
   */
  private async admitPeer(peerDeviceId: string, from?: string): Promise<void> {
    try {
      const room = await this.currentRoom();
      if (!room) return;
      if (room.ownerPub === undefined) return;
      // A pending rotation means this room is on its way out; admitting a peer
      // to it would tell them they belong somewhere that no longer exists.
      if (room.rotationPending !== undefined) return;
      if (room.roster.some((member) => member.deviceId === peerDeviceId)) return;

      const keys = await getDeviceKeys(this.db);
      if (!canMintRoster(room, keys, this.deviceId)) return;

      const nonce = mintRosterNonce((bytes) => crypto.getRandomValues(new Uint8Array(bytes)));
      this.issueChallenge(nonce, peerDeviceId);
      await this.sendEnvelope(
        "control",
        { type: "roster-challenge", roomId: room.roomId, nonce },
        from,
      );
    } catch {
      /* see the doc comment: never fatal */
    }
  }

  /** Remember one issued challenge, pruning expired entries and enforcing the
   *  cap. Insertion order is age order, so the first key is the oldest. */
  private issueChallenge(nonce: string, deviceId: string): void {
    const now = this.now();
    for (const [key, value] of this.rosterChallenges) {
      if (now - value.at > ROSTER_CHALLENGE_TTL) this.rosterChallenges.delete(key);
    }
    while (this.rosterChallenges.size >= ROSTER_CHALLENGE_CAP) {
      const oldest = this.rosterChallenges.keys().next().value;
      if (oldest === undefined) break;
      this.rosterChallenges.delete(oldest);
    }
    this.rosterChallenges.set(nonce, { deviceId, at: now });
  }

  /**
   * Answer a challenge with a claim signed by this device's own key.
   *
   * The claim is a proof of possession, not a request: it says "id + key, and I
   * can sign with the key". Whether that id gets on the roster is the issuer's
   * decision, made in `admitDevice`.
   */
  private async handleRosterChallenge(envelope: Envelope, body: Record<string, unknown>): Promise<void> {
    if (typeof body.nonce !== "string" || body.nonce === "" || body.nonce.length > 200) return;
    if (body.roomId !== this.roomId) return;
    const from = envelope.from;
    if (typeof from !== "string") return;
    const room = await this.currentRoom();
    if (!room || room.rotationPending !== undefined) return;

    const keys = await getDeviceKeys(this.db);
    // The name this device calls itself, signed into the claim: it is how a new
    // device stops being "3f2a91c0" in the owner's device list the moment it is
    // admitted, with no extra round trip and nothing the socket can forge.
    const claim = await mintRosterClaim(
      room,
      keys,
      this.deviceId,
      body.nonce,
      await getDeviceName(this.db),
    );
    await this.sendEnvelope("control", { type: "roster-claim", claim }, from);
  }

  /**
   * Spend a challenge and, if the proof holds, admit the claimant.
   *
   * Order is the security: the nonce must be one WE issued, to THIS device, and
   * still inside its TTL — otherwise a removed device could replay its old
   * signed claim and walk back onto the list. The nonce is deleted before the
   * signature is checked, so a failed attempt burns it too: a claim is
   * single-use whatever its verdict.
   *
   * The signature is verified against the key the claim CARRIES. That is the
   * point — it proves the sender holds that key — and `admitDevice` refuses to
   * substitute it for an id already on the roster (`key-mismatch`).
   */
  private async handleRosterClaim(envelope: Envelope, body: Record<string, unknown>): Promise<void> {
    const claim = readRosterClaim(body.claim);
    if (claim === null) return;
    if (claim.roomId !== this.roomId) return;

    const challenge = this.rosterChallenges.get(claim.nonce);
    if (challenge === undefined) return;
    this.rosterChallenges.delete(claim.nonce);
    if (challenge.deviceId !== claim.deviceId) return;
    if (this.now() - challenge.at > ROSTER_CHALLENGE_TTL) return;

    const room = await this.currentRoom();
    if (!room || room.rotationPending !== undefined) return;
    if (!(await verifyRosterClaim(claim))) return;

    // The live connection's deviceId is recorded from sealed bodies; a claim
    // that names somebody else than the connection it arrived on is refused.
    // This is what stops an admitted peer from answering a challenge issued for
    // a DIFFERENT peer's id with its own (valid) key.
    if (envelope.from !== undefined) {
      const connDevice = this.deviceIdOf(envelope.from);
      if (connDevice !== null && connDevice !== claim.deviceId) return;
    }

    const keys = await getDeviceKeys(this.db);
    const result = await admitDevice(
      room.roomId,
      {
        deviceId: claim.deviceId,
        pub: claim.pub,
        // The claimant named itself in a SIGNED claim, so the owner can copy it
        // into the epoch without trusting anything it saw on the socket.
        ...(claim.name === undefined ? {} : { name: claim.name }),
      },
      {
        db: this.db,
        getDeviceId: async () => this.deviceId,
        keys,
        now: () => this.now(),
      },
    );
    if (!result.ok) return;
    await this.sendEnvelope("control", { type: "control-op", op: result.op });
  }

  // ── Blobs (§6.6, §15.4) ──────────────────────────────────────────────────

  /**
   * Ask every presence member for a blob.
   *
   * Fan-out for the same reason catch-up fans out: the peer that has the row
   * is not necessarily the peer that has the bytes, and a negative answer is
   * cheap. The first complete, hash-verified stream wins; the rest are
   * dropped when the transfer is removed.
   */
  async requestBlob(hash: string): Promise<string | null> {
    const room = this.room;
    const peers = this.peers;
    if (!room || peers.length === 0) return null;

    // One outstanding transfer per room (§6.6): a second request for a hash
    // already in flight would double the memory for no gain.
    for (const transfer of this.transfers.values()) {
      if (transfer.hash === hash && !transfer.isFailed) return transfer.requestId;
    }

    const requestId = this.randomUUID();
    this.transfers.set(requestId, new BlobTransfer(requestId, hash, this.now));

    const request: BlobRequest = { requestId, hash, deviceId: this.deviceId };
    for (const connId of peers) {
      await this.sendEnvelope("blob-request", request, connId);
    }

    const timer = setTimeout(() => {
      this.blobTimers.delete(requestId);
      this.transfers.delete(requestId);
    }, this.blobTimeout);
    unref(timer);
    this.blobTimers.set(requestId, timer);

    return requestId;
  }

  /** The in-flight transfer for a request, for tests and for the UI. */
  transfer(requestId: string): BlobTransfer | undefined {
    return this.transfers.get(requestId);
  }

  /** Hashes currently downloading. GC must not delete these (§8.2). */
  activeTransfers(): string[] {
    return [...this.transfers.values()].map((transfer) => transfer.hash);
  }

  private async handleBlobRequest(envelope: Envelope, body: unknown): Promise<void> {
    const room = this.room;
    if (!room || !isRecord(body)) return;
    const request = body as unknown as BlobRequest;
    if (typeof request.requestId !== "string") return;
    if (typeof request.hash !== "string" || request.hash.length === 0) return;

    const chunks = await serveBlob(this.db, room.roomId, request, {
      deviceId: this.deviceId,
    });
    for (const chunk of chunks) {
      await this.sendEnvelope("file-chunk", chunk, envelope.from);
    }
  }

  private async handleFileChunk(_envelope: Envelope, body: unknown): Promise<void> {
    if (!isRecord(body)) return;
    const chunk = body as unknown as FileChunk;
    if (typeof chunk.requestId !== "string") return;

    const transfer = this.transfers.get(chunk.requestId);
    if (!transfer) return;

    const result = await transfer.accept(chunk);
    if (result === "negative") {
      // This peer does not hold it. Others may, so the transfer stays open
      // until the 30s bound — "not held" is a bounded wait, not an error.
      return;
    }
    if (result !== "complete") return;

    this.transfers.delete(chunk.requestId);
    this.clearBlobTimer(chunk.requestId);

    const bytes = transfer.bytes;
    if (!bytes) return;

    // Verified BEFORE the write: `accept` only returns "complete" once
    // sha256(bytes) === hash, so nothing unverified ever reaches `files`.
    await this.db.files.put({
      roomId: this.roomId,
      hash: transfer.hash,
      bytes,
      contentType: transfer.contentTypeValue,
      size: bytes.byteLength,
      createdAt: this.now(),
    });
    this.onBlob?.(transfer.hash);
  }

  private clearBlobTimer(requestId: string): void {
    const timer = this.blobTimers.get(requestId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.blobTimers.delete(requestId);
  }

  private async handleCatchupReply(envelope: Envelope, body: unknown): Promise<void> {
    if (!isRecord(body)) return;
    const reply = body as unknown as CatchupReplyBody;
    if (typeof reply.requestId !== "string") return;

    const collector = this.collectors.get(reply.requestId);
    if (!collector) return;

    const result = await collector.accept(reply);
    if (result === "out-of-order") {
      // A lost chunk. The session cannot verify a partial range, so drop it and
      // start a fresh one — "restartable" is the step's own word for this, and
      // a collector that stays broken forever is a room that never converges.
      this.collectors.delete(reply.requestId);
      this.clearCatchupTimeout(reply.requestId);
      this.background(this.requestCatchup());
      return;
    }
    if (result === "contradiction") {
      this.clearCatchupTimeout(reply.requestId);
      // Two responders disagreeing about the same range is a notice the user
      // must see; it is not a rotation, but it is not a missing-history gap
      // either, so the notice stays null and the generic sentence holds.
      this.setStatus("attention");
      return;
    }
    if (result === "gap") {
      // The responder answered honestly and could not cover the range. That is a
      // fact about ONE peer, not a verdict on the room: the request fanned out
      // to every member precisely because any single one may be behind. Nothing
      // is adopted and no cursor moves, so the room must not claim `synced`; it
      // asks the remaining peers instead, and `requestCatchup` reaches
      // `attention` only when none of them are left.
      this.collectors.delete(reply.requestId);
      this.clearCatchupTimeout(reply.requestId);
      if (typeof envelope.from === "string") this.refusedServers.add(envelope.from);
      this.background(this.requestCatchup());
      return;
    }
    if (result !== "end") {
      // A live transfer: push the deadline out, so a slow but healthy reply is
      // not abandoned half-way while a silent one still is.
      this.armCatchupTimeout(reply.requestId);
      return;
    }
    this.clearCatchupTimeout(reply.requestId);

    // The end marker carries the responder's CURSORS (audit-2 N8): ops alone
    // are a delivery proof, cursors are the adoption proof the outbox needs.
    const responderDevice = collector.responderDeviceId;
    if (responderDevice) {
      await recordPeerCursors(
        this.db,
        this.roomId,
        responderDevice,
        collector.responderCursors,
        this.now(),
      );
      await this.admitPeer(responderDevice, envelope.from);
    }

    // Adopt the snapshot BEFORE the ops. It is the base the tail sits on: the
    // ops in this reply are everything above the snapshot's cutoffs, so applying
    // them first would race the base and could win a row comparison it should
    // have lost — the snapshot's copy is older, but it is also the only copy of
    // everything below the cutoff.
    const snapshotJson = collector.snapshotJson;
    if (snapshotJson !== null) {
      const room = await this.currentRoom();
      if (!room) return;
      const accepted = await acceptSnapshot(this.db, room, snapshotJson);
      if (!accepted.ok) {
        // Not a lost chunk to retry: the responder's own state is unusable —
        // corrupt, built under a roster this device is not pinned to, or for
        // another room. Nothing is adopted, no cursor moves over it, and the
        // badge says `attention` rather than claiming a `synced` that the digest
        // exists to prevent.
        this.collectors.delete(reply.requestId);
        this.clearCatchupTimeout(reply.requestId);
        this.setStatus("attention");
        return;
      }
    }

    // Adopt the ops. `admitRemoteOp` is the one reducer entry point, so this
    // is the same path a live op takes.
    for (const op of collector.ops) {
      await admitRemoteOp(this.db, op, { now: this.now });
    }

    // Completion waits SETTLE: a contradiction arriving inside the window
    // re-opens the room, and media GC must not run before it closes.
    const settleTimer = setTimeout(() => {
      if (!collector.isComplete(this.now())) return;
      // Prune the finished request: `collectors` is the set of requests IN
      // FLIGHT, and it gates both the "\`waiting-peer\`" timeout and the
      // "nobody else is here" transition. A completed collector left in the map
      // made both of those read as if history were still streaming in.
      this.collectors.delete(reply.requestId);
      // §15.11's precondition, and the only place in this class that can state
      // it: a verified end digest AND a clear SETTLE. Blob GC may run after this
      // and must not before — deleting a blob a peer is still missing cannot be
      // undone by any later message.
      this.onCatchupComplete?.();
      if (this.collectors.size === 0) this.setStatus("synced");
    }, SETTLE);
    unref(settleTimer);
  }

  private async handleAudit(envelope: Envelope, body: unknown): Promise<void> {
    if (!isRecord(body)) return;
    const highWater = body.highWater;
    if (!isRecord(highWater)) return;
    const from = typeof envelope.from === "string" ? envelope.from : null;
    if (!from) return;

    const marks: Record<string, number> = {};
    for (const [author, seq] of Object.entries(highWater)) {
      if (typeof seq === "number" && Number.isInteger(seq) && seq >= 0) marks[author] = seq;
    }
    this.highWater.set(from, marks);

    const deviceId = this.deviceIdOf(from);
    if (deviceId) {
      await touchPeer(this.db, this.roomId, deviceId, this.now());
      // Adoption proof #3 of three (§6.6): the audit's high-water marks.
      await recordPeerCursors(this.db, this.roomId, deviceId, marks, this.now());
      await this.admitPeer(deviceId, envelope.from);
    }

    if (typeof body.digest !== "string") return;
    const room = await this.currentRoom();
    if (!room) return;

    const mine = {
      digest: await localAuditDigest(this.db, room, this.deviceId),
      highWater: adoptedByAuthor(room, this.deviceId),
    };
    const action = auditMismatchAction(mine, { digest: body.digest, highWater: marks });

    if (action === "catchup") {
      // Rung 1: a device is behind, not divergent. The common case.
      this.background(this.requestCatchup());
      return;
    }
    if (action === "rebuild") {
      // Rung 2: same log, different rows — reducer non-determinism, a bug. The
      // rebuild is step 7's compaction path; until then the badge is the honest
      // signal, and a silent "synced" would be a lie.
      this.setStatus("attention");
    }
  }

  /**
   * Map a connectionId to a deviceId.
   *
   * The spec never defines this mapping: presence carries connectionIds, but
   * the ack rule needs deviceIds. It is resolved from the sealed bodies, which
   * carry the sender's deviceId — authenticated, so a peer cannot claim to be
   * someone else. A connection that has never sent a sealed body is unknown,
   * and an unknown peer simply does not count as reachable, which keeps its
   * ops pending rather than acking them on no evidence.
   */
  private readonly connToDevice = new Map<string, string>();

  private deviceIdOf(connId: string): string | null {
    return this.connToDevice.get(connId) ?? null;
  }

  /** Record the authenticated deviceId of a peer connection. */
  notePeerDevice(connId: string, deviceId: string): void {
    this.connToDevice.set(connId, deviceId);
  }
}

/**
 * The lowest presence member that is not the requester.
 *
 * Used only when no member is known to cover the request — see the election
 * comment in `handleCatchupRequest`. Deterministic, so two members never both
 * decide they are the fallback.
 */
function lowestOther(presence: readonly string[], exclude: string | undefined): string | null {
  const candidates = presence.filter((connId) => connId !== exclude).sort();
  return candidates[0] ?? null;
}
