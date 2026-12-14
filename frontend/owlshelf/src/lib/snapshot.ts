/**
 * snapshot.ts — the compaction base (plan §15.2, §15.7; step 7b).
 *
 * A snapshot is **the state after replaying the covered prefix of the log**, and
 * nothing else. That definition is what makes compaction idempotent and
 * crash-safe: re-running it over the same prefix produces the same bytes, so a
 * crash mid-compaction is a retry, not a repair. It is also why this module
 * FOLDS the ops instead of copying the live rows — the live rows are the state
 * after the whole log, tail included, and a snapshot that quietly contained the
 * tail would make "snapshot + tail" replay each of those ops twice.
 *
 * ── What is deliberately not here yet ─────────────────────────────────────
 *
 * 1. **Trust root.** The snapshot carries the signed ROSTER chain it was taken
 *    under (audit-4 D3/R4-P1-4), which exists today, and `acceptSnapshot`
 *    verifies that chain against the room's pinned `ownerPub` before adopting a
 *    byte. Whether the snapshot also carries a succession `TrustRoot` block is a
 *    design decision that belongs with `docs/archive/owlshelf-ownership-succession.md` §5.2.
 *    It is DECIDED ABSENT rather than guessed: a snapshot is transient and
 *    rebuilt by compaction, so adding a field later is a `SNAPSHOT_VERSION` bump
 *    — unlike the backup archive, which a user keeps and a version bump would
 *    orphan.
 * 2. **A merge across forks.** `adoptPayload` merges by the total order, so two
 *    divergent branches both survive. Reconciling them into one history is the
 *    repair ladder's job (§6.6), not compaction's.
 *
 * ── The one field that collapses ──────────────────────────────────────────
 *
 * §15.2 lists both `cutoffs` (the tail boundary, per author) and `highWater`
 * (per-author high-water marks at the cutoff). In a per-author `authorSeq`
 * model those are the same map, so `SnapshotRow.highWater` carries it too and
 * this note is the record that the duplication is the plan's shape, not two
 * numbers that could disagree.
 */

import type { OwlshelfDB } from "./db";
import { sha256Hex } from "./hash";
import { referencedBlobHashes } from "./exportBlobs";
import { applyOpToRow, compareOrder, parseWinnerKey } from "./reduce";
import { readRoom, writeRoom } from "./roomMeta";
import { verifyRosterChain } from "./roster";
import {
  ROW_TABLES,
  type Room,
  type RowOp,
  type RowTable,
  type SnapshotRow,
} from "./stores";

/** §15.7: retain this many ops as the tail. Stated in OPS, not days — the
 *  "~90 days of the most active author" figure is the derivation, not the rule. */
export const TAIL_OPS = 20_000;

/** §15.7: also compact when storage is this full, whichever comes first. */
export const COMPACT_RATIO = 0.6;

/** The payload version. A reader that does not know it refuses the snapshot
 *  rather than materialising half of one. */
export const SNAPSHOT_VERSION = 1;

/**
 * A snapshot's serialised contents: one blob, so "receive snapshot + tail" is a
 * bulk chunked transfer of ONE sealed blob (§15.2).
 */
export interface SnapshotPayload {
  v: typeof SNAPSHOT_VERSION;
  roomId: string;
  createdAt: number;
  /** Per author: the highest `authorSeq` this snapshot covers. Absent = 0. */
  cutoffs: Record<string, number>;
  /** The same map, kept under §15.2's name (see the header note). */
  highWater: Record<string, number>;
  /** The signed roster epochs as of the cutoff — what lets a post-compaction
   *  joiner verify ownership after the ops that proved it are gone. */
  rosterChain: NonNullable<Room["rosterChain"]>;
  /** Materialised rows at the cutoff state, sorted by id for a stable digest.
   *  Tombstoned rows are IN here with `deletedAt` set — a snapshot is the state,
   *  and in this model a tombstone is a row state, not an absence. */
  rows: Record<RowTable, Array<Record<string, unknown>>>;
  /** §15.2's `tombstones`: the winner metadata of every tombstoned row, lifted
   *  out so a reader can answer "what is deleted here, and who decided that"
   *  without walking every row in the blob. Derived from `rows`, never a second
   *  source of truth — a disagreement is impossible because it is computed. */
  tombstones: Array<{ table: RowTable; rowId: string; winner: string; deletedAt: number }>;
  /** Content addresses the rows reference, so a GC can pin them. */
  mediaRefs: string[];
}

