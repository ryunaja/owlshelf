/**
 * catchup.ts — symmetric, targeted, contiguous catch-up (plan §6.6).
 *
 * Both sides advertise per-author cursors; either can serve the other's
 * missing ranges. Five rules, each of which was a defect in an earlier pass:
 *
 *   1. The REQUEST fans out to every presence member (audit-2 N12) — a single
 *      named peer may be stale and answer "complete" while missing history.
 *   2. The REPLIES are ELECTED (audit-4 R4-P1-2) — unelected fan-out was 9
 *      responders × ~10 MB history = 90 MB on a phone for a 10 MB room.
 *   3. The end marker carries the responder's CURSORS (audit-2 N8) — ops alone
 *      are a delivery proof; cursors are the adoption proof the outbox needs.
 *   4. Completion is one verified end marker AND no contradicting marker
 *      within SETTLE (audit-4 R4-P1-3) — "first end marker wins" made the
 *      disagreement check unreachable, and "wait for all" let one silent
 *      responder block completion forever.
 *   5. A reply may carry the room's SNAPSHOT ahead of its ops (§15.2) — the base
 *      the tail sits on, which is the only way to serve a peer whose cursor is
 *      below a compacted cutoff. It rides the same chunk stream, so "the base
 *      arrived before the ops" is the ordering rule this module already had.
 */

import type { OwlshelfDB } from "./db";
import { endDigest } from "./canonical";
import { verifySnapshot } from "./snapshot";
import type { Room, RowOp, SnapshotRow } from "./stores";

/** §6.6: a non-elected responder waits this long before answering. */
export const RESPONDER_SUPPRESS = 500;

/** §6.6: a contradiction inside this window re-opens the room as INCOMPLETE. */
export const SETTLE = 2000;

/** §9's frame cap, enforced by the relay at the protocol layer (`frame_cap`,
 *  512 KiB). A frame above it is not fragmented, it is DROPPED. */
export const FRAME_CAP = 512 * 1024;

/**
 * §6.6: chunks are bounded by total bytes, not op count.
 *
 * Derived from `FRAME_CAP` rather than stated, for the same reason
 * `blob.CHUNK_BYTES` is: a `catchup-reply` is a JSON body whose payload is then
 * base64'd once by `seal`, and a row payload is JSON — so every `"` and `\` in
 * it is escaped to two bytes before the base64 ever runs. One 4/3 expansion on
 * 1.15-1.4× escaping puts the worst case near 1.9×; 0.4 of the frame leaves
 * room for that, the nonce, the tag, and the envelope around it.
 *
 * A budget that is too large here loses history SILENTLY: the relay drops the
 * frame, the collector sees a missing `chunkNo`, and the session restarts
 * forever on a room it can never fetch. `catchupSnapshot.test.mjs` seals a
 * worst-case chunk at exactly this size and asserts the frame fits.
 */
export const CHUNK_BYTES = Math.floor(FRAME_CAP * 0.4);

// ─── Request ───────────────────────────────────────────────────────────────

export interface CatchupRequest {
  requestId: string;
  /** The requester's per-author cursors. An absent author means 0. */
  cursors: Record<string, number>;
  /** The requester's deviceId, sealed so the responder can attribute the
   *  cursors it learns. See the note in outbox.ts on why this is in the body
   *  and not in the plaintext hello. */
  deviceId: string;
}

/**
 * Build a request from the room's inbound cursors.
 *
 * `cursorIn` is exactly "what we have adopted per author", which is what a
 * responder needs to compute the missing range. An author absent from the map
 * is cursor 0 = full history, so the map is sent as-is rather than padded.
 */
export function buildCatchupRequest(
  room: Room,
  requestId: string,
  deviceId: string,
): CatchupRequest {
  return {
    requestId,
    cursors: { ...room.cursorIn },
    deviceId,
  };
}

// ─── Election ──────────────────────────────────────────────────────────────