/** What `compactRoom` did, so the caller can log or assert on it. */
export interface CompactResult {
  compacted: boolean;
  /** Why not, when `compacted` is false. */
  reason?: "not-due" | "nothing-to-cover" | "already-current";
  snapshot?: SnapshotRow;
  /** Ops the snapshot now covers. */
  covered: number;
  /** Ops retained in the log after the cutoff. */
  tail: number;
  /** Whether those covered ops were actually deleted. */
  pruned: boolean;
}

export interface CompactOptions {
  now?: () => number;
  /** Override the retained tail (tests; §15.7's 20 000 is the shipped value). */
  tailOps?: number;
  /** Compact even when the trigger says it is not due. */
  force?: boolean;
  /**
   * Delete the covered ops after writing the snapshot.
   *
   * TRUE by default, and only now: a covered op is deletable the moment its
   * effect is durable in a snapshot that catch-up can SERVE. `serveCatchup`
   * ships the snapshot ahead of the tail and `lowWater` refuses a range it
   * cannot bridge, so a peer below a cutoff gets "snapshot at K + ops above K"
   * or an honest refusal — never a silently contiguous-looking hole. Before that
   * path existed this defaulted to false, because pruning without it is exactly
   * §15.2's "silent gap".
   *
   * `false` is still available, and is what a caller wants when it is about to
   * migrate or export by replaying the log. See `CompactOptions.keepOps`.
   */
  prune?: boolean;
  /**
   * Keep the covered ops even though the snapshot covers them.
   *
   * Stated separately from `prune` because they are not negations: `prune: true`
   * still keeps an op whose outbox entry is pending, and a caller asking to keep
   * the log is making a statement about the LOG, not about the pruning rules.
   */
  keepOps?: boolean;
  /** Injected for tests; the real one is `navigator.storage.estimate()`. */
  storage?: () => Promise<{ usage?: number; quota?: number } | null>;
}

// ─── A stable serialisation, so a digest means one thing ───────────────────

/**
 * JSON with object keys sorted, recursively.
 *
 * `JSON.stringify` preserves insertion order, and a row read back from IndexedDB
 * does not promise the same order as the one written — so two devices holding
 * identical state could produce two digests, and a receiver would refuse a
 * snapshot that is in fact correct. Sorting removes the question.
 */
export function stableJson(value: unknown): string {
  const encode = (input: unknown): string => {
    if (input === null || input === undefined) return "null";
    if (typeof input === "number" || typeof input === "boolean") return String(input);
    if (typeof input === "string") return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map(encode).join(",")}]`;
    if (typeof input === "object") {
      const record = input as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(",")}}`;
    }
    throw new TypeError(`stableJson: ${typeof input} is not JSON`);
  };
  return encode(value);
}

/** Everything a snapshot claims, minus its own digest. */
function digestible(payload: SnapshotPayload): string {
  return stableJson({
    v: payload.v,
    roomId: payload.roomId,
    createdAt: payload.createdAt,
    cutoffs: payload.cutoffs,
    highWater: payload.highWater,
    rosterChain: payload.rosterChain ?? [],
    rows: payload.rows,
    tombstones: payload.tombstones,
    mediaRefs: payload.mediaRefs,
  });
}

export async function snapshotDigest(payload: SnapshotPayload): Promise<string> {
  return sha256Hex(new TextEncoder().encode(digestible(payload)) as Uint8Array<ArrayBuffer>);
}

// ─── Build ─────────────────────────────────────────────────────────────────