/**
 * The ordered list of members that could answer this request, lowest
 * connectionId first.
 *
 * Index 0 is the elected responder. Index `n` waits `RESPONDER_SUPPRESS * n`
 * before answering, and answers only if no `catchup-started` notice arrived.
 * That is §6.6's "every other member suppresses for `RESPONDER_SUPPRESS` and
 * answers only if the elected one never starts", generalised to a ladder: with
 * a single 500 ms window, a dead elected responder stalls the room until the
 * next presence change, which on a quiet room is never.
 *
 * A candidate whose high-water marks are unknown cannot be on the ladder — it
 * might be the stale peer that answers "complete" while missing history, which
 * is the exact failure the fan-out exists to survive.
 */
export function responderLadder(
  presence: readonly string[],
  highWaterByConn: ReadonlyMap<string, Readonly<Record<string, number>> | undefined>,
  requestCursors: Readonly<Record<string, number>>,
): string[] {
  const candidates: string[] = [];
  for (const connId of presence) {
    const highWater = highWaterByConn.get(connId);
    if (!highWater) continue;
    if (covers(highWater, requestCursors)) candidates.push(connId);
  }
  candidates.sort();
  return candidates;
}

/**
 * Pick the responder: the LOWEST connectionId among members whose high-water
 * mark covers the request — the head of the ladder.
 */
export function electResponder(
  presence: readonly string[],
  highWaterByConn: ReadonlyMap<string, Readonly<Record<string, number>> | undefined>,
  requestCursors: Readonly<Record<string, number>>,
): string | null {
  return responderLadder(presence, highWaterByConn, requestCursors)[0] ?? null;
}

/** Does `highWater` hold anything the requester is missing? */
export function covers(
  highWater: Readonly<Record<string, number>>,
  requestCursors: Readonly<Record<string, number>>,
): boolean {
  for (const [author, seq] of Object.entries(highWater)) {
    if (seq > (requestCursors[author] ?? 0)) return true;
  }
  return false;
}

// ─── Serve ─────────────────────────────────────────────────────────────────

export interface CatchupEnd {
  count: number;
  digest: string;
  /**
   * Per author: the LOWEST `authorSeq` the responder can still deliver.
   *
   * This is the marker that turns a silent gap into a refusal. Without it, a
   * responder that lost the early history — pruned by compaction, or quarantined
   * and stepped over by `advanceCursor` — happily answers a request from a
   * device at cursor 0 with everything from seq 5 onwards, and the requester
   * adopts it, jumps its cursor to the top, and never learns what it missed.
   * Nothing in the protocol could tell it.
   *
   * REQUIRED. A marker without it is refused rather than read as "can serve
   * from 1": there is no deployed peer to be compatible with, and the lenient
   * reading is exactly the assumption this field exists to stop making.
   */
  lowWater: Record<string, number>;
  responderCursors: Record<string, number>;
  /** The responder's deviceId, sealed. The ack rule needs to attribute
   *  `responderCursors` to a roster member, and presence only carries
   *  connectionIds — see the note on `SyncEngine.deviceIdOf`. */
  deviceId: string;
  /**
   * Present iff a snapshot travelled ahead of the ops: its digest, which the
   * receiver recomputes before it believes anything the snapshot says.
   *
   * Stated in the END MARKER rather than inferred from "chunks arrived" because
   * the two must agree: a reply that shipped snapshot bytes but does not name
   * them is a responder that changed its mind mid-transfer, and the receiver
   * refuses rather than guesses which half is true.
   */
  snapshot?: { digest: string };
}

/**
 * A slice of the room's snapshot, serialised whole and cut into `chunkBytes`.
 *
 * The snapshot is ONE sealed blob (§15.2), and this is that blob in transit —
 * not a row set, so the receiver can hash exactly what it reassembled and refuse
 * a transfer that lost bytes in the middle. `digest` rides on every chunk, not
 * only the first, so a chunk that arrives after a reconnect can still be judged
 * without having seen chunk 0.
 */