/** The total order the tail boundary is taken in. Per-author seq is monotone
 *  with this order (a room's clock only moves forward), which is what makes the
 *  covered set a per-author PREFIX and therefore expressible as `cutoffs`. */
function orderOf(op: RowOp): [number, number, number, string, string] {
  return [op.hlcTs, op.hlcCounter, op.table === "profiles" ? 0 : 1, op.deviceId, op.opId];
}

function compareOpOrder(a: RowOp, b: RowOp): number {
  const left = orderOf(a);
  const right = orderOf(b);
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i];
    const y = right[i];
    if (x === y) continue;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Split a room's log into "covered by a snapshot" and "retained tail".
 *
 * Exported because the choice IS the contract: the covered set must be a prefix
 * per author, and a test asserts exactly that rather than trusting the sort.
 */
export function splitLog(
  ops: readonly RowOp[],
  tailOps: number,
): { covered: RowOp[]; tail: RowOp[]; cutoffs: Record<string, number> } {
  const sorted = [...ops].sort(compareOpOrder);
  const keepFrom = Math.max(0, sorted.length - Math.max(0, tailOps));
  const covered = sorted.slice(0, keepFrom);
  const tail = sorted.slice(keepFrom);

  const cutoffs: Record<string, number> = {};
  for (const op of covered) {
    const known = cutoffs[op.deviceId] ?? 0;
    if (op.authorSeq > known) cutoffs[op.deviceId] = op.authorSeq;
  }
  return { covered, tail, cutoffs };
}

/**
 * Fold the covered ops into the state they produce.
 *
 * Uses `applyOpToRow` — the SAME winner/no-winner decision the live reducer
 * makes — so a snapshot cannot disagree with the room it was taken from. Order
 * within the fold does not affect the outcome (the comparison is total), which
 * is why the sort above is for determinism, not correctness.
 *
 * `seed` is the PREVIOUS snapshot's rows, and it is what makes a second
 * compaction correct once pruning is on. The log no longer starts at seq 1, so
 * folding only the newly covered ops would produce a snapshot holding the last
 * few edits and nothing else — a snapshot that quietly deleted the room. Folding
 * onto the previous state instead is also why compaction stays cheap: each run
 * replays only what the last one did not cover.
 */
function foldRows(
  covered: readonly RowOp[],
  seed?: Record<RowTable, Array<Record<string, unknown>>>,
): Record<RowTable, Array<Record<string, unknown>>> {
  const tables: Record<RowTable, Map<string, Record<string, unknown>>> = {
    profiles: new Map(),
    locations: new Map(),
    items: new Map(),
  };
  if (seed) {
    for (const table of ROW_TABLES) {
      for (const row of seed[table] ?? []) {
        if (typeof row.id === "string" && row.id !== "") tables[table].set(row.id, row);
      }
    }
  }

  for (const op of covered) {
    const table = tables[op.table];
    const outcome = applyOpToRow(table.get(op.rowId), op);
    if (outcome.won) table.set(op.rowId, outcome.row);
  }

  const out = {} as Record<RowTable, Array<Record<string, unknown>>>;
  for (const table of ROW_TABLES) {
    out[table] = [...tables[table].entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, row]) => row);
  }
  return out;
}

/**
 * Build the snapshot for a room's log, without writing anything.
 *
 * Returns `null` when the log is short enough that a snapshot would cover
 * nothing — a snapshot of nothing is a row that claims a baseline it does not
 * have.
 */
export async function buildSnapshot(
  db: OwlshelfDB,
  room: Room,
  options: { now?: () => number; tailOps?: number } = {},
): Promise<SnapshotRow | null> {
  const ops = await db.ops.where("roomId").equals(room.roomId).toArray();
  const { covered, cutoffs } = splitLog(ops, options.tailOps ?? TAIL_OPS);
  return foldSnapshot(db, room, {
    covered,
    cutoffs,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

export interface FoldInput {
  /** Ops to fold, each ABOVE the seed's cutoff for its author. */
  covered: readonly RowOp[];
  /** The boundary the new snapshot will claim, per author. */
  cutoffs: Record<string, number>;
  /** The previous snapshot's rows, folded on top of. */
  seed?: Record<RowTable, Array<Record<string, unknown>>>;
  now?: () => number;
}

/**
 * The fold half of `buildSnapshot`, for a caller that already split the log.
 *
 * `compactRoom` needs the cutoffs BEFORE deciding to build — a snapshot whose
 * prefix has not moved is a rewrite of identical state — and re-reading the log
 * to get them back would double the expensive part of a compaction.
 */
export async function foldSnapshot(
  db: OwlshelfDB,
  room: Room,
  input: FoldInput,
): Promise<SnapshotRow | null> {
  const { covered, cutoffs } = input;
  const now = input.now ?? Date.now;
  if (covered.length === 0) return null;

  const rows = foldRows(covered, input.seed);

  // Rows the LOG DOES NOT DESCRIBE are carried verbatim, and there is exactly
  // one today: the room's profile, which `createRoom` writes directly (with no
  // `winner` column) so that a room is usable before its first op. Folding the
  // log alone would silently drop it, and "snapshot + tail" would then diverge
  // from the log for every room. A winner-less row cannot be ordered against a
  // peer's copy either, which is why adoption only writes one when the
  // destination has none (below).
  //
  // The deeper fix is a baseline `putProfile` op at create, the way the backup
  // importer mints one. That changes the op log of every newly created room, so
  // it is a separate decision, not a side effect of compaction.
  for (const table of ROW_TABLES) {
    const present = new Set(rows[table].map((row) => row.id));
    const live =
      table === "profiles"
        ? await db.profiles.where("id").equals(room.roomId).toArray()
        : await db.table(table).where("profileId").equals(room.roomId).toArray();
    for (const row of live as Array<Record<string, unknown>>) {
      if (present.has(row.id)) continue;
      if (typeof row.winner === "string") continue; // an op describes it; the fold is authoritative
      rows[table].push(row);
      present.add(row.id);
    }
    rows[table].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  }

  const allRows = [...rows.profiles, ...rows.locations, ...rows.items];
  const tombstones: SnapshotPayload["tombstones"] = [];
  for (const table of ROW_TABLES) {
    for (const row of rows[table]) {
      if (typeof row.deletedAt !== "number") continue;
      if (typeof row.winner !== "string" || typeof row.id !== "string") continue;
      tombstones.push({ table, rowId: row.id, winner: row.winner, deletedAt: row.deletedAt });
    }
  }
  tombstones.sort((a, b) =>
    a.table === b.table ? (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0) : a.table < b.table ? -1 : 1,
  );
  const payload: SnapshotPayload = {
    v: SNAPSHOT_VERSION,
    roomId: room.roomId,
    createdAt: now(),
    cutoffs,
    highWater: { ...cutoffs },
    rosterChain: room.rosterChain ?? (room.rosterAnchor ? [room.rosterAnchor] : []),
    rows,
    tombstones,
    mediaRefs: [...referencedBlobHashes(allRows)].sort(),
  };

  return { ...payload, digest: await snapshotDigest(payload) };
}

// ─── Verify + adopt ────────────────────────────────────────────────────────

/**
 * Check a snapshot row and hand back its payload, or `null` if it is not one.
 *
 * The digest is recomputed over the payload as stored, so a row edited in place
 * — by a bug, a hostile peer, or a half-written compaction — is refused before
 * a single row is materialised. This is the receiver's gate, and it is why the
 * digest covers every field rather than a summary of them.
 */
export async function verifySnapshot(row: SnapshotRow): Promise<SnapshotPayload | null> {
  if (row === null || typeof row !== "object") return null;
  const payload = row as unknown as SnapshotPayload;
  if (payload.v !== SNAPSHOT_VERSION) return null;
  if (typeof payload.roomId !== "string" || payload.roomId === "") return null;
  if (typeof payload.createdAt !== "number") return null;
  if (payload.rows === null || typeof payload.rows !== "object") return null;
  for (const table of ROW_TABLES) {
    if (!Array.isArray(payload.rows[table])) return null;
  }
  if (!Array.isArray(payload.tombstones)) return null;
  if (!Array.isArray(payload.mediaRefs)) return null;
  const digest = await snapshotDigest(payload);
  return digest === row.digest ? payload : null;
}

/** Why a snapshot was refused. One value per rule, so a log says which. */
export type SnapshotReject =
  | "bad-snapshot"
  | "wrong-room"
  | "unknown-anchor"
  | "no-chain"
  | "bad-chain"
  | "anchor-mismatch";

/**
 * Materialise a snapshot into the room, merging by the total order.
 *
 * A merge, never a bulk overwrite: this device may hold rows the snapshotter
 * never saw (its own newer edits, or a concurrent branch), and overwriting them
 * would silently discard work — the exact class of bug the plan calls a ghost
 * state. Per row, the stored `winner` decides, using the same comparison the
 * reducer uses.
 *
 * Cursors only ever move FORWARD: adopting a snapshot taken at a cutoff must not
 * make this device ask for ops it has already applied.
 *
 * The roster chain is NOT checked here. Verifying ownership from a chain that
 * arrived inside a file is gate F's clause ("a post-compaction joiner verifies
 * ownership through the snapshot's epoch chain"), and it belongs to
 * `acceptSnapshot` — the RECEIVING path. This function is also the local one
 * (`compactRoom` re-reads what it just wrote), where there is no peer to doubt.
 */
export async function adoptSnapshot(
  db: OwlshelfDB,
  room: Room,
  row: SnapshotRow,
): Promise<{ ok: true; rows: number } | { ok: false; reason: "bad-snapshot" | "wrong-room" }> {
  const payload = await verifySnapshot(row);
  if (payload === null) return { ok: false, reason: "bad-snapshot" };
  if (payload.roomId !== room.roomId) return { ok: false, reason: "wrong-room" };
  return adoptPayload(db, room, payload);
}

/**
 * Take a snapshot off the wire: parse, verify, check the chain, adopt.
 *
 * The order is the whole point. Parsing is unguarded input; the digest is
 * recomputed over what actually arrived; and only then is the roster chain — the
 * evidence that these rows come from the owner this device is pinned to —
 * checked against `ownerPub` before a single row is written. Reversing those
 * steps would materialise a room's worth of rows and then ask whether it should
 * have.
 *
 * `json` is the reassembled blob the catch-up collector already validated chunk
 * by chunk. It is parsed again here rather than threading a payload through, so
 * there is ONE verification point instead of two that can drift.
 */
export async function acceptSnapshot(
  db: OwlshelfDB,
  room: Room,
  json: string,
): Promise<{ ok: true; rows: number } | { ok: false; reason: SnapshotReject }> {
  let row: SnapshotRow;
  try {
    row = JSON.parse(json) as SnapshotRow;
  } catch {
    return { ok: false, reason: "bad-snapshot" };
  }
  if (row === null || typeof row !== "object") return { ok: false, reason: "bad-snapshot" };

  const payload = await verifySnapshot(row);
  if (payload === null) return { ok: false, reason: "bad-snapshot" };
  if (payload.roomId !== room.roomId) return { ok: false, reason: "wrong-room" };

  const chain = await verifyRosterChain(room, payload.rosterChain);
  if (chain !== null) return { ok: false, reason: chain };

  return adoptPayload(db, room, payload);
}

/** The write half, shared by both entry points. Its input is already verified. */
async function adoptPayload(
  db: OwlshelfDB,
  room: Room,
  payload: SnapshotPayload,
): Promise<{ ok: true; rows: number }> {
  let written = 0;
  await db.transaction("rw", [db.snapshots, db.meta, db.profiles, db.locations, db.items], async () => {
    for (const table of ROW_TABLES) {
      const target = db.table(table);
      for (const incoming of payload.rows[table]) {
        const rowId = incoming.id;
        if (typeof rowId !== "string" || rowId === "") continue;
        const existing = (await target.get(rowId)) as Record<string, unknown> | undefined;
        const current = parseWinnerKey(existing?.winner as string | undefined);
        const offered = parseWinnerKey(incoming.winner as string | undefined);
        // A snapshot row with no winner column cannot be ordered against what
        // is here, so it is refused rather than guessed at — except into an
        // EMPTY slot. That is the room's own profile: nothing to overwrite, and
        // a device without it has no shelf at all.
        if (offered === null) {
          if (existing === undefined) {
            await target.put(incoming);
            written += 1;
          }
          continue;
        }
        if (current !== null && compareOrder(offered, current) <= 0) continue;
        await target.put(incoming);
        written += 1;
      }
    }

    // The caller's `room` may be STALE — building a snapshot is async, and a
    // local command can mint in between. Writing that copy back would roll
    // `nextAuthorSeq` and `clock` backwards, and the next mint would then
    // reuse an `authorSeq` and hit the ops store's unique index. So the
    // cursors are merged onto the record as it is NOW, which is the only field
    // this function owns.
    const live = (await readRoom(db, room.roomId)) ?? room;
    for (const [author, seq] of Object.entries(payload.cutoffs)) {
      if ((live.cursorIn[author] ?? 0) < seq) live.cursorIn[author] = seq;
    }
    // The cursors are the snapshot's half of "never a silent gap": a device that
    // materialised rows up to `cutoff` and then asked for ops from an older
    // cursor would re-request what it already has, and one that asked from a
    // NEWER cursor would skip. Persist them with the rows, in one transaction.
    await writeRoom(db, live);
  });

  return { ok: true, rows: written };
}

// ─── Trigger + compaction ──────────────────────────────────────────────────

/** Do two per-author cutoff maps describe the same covered prefix? */
export function sameCutoffs(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const left = Object.entries(a);
  const right = Object.entries(b);
  if (left.length !== right.length) return false;
  return left.every(([author, seq]) => b[author] === seq);
}

/**
 * §15.7's trigger: compact when the log is longer than the retained tail, or
 * when storage is past 60 % full — whichever comes first.
 *
 * Both inputs are injected so the rule is testable without twenty thousand ops
 * and without a browser's storage manager. The count is read from the `roomId`
 * index (a count, not a load).
 */
export async function needsCompaction(
  db: OwlshelfDB,
  room: Room,
  options: { tailOps?: number; storage?: CompactOptions["storage"] } = {},
): Promise<{ due: boolean; ops: number; ratio: number | null }> {
  const ops = await db.ops.where("roomId").equals(room.roomId).count();
  const tailOps = options.tailOps ?? TAIL_OPS;
  let ratio: number | null = null;
  if (options.storage) {
    const estimate = await options.storage();
    const usage = estimate?.usage;
    const quota = estimate?.quota;
    if (typeof usage === "number" && typeof quota === "number" && quota > 0) {
      ratio = usage / quota;
    }
  }
  const due = ops > tailOps || (ratio !== null && ratio > COMPACT_RATIO);
  return { due, ops, ratio };
}

/**
 * Compact one room: write its snapshot, and drop what it covers.
 *
 * Compaction is INCREMENTAL. A second run folds only the ops the first did not
 * cover, on top of the state it left — which is both cheaper and the only
 * correct thing to do once pruning is on, because the log no longer starts at
 * seq 1 and "fold the covered ops" would otherwise mean "fold the last few
 * edits and forget the room".
 *
 * The build — the expensive part, and the only part that touches `crypto.subtle`
 * — runs BEFORE the transaction, because awaiting a digest inside a Dexie
 * transaction commits it early (the same trap `control.ts` and `leaveRoom`
 * document).
 */
export async function compactRoom(
  db: OwlshelfDB,
  roomId: string,
  options: CompactOptions = {},
): Promise<CompactResult> {
  const room = await readRoom(db, roomId);
  if (!room) return { compacted: false, reason: "not-due", covered: 0, tail: 0, pruned: false };

  if (options.force !== true) {
    const trigger = await needsCompaction(db, room, {
      ...(options.tailOps === undefined ? {} : { tailOps: options.tailOps }),
      ...(options.storage === undefined ? {} : { storage: options.storage }),
    });
    if (!trigger.due) {
      return { compacted: false, reason: "not-due", covered: 0, tail: trigger.ops, pruned: false };
    }
  }

  const ops = await db.ops.where("roomId").equals(room.roomId).toArray();
  const { covered, tail } = splitLog(ops, options.tailOps ?? TAIL_OPS);
  if (covered.length === 0) {
    return { compacted: false, reason: "nothing-to-cover", covered: 0, tail: tail.length, pruned: false };
  }

  // The previous snapshot is BOTH the idempotency check and the fold's starting
  // state. Two reasons it must be verified rather than trusted: a corrupt row
  // would be carried into the replacement, and the cutoffs below are about to be
  // merged onto its own — a number nobody checked is a claim nobody made.
  const existing = await db.snapshots.get(room.roomId);
  const previous = existing === undefined ? null : await verifySnapshot(existing);

  // The new boundary: everything the old snapshot covered, plus whatever this
  // run adds. `splitLog` can only see the ops still in the log, and after a
  // prune that log no longer starts at seq 1 — so its cutoffs alone would move a
  // snapshot's promise BACKWARDS over state it is about to stop containing.
  const cutoffs: Record<string, number> = { ...(previous?.cutoffs ?? {}) };
  const fresh: RowOp[] = [];
  for (const op of covered) {
    const known = previous?.cutoffs[op.deviceId] ?? 0;
    if (op.authorSeq > known) fresh.push(op);
    if (op.authorSeq > (cutoffs[op.deviceId] ?? 0)) cutoffs[op.deviceId] = op.authorSeq;
  }

  // A snapshot is a pure function of its prefix, so a prefix that has not moved
  // is a rewrite of identical state. Without this check the trigger would fire
  // on EVERY app open and every `synced` for a log that stays past the tail, and
  // each fire would fold the whole log and move `createdAt` for no reason.
  if (existing !== undefined && previous !== null && sameCutoffs(previous.cutoffs, cutoffs)) {
    return {
      compacted: false,
      reason: "already-current",
      covered: covered.length,
      tail: tail.length,
      pruned: false,
    };
  }

  const snapshot = await foldSnapshot(db, room, {
    covered: fresh,
    cutoffs,
    ...(previous === null ? {} : { seed: previous.rows }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (snapshot === null) {
    return { compacted: false, reason: "nothing-to-cover", covered: 0, tail: tail.length, pruned: false };
  }

  // An op that still waits in the outbox is NOT prunable, even though the
  // snapshot covers its effect: `drainOutbox` looks each opId up and skips a
  // miss, so deleting it would leave the entry pending forever and the room
  // comparing against a bar that never clears. Acked entries are the opposite —
  // dead weight, and they go with their ops in the same transaction.
  const entries = await db.outbox.bulkGet(covered.map((op) => op.opId));
  const prunable = covered.filter((_op, index) => {
    const entry = entries[index];
    // `pending` is the only state that still needs the op itself; an `acked` one
    // is a receipt nobody reads, and a `dead` one will never be sent.
    return entry === undefined || entry.state !== "pending";
  });
  const prune = options.prune !== false && options.keepOps !== true && prunable.length > 0;

  await db.transaction("rw", [db.snapshots, db.ops, db.outbox], async () => {
    // Exactly one current snapshot per room: `put` replaces, never appends.
    await db.snapshots.put(snapshot);
    if (prune) {
      const opIds = prunable.map((op) => op.opId);
      await db.ops.bulkDelete(opIds);
      await db.outbox.bulkDelete(opIds);
    }
  });

  return {
    compacted: true,
    snapshot,
    covered: covered.length,
    tail: tail.length,
    pruned: prune,
  };
}