export interface SnapshotChunk {
  /** Index within the snapshot transfer. Restarts at 0 for each reply. */
  chunkNo: number;
  /** How many chunks this snapshot takes. Known from chunk 0, so the receiver
   *  can tell "not finished" from "finished but short". */
  chunks: number;
  /** The snapshot's own digest (`SnapshotRow.digest`). */
  digest: string;
  /** A slice of `JSON.stringify(snapshot)`, re-joined and parsed on arrival. */
  data: string;
}

export interface CatchupReplyBody {
  requestId: string;
  chunkNo: number;
  ops: RowOp[];
  /** Set on the chunks that carry the snapshot, which come FIRST. */
  snapshot?: SnapshotChunk;
  end?: CatchupEnd;
}

export interface ServeOptions {
  chunkBytes?: number;
  /** The responder's own deviceId, sealed so the requester can attribute the
   *  cursors in the end marker. */
  deviceId: string;
}

/**
 * Serve one request: the snapshot the requester is behind (if any), then every
 * op above the boundary that snapshot defines, chunked by bytes, with an
 * authenticated end marker on the last chunk.
 *
 * ── Why a snapshot and not just the ops ──────────────────────────────────
 *
 * §15.2: "a peer whose cursor for an author is below that author's cutoff gets
 * snapshot + tail, never a silent gap". Two things follow, and only one of them
 * is about bandwidth:
 *
 *  - **Correctness.** Once compaction prunes, the ops below a cutoff are GONE.
 *    A requester at cursor 0 would be served ops from seq 4,001 upwards, adopt
 *    them, advance its cursor to the top, and never learn what it missed. The
 *    `lowWater` refusal below is what stops that — but a refusal is a dead end:
 *    the joiner can never sync at all. The snapshot is the alternative: it
 *    materialises the state those ops produced, so "snapshot at cutoff K + ops
 *    above K" is a complete history with no hole, at a fraction of the bytes.
 *  - **Cost.** Even un-pruned, sending a 20 000-op log to a fresh joiner is the
 *    ~10 MB phone transfer audit-4 measured. One blob plus the tail is that
 *    room's state, which is what a joiner actually needs.
 *
 * The snapshot is served whenever it advances at least one of the requester's
 * cursors — never "always" (a peer that is up to date must not be re-sent the
 * room) and never "only when the log has a hole" (that would send the long way
 * round in exactly the case compaction exists for).
 *
 * ── What this function does NOT do ───────────────────────────────────────
 *
 * It does not verify its own snapshot before serving it. The receiver recomputes
 * the digest and refuses a bad one — so a corrupt row here costs the requester a
 * refusal it would have got anyway from the pruned log, and checking the
 * responder's side too would hash the whole room on every catch-up request.
 * The write side is one transaction (`compactRoom`), so "corrupt" means a bug,
 * not a routine state.
 *
 * Reads via the `roomId` index and groups in memory. The compound
 * `[roomId+deviceId+authorSeq]` index would let this be one range walk per
 * author, but bookshelf scale makes the simpler read correct and the
 * optimisation premature — and a wrong compound-key bound silently serves a
 * partial range, which is the failure mode this protocol exists to prevent.
 */
export async function serveCatchup(
  db: OwlshelfDB,
  room: Room,
  request: CatchupRequest,
  options: ServeOptions,
): Promise<CatchupReplyBody[]> {
  const all = await db.ops.where("roomId").equals(room.roomId).toArray();

  const byAuthor = new Map<string, RowOp[]>();
  for (const op of all) {
    const list = byAuthor.get(op.deviceId);
    if (list) list.push(op);
    else byAuthor.set(op.deviceId, [op]);
  }

  const responderCursors: Record<string, number> = {
    ...room.cursorIn,
    [options.deviceId]: room.nextAuthorSeq - 1,
  };
  const lowWater = lowWaterFrom(byAuthor, room, options.deviceId);

  const stored = await db.snapshots.get(room.roomId);
  // The structural check is not paranoia about our own write: a row that cannot
  // name itself would be reassembled by the requester and refused there, turning
  // every catch-up into a restart. Falling back to the ops path lets a corrupt
  // snapshot fail the way a missing one does.
  const snapshot =
    stored !== undefined && typeof stored.digest === "string" && advances(stored, request.cursors)
      ? stored
      : null;

  /**
   * The seq to serve ABOVE, per author. With a snapshot, the requester's state
   * after adopting it is at least the cutoff — so ops below the cutoff would be
   * re-applying what the snapshot already materialised, and ops between the
   * requester's cursor and the cutoff are the very ones that may have been
   * pruned.
   */
  const fromOf = (author: string): number => {
    const cursor = request.cursors[author] ?? 0;
    if (snapshot === null) return cursor;
    return Math.max(cursor, snapshot.cutoffs[author] ?? 0);
  };

  // Can this store answer the request without a hole? A requester at cursor 3
  // needs seq 4 next; if the lowest seq we can still deliver for that author is
  // 5, sending 5.. would hand it a range that LOOKS contiguous and is not. The
  // answer is to say so: an empty range plus the marker it needs to tell that
  // this peer cannot help.
  //
  // `fromOf` is what makes this honest with a snapshot in play: the boundary is
  // the requester's cursor OR the cutoff, whichever is further along, and the
  // requester recomputes the same pair from the snapshot it received.
  const unservable = Object.entries(lowWater).filter(([author, low]) => low > fromOf(author) + 1);
  if (unservable.length > 0) {
    return [
      {
        requestId: request.requestId,
        chunkNo: 0,
        ops: [],
        end: {
          count: 0,
          digest: await endDigest([]),
          lowWater,
          responderCursors,
          deviceId: options.deviceId,
        },
      },
    ];
  }

  const served: RowOp[] = [];
  for (const author of [...byAuthor.keys()].sort()) {
    const from = fromOf(author);
    const range = byAuthor
      .get(author)!
      .filter((op) => op.authorSeq > from)
      .sort((a, b) => a.authorSeq - b.authorSeq);
    served.push(...range);
  }

  // ONE ordered stream: the snapshot's chunks, then the op chunks. `chunkNo` is
  // continuous across both, so the receiver's existing strict-ordering check is
  // the whole of "the snapshot arrived before the ops it is a base for".
  const parts: Array<{ ops: RowOp[]; snapshot?: SnapshotChunk }> = [];
  if (snapshot !== null) {
    const text = JSON.stringify(snapshot);
    const pieces = chunkString(text, options.chunkBytes ?? CHUNK_BYTES);
    pieces.forEach((data, index) => {
      parts.push({
        ops: [],
        snapshot: { chunkNo: index, chunks: pieces.length, digest: snapshot.digest, data },
      });
    });
  }
  for (const ops of chunkByBytes(served, options.chunkBytes ?? CHUNK_BYTES)) parts.push({ ops });

  const opIds = served.map((op) => op.opId);
  const digest = await endDigest(opIds);
  const end: CatchupEnd = {
    count: opIds.length,
    digest,
    lowWater,
    responderCursors,
    deviceId: options.deviceId,
    ...(snapshot === null ? {} : { snapshot: { digest: snapshot.digest } }),
  };

  if (parts.length === 0) {
    // An empty reply still needs an end marker: "nothing to send" is a
    // positive statement the requester can verify, not an absence.
    return [{ requestId: request.requestId, chunkNo: 0, ops: [], end }];
  }

  return parts.map((part, index) => {
    const body: CatchupReplyBody = {
      requestId: request.requestId,
      chunkNo: index,
      ops: part.ops,
      ...(part.snapshot === undefined ? {} : { snapshot: part.snapshot }),
    };
    if (index === parts.length - 1) body.end = end;
    return body;
  });
}

/** Would this snapshot move any of the requester's cursors forward? */
function advances(
  snapshot: SnapshotRow,
  cursors: Readonly<Record<string, number>>,
): boolean {
  for (const [author, cutoff] of Object.entries(snapshot.cutoffs ?? {})) {
    if (cutoff > (cursors[author] ?? 0)) return true;
  }
  return false;
}

/**
 * Cut a string into pieces of at most `budget` UTF-16 units.
 *
 * Slicing can land BETWEEN the two halves of a surrogate pair (an emoji in a
 * shelf name). The halves are re-joined before parsing, so the pair survives; and
 * a lone surrogate that ever did reach a frame is escaped by ES2019's
 * well-formed `JSON.stringify` rather than encoded as U+FFFD, so the relay never
 * receives invalid UTF-8.
 */
export function chunkString(text: string, budget: number): string[] {
  const size = Math.max(1, Math.floor(budget));
  const pieces: string[] = [];
  for (let at = 0; at < text.length; at += size) pieces.push(text.slice(at, at + size));
  return pieces;
}

/**
 * Per author, the lowest seq this store can still deliver.
 *
 * Three cases, and the difference matters:
 *  - ops present → the lowest `authorSeq` among them (so a store with 4..9 says
 *    4, and a requester at 3 is told there is a hole);
 *  - no ops but a known cursor → `cursor + 1`: everything up to the cursor is
 *    accounted for (adopted, or covered by a snapshot) and nothing below it can
 *    be served;
 *  - nothing known at all → 1, which claims nothing and blocks nobody.
 *
 * The union of authors includes the room's inbound cursors and our own id, so an
 * author whose ops were pruned entirely is still REPORTED rather than silently
 * absent — an absent author reads as "cursor 0, nothing missing".
 */
export function lowWaterFrom(
  byAuthor: ReadonlyMap<string, readonly RowOp[]>,
  room: Room,
  deviceId: string,
): Record<string, number> {
  const authors = new Set<string>([...byAuthor.keys(), ...Object.keys(room.cursorIn), deviceId]);
  const lowWater: Record<string, number> = {};
  for (const author of authors) {
    const list = byAuthor.get(author);
    if (list !== undefined && list.length > 0) {
      lowWater[author] = list.reduce((low, op) => (op.authorSeq < low ? op.authorSeq : low), Infinity);
      continue;
    }
    const cursor = author === deviceId ? room.nextAuthorSeq - 1 : (room.cursorIn[author] ?? 0);
    lowWater[author] = cursor + 1;
  }
  return lowWater;
}

/** Split ops into byte-bounded chunks. A single oversize op gets its own. */
export function chunkByBytes(ops: readonly RowOp[], budget: number): RowOp[][] {
  const chunks: RowOp[][] = [];
  let current: RowOp[] = [];
  let size = 0;

  for (const op of ops) {
    const opSize = JSON.stringify(op).length;
    if (current.length > 0 && size + opSize > budget) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(op);
    size += opSize;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// ─── Collect ───────────────────────────────────────────────────────────────

export type CatchupState =
  | "collecting"
  | "verifying"
  | "complete"
  | "contradicted"
  | "broken";

export type AcceptResult =
  | "chunk"
  | "end"
  | "duplicate"
  | "foreign"
  | "out-of-order"
  | "contradiction"
  /**
   * The responder cannot cover the gap: it says its lowest servable seq is above
   * the one we need next. NOT a lost chunk and not a contradiction — the answer
   * is honest, it is just insufficient. The session stays incomplete, so nothing
   * advances a cursor over it and media GC never runs on it.
   */
  | "gap";

/**
 * One in-flight catch-up, keyed by `requestId`.
 *
 * `requestId` is REQUIRED (§15.4): two concurrent catch-ups after a reconnect
 * cannot be told apart without it, and mixing their chunks produces a digest
 * that verifies against neither responder.
 */
export class CatchupCollector {
  readonly requestId: string;
  private readonly now: () => number;
  private nextChunk = 0;
  private readonly collected: RowOp[] = [];
  private end: CatchupEnd | null = null;
  private endAt = 0;
  private contradicted = false;
  private broken = false;

  /**
   * `cursors` are the request's own per-author cursors — "what I already have".
   * They are needed to judge the end marker: `lowWater` is an absolute seq, and
   * only the requester knows what it is missing.
   */
  constructor(
    requestId: string,
    now: () => number = Date.now,
    cursors: Readonly<Record<string, number>> = {},
  ) {
    this.requestId = requestId;
    this.now = now;
    this.cursors = cursors;
  }

  private readonly cursors: Readonly<Record<string, number>>;
  /** Authors the responder could not cover contiguously, once it said so. */
  gapAuthors: string[] = [];

  /** The snapshot as it arrives, one string per chunk, re-joined at the end. */
  private readonly snapshotText: string[] = [];
  private snapshotChunks = 0;
  private snapshotTotal = 0;
  private snapshotDigest: string | null = null;
  /** The VERIFIED payload, or null. Nothing is adopted from an unverified one. */
  private snapshotPayload: Awaited<ReturnType<typeof verifySnapshot>> = null;

  get ops(): readonly RowOp[] {
    return this.collected;
  }

  /** The reassembled snapshot, or null when the responder sent none. */
  get snapshotJson(): string | null {
    return this.snapshotChunks > 0 ? this.snapshotText.join("") : null;
  }

  /** The cutoffs of the VERIFIED snapshot — the base the tail ops sit on. */
  get snapshotCutoffs(): Readonly<Record<string, number>> | null {
    return this.snapshotPayload?.cutoffs ?? null;
  }

  get responderCursors(): Record<string, number> {
    return this.end?.responderCursors ?? {};
  }

  /** Who answered. Null until a verified end marker arrives. */
  get responderDeviceId(): string | null {
    return this.end?.deviceId ?? null;
  }

  get state(): CatchupState {
    if (this.contradicted) return "contradicted";
    if (this.broken) return "broken";
    if (!this.end) return "collecting";
    return this.isComplete() ? "complete" : "verifying";
  }

  async accept(body: CatchupReplyBody): Promise<AcceptResult> {
    if (body.requestId !== this.requestId) return "foreign";

    // Chunks of one reply are strictly ordered by chunkNo and never
    // interleave with another reply to the same requester (§15.4).
    if (body.chunkNo < this.nextChunk) return "duplicate";
    if (body.chunkNo > this.nextChunk) {
      // A gap means a chunk was lost. The session cannot complete, and
      // pretending otherwise would verify a digest over a partial range.
      this.broken = true;
      return "out-of-order";
    }

    if (body.snapshot !== undefined && !this.takeSnapshot(body.snapshot)) {
      // A snapshot is one blob carried by many chunks: a chunk out of place, a
      // chunk count that changes, or two chunks naming different digests means
      // the bytes cannot be reassembled into the thing the marker will name.
      this.broken = true;
      return "out-of-order";
    }

    this.collected.push(...body.ops);
    this.nextChunk += 1;

    if (!body.end) return "chunk";

    const verified = await this.verify(body.end);
    if (!verified) {
      this.contradicted = true;
      return "contradiction";
    }

    // The snapshot is checked BEFORE the gap judgement, because the gap
    // judgement depends on it: a cutoff the snapshot really covers is what turns
    // "you are below my low-water" into "here is the state you are missing".
    if (!(await this.checkSnapshot(body.end))) {
      this.contradicted = true;
      return "contradiction";
    }

    // A verified marker can still be an answer we cannot use. `lowWater` is
    // ABSOLUTE and our cursors are how we judge it: if the responder's lowest
    // servable seq for an author is beyond the next one we need, accepting this
    // range would move that author's cursor over history we never saw.
    const gap = this.gapAuthorsOf(body.end);
    if (gap.length > 0) {
      this.gapAuthors = gap;
      this.broken = true;
      return "gap";
    }

    if (this.end) {
      // A second, DIFFERENT end marker inside SETTLE re-opens the room. The
      // same marker twice is just a re-delivery.
      if (this.end.digest !== body.end.digest || this.end.count !== body.end.count) {
        this.contradicted = true;
        return "contradiction";
      }
      return "duplicate";
    }

    this.end = body.end;
    this.endAt = this.now();
    return "end";
  }

  /** Assemble one snapshot chunk. False if the transfer is not coherent. */
  private takeSnapshot(chunk: SnapshotChunk): boolean {
    if (chunk.chunkNo !== this.snapshotChunks) return false;
    if (!Number.isInteger(chunk.chunks) || chunk.chunks < 1) return false;
    if (typeof chunk.digest !== "string" || typeof chunk.data !== "string") return false;
    if (this.snapshotDigest === null) {
      this.snapshotDigest = chunk.digest;
      this.snapshotTotal = chunk.chunks;
    } else if (this.snapshotDigest !== chunk.digest || this.snapshotTotal !== chunk.chunks) {
      // Two chunks disagreeing about what is being transferred is not a lost
      // chunk that a retry could fix; it is a different transfer spliced in.
      return false;
    }
    this.snapshotChunks += 1;
    this.snapshotText.push(chunk.data);
    return true;
  }

  /**
   * Judge the snapshot against the end marker: present with a snapshot named, or
   * absent from both. A half-delivered or unverifiable one fails the whole
   * reply, because the ops above its cutoff have a hole beneath them without it
   * and adopting them would move a cursor past history this device never saw.
   */
  private async checkSnapshot(end: CatchupEnd): Promise<boolean> {
    const expected = end.snapshot;
    const text = this.snapshotJson;
    if (expected === undefined) return text === null;
    if (text === null || this.snapshotChunks !== this.snapshotTotal) return false;

    let parsed: SnapshotRow;
    try {
      parsed = JSON.parse(text) as SnapshotRow;
    } catch {
      return false;
    }
    if (parsed === null || typeof parsed !== "object") return false;
    if (parsed.digest !== expected.digest) return false;
    const payload = await verifySnapshot(parsed);
    if (payload === null) return false;
    this.snapshotPayload = payload;
    return true;
  }

  /**
   * The authors this marker admits it cannot serve contiguously.
   *
   * A marker with NO `lowWater` is a gap of everything: the responder did not
   * say what it can serve, and the only safe reading of silence here is "not
   * enough". `endDigest([])` and `{}` are both verifiable, so this is the one
   * check that cannot be inferred from the digest.
   *
   * The boundary is `max(our cursor, the snapshot's cutoff for that author)` —
   * the same expression the responder used to decide what to send, recomputed
   * here from the VERIFIED snapshot rather than from anything the marker claims.
   * A snapshot shows the state the missing ops produced, so a hole below the
   * cutoff is not a hole; a hole ABOVE it still is, and it is still refused.
   */
  private gapAuthorsOf(end: CatchupEnd): string[] {
    const lowWater = (end as { lowWater?: unknown }).lowWater;
    if (lowWater === null || typeof lowWater !== "object" || Array.isArray(lowWater)) return ["*"];
    const cutoffs = this.snapshotCutoffs;
    const gaps: string[] = [];
    for (const [author, low] of Object.entries(lowWater as Record<string, unknown>)) {
      if (typeof low !== "number" || !Number.isInteger(low) || low < 1) {
        gaps.push(author);
        continue;
      }
      const from = Math.max(this.cursors[author] ?? 0, cutoffs?.[author] ?? 0);
      if (low > from + 1) gaps.push(author);
    }
    return gaps;
  }

  private async verify(end: CatchupEnd): Promise<boolean> {
    if (end.count !== this.collected.length) return false;
    const digest = await endDigest(this.collected.map((op) => op.opId));
    return digest === end.digest;
  }

  /**
   * Complete iff an end marker verified AND SETTLE has passed with no
   * contradiction. Media GC and the "synced" badge wait on this (§8.2): the
   * wrong reading deleted blobs a peer still needed.
   */
  isComplete(at: number = this.now()): boolean {
    if (this.contradicted || this.broken || !this.end) return false;
    return at - this.endAt >= SETTLE;
  }
}
